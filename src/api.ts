/**
 * High-level API for other extensions and external processes to use co-agent functionality.
 * Handles config reading, backend creation, and dispatch to the backend interface.
 *
 * Config comes from config files / env vars (see config.ts), not Pi settings,
 * so the API also works from processes external to Pi.
 *
 * All task functions accept an optional `{ backend }` to use a specific backend
 * instance; if omitted, the module default (created by initCoAgentApi) is used.
 */

import { createBackend, createDefaultBackendContext } from './backends/index.js';
import { resolveCoAgentConfig, type ResolvedCoAgentConfig } from './config.js';
import type { CoAgentConfig } from './config.js';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { err, ok } from './result.js';
import {
    CO_AGENT_LABELS,
    CO_AGENT_NAME_PREFIX,
    type CoAgentHandle,
    type CoAgentResult,
    type CoAgentBackend,
    type SpawnParams,
    type TerminalInfo,
} from './types.js';

/** Thinking level values matching pi CLI */
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/**
 * Parameters for spawning a co-agent.
 * Clean mapping to pi CLI flags - piArgs only for discretionary extra args.
 */
export interface SpawnCoAgentParams {
    /** Name to assign to the agent (used for terminal naming) */
    name: string;
    /** Skills to load - paths or skill names (for --skill flag, can specify multiple) */
    skills?: string[];
    /** Task prompt to send as Pi's initial message (passed after --) */
    prompt: string;
    /** Working directory for the agent */
    directory?: string;
    /** Tool allowlist for the Pi worker (for --tools flag) */
    allowedTools?: string[];
    /** Pi extensions to load (for -e/--extension flags) */
    extensions?: string[];
    /** Pi CLI model selection (for --model flag) */
    model?: string;
    /** Thinking level (for --thinking flag) */
    thinking?: ThinkingLevel;
    /** Additional pi CLI arguments (for discretionary extra args) */
    piArgs?: string[];
    /** Backend-specific options (e.g., herdr terminal config) */
    backendOptions?: Record<string, unknown>;
    /** Skip auto-loading the pi-co-agent extension into the child (for bespoke comms) */
    bareHarness?: boolean;
    /** Extra metadata labels to attach (merged over the auto co-agent labels) */
    labels?: Record<string, string>;
}

/**
 * Parameters for messaging a co-agent.
 */
export interface MessageCoAgentParams {
    /** The backend ID (terminal address) of the co-agent */
    backendId: string;
    /** The prompt/message to send */
    prompt: string;
}

/**
 * Parameters for closing a co-agent (kill and optionally read output).
 */
export interface CloseCoAgentParams {
    /** The backend ID (terminal address) of the co-agent */
    backendId: string;
    /** Whether to read terminal content after closing */
    readContent?: boolean;
}

/**
 * Result of closing a co-agent.
 */
export interface CloseCoAgentResult {
    /** The final identity/status of the co-agent */
    identity: CoAgentHandle;
    /** Terminal content if readContent was true */
    content: string | undefined;
}

/** Optional overrides for API task functions */
export interface ApiOpts {
    /** Use a specific backend instance instead of the module default */
    backend?: CoAgentBackend;
    /** Working directory default for spawn (overrides resolved config) */
    defaultCwd?: string;
}

/** Result of getCoAgentStatus: raw label value plus parsed JSON when applicable */
export interface CoAgentStatus {
    /** Raw label value */
    raw: string;
    /** Parsed value if the label was valid JSON, otherwise the raw string */
    value: unknown;
}

/** Scope for listCoAgentTerminals */
export type ListScope = 'all' | 'co-agents' | 'children';

/** Internal backend instance for the extension */
let coAgentBackend: ReturnType<typeof createBackend> | null = null;
let resolvedConfig: ResolvedCoAgentConfig | null = null;

/**
 * Initialize the co-agent API.
 * Reads config from files/env unless an explicit config is passed.
 * Call this once in your extension's session_start handler (or at process start).
 */
export function initCoAgentApi(config?: CoAgentConfig): void {
    resolvedConfig = resolveCoAgentConfig(config);
    const context = createDefaultBackendContext({
        defaultTimeoutMs: resolvedConfig.defaultTimeoutMs,
        defaultEnv: resolvedConfig.defaultEnv,
        defaultCwd: resolvedConfig.defaultCwd,
    });
    coAgentBackend = createBackend(resolvedConfig.backend, context);
}

/**
 * Get the module default backend instance.
 * Throws if initCoAgentApi hasn't been called.
 */
export function getCoAgentBackend(): ReturnType<typeof createBackend> {
    if (!coAgentBackend) {
        throw new Error('coAgentApi not initialized. Call initCoAgentApi() first.');
    }
    return coAgentBackend;
}

/**
 * Get the resolved config. Requires initCoAgentApi to have been called.
 */
export function getResolvedCoAgentConfig(): ResolvedCoAgentConfig {
    if (!resolvedConfig) {
        throw new Error('coAgentApi not initialized. Call initCoAgentApi() first.');
    }
    return resolvedConfig;
}

/** Resolve which backend to use for a task call */
function resolveBackend(opts?: ApiOpts): CoAgentBackend {
    return opts?.backend ?? getCoAgentBackend();
}

/** Backend ID of the terminal this process runs in, when running inside herdr */
export function getSelfBackendId(): string | undefined {
    return process.env.HC_TERMINAL_ID || undefined;
}

/** Path of the bundled pi extension, for auto-loading into spawned co-agents */
function coAgentExtensionPath(): string | undefined {
    const base = fileURLToPath(new URL('./extension/index.js', import.meta.url));
    if (fs.existsSync(base)) return base;
    const ts = base.replace(/\.js$/, '.ts');
    if (fs.existsSync(ts)) return ts;
    return undefined;
}

/**
 * Build the pi harness command from spawn parameters.
 * Returns full command array starting with 'pi'.
 */
export function buildHarnessCommand(params: SpawnCoAgentParams): string[] {
    const args: string[] = ['pi'];

    // Skills (multiple --skill flags)
    for (const skill of params.skills ?? []) {
        args.push('--skill', skill);
    }

    // Tools
    if (params.allowedTools?.length) {
        args.push('--tools', params.allowedTools.join(','));
    }

    // Extensions
    for (const ext of params.extensions ?? []) {
        args.push('-e', ext);
    }

    // Auto-load our own extension so spawned agents have co-agent tools
    if (!params.bareHarness) {
        const selfExt = coAgentExtensionPath();
        if (selfExt) args.push('-e', selfExt);
    }

    // Model
    if (params.model) {
        args.push('--model', params.model);
    }

    // Thinking level
    if (params.thinking) {
        args.push('--thinking', params.thinking);
    }

    // Additional discretionary args
    for (const arg of params.piArgs ?? []) {
        args.push(arg);
    }

    // Prompt (after --)
    args.push('--', params.prompt);

    return args;
}

/**
 * Spawn a new co-agent.
 * Pass params, get back handle or error.
 */
export async function spawnCoAgentTask(
    params: SpawnCoAgentParams,
    opts?: ApiOpts
): Promise<CoAgentResult<CoAgentHandle>> {
    const backend = resolveBackend(opts);
    const defaultCwd = opts?.defaultCwd ?? getResolvedCoAgentConfig().defaultCwd;
    // Stamp co-agent convention labels: managed marker + parent address when known
    const parentAddr = getSelfBackendId();
    const labels: Record<string, string> = {
        [CO_AGENT_LABELS.MANAGED]: '1',
        ...(parentAddr ? { [CO_AGENT_LABELS.PARENT]: parentAddr } : {}),
        ...params.labels,
    };
    const spawnParams: SpawnParams = {
        name: params.name,
        directory: params.directory ?? defaultCwd,
        backendOptions: params.backendOptions,
        labels,
    };
    return backend.spawn(spawnParams, buildHarnessCommand(params));
}

/**
 * Send a message to a running co-agent.
 */
export async function messageCoAgentTask(
    params: MessageCoAgentParams,
    opts?: ApiOpts
): Promise<CoAgentResult<void>> {
    const backend = resolveBackend(opts);
    const handle: CoAgentHandle = {
        backendId: params.backendId,
        status: 'running',
    };
    return backend.sendPrompt(handle, params.prompt);
}

/**
 * Close a co-agent (kill and optionally read output).
 * Cancels/kills the co-agent and returns its final status.
 */
export async function closeCoAgentTask(
    params: CloseCoAgentParams,
    opts?: ApiOpts
): Promise<CoAgentResult<CloseCoAgentResult>> {
    const backend = resolveBackend(opts);
    const handle: CoAgentHandle = {
        backendId: params.backendId,
        status: 'running',
    };

    const killResult = await backend.kill(handle);
    if (!killResult.ok) {
        return killResult;
    }

    // Get final identity after cancel
    const finalIdentityResult = await backend.getIdentity(handle);
    if (!finalIdentityResult.ok) {
        return finalIdentityResult;
    }

    let content: string | undefined;
    if (params.readContent) {
        const readResult = await backend.read(handle);
        if (readResult.ok) {
            content = readResult.value;
        }
    }

    return {
        ok: true,
        value: {
            identity: finalIdentityResult.value,
            content,
        },
    };
}

/**
 * Interrupt a co-agent (press its stop key) without killing it,
 * so it can be steered with a follow-up message.
 */
export async function interruptCoAgent(
    backendId: string,
    opts?: ApiOpts
): Promise<CoAgentResult<void>> {
    return resolveBackend(opts).interrupt({ backendId, status: 'running' });
}

/**
 * List terminals known to the backend, optionally scoped.
 * 'co-agents': terminals marked by the co-agent label or name prefix.
 * 'children': co-agents spawned by this terminal (requires labels; errors when
 * this process is not itself a herdr terminal).
 */
export async function listCoAgentTerminals(
    opts?: ApiOpts & { scope?: ListScope }
): Promise<CoAgentResult<TerminalInfo[]>> {
    const backend = resolveBackend(opts);
    const scope = opts?.scope ?? 'all';
    const result = await backend.listTerminals();
    if (!result.ok) return result;
    if (scope === 'all') return result;

    const isCoAgent = (t: TerminalInfo) =>
        t.labels?.[CO_AGENT_LABELS.MANAGED] === '1' ||
        (t.name?.startsWith(CO_AGENT_NAME_PREFIX) ?? false);
    const candidates = result.value.filter(isCoAgent);
    if (scope === 'co-agents') return ok(candidates);

    // scope === 'children': filter by parent label (needs per-terminal labels)
    const selfAddr = getSelfBackendId();
    if (!selfAddr) {
        return err(
            'children scope requires this process to run inside a herdr terminal (HC_TERMINAL_ID)'
        );
    }
    const children: TerminalInfo[] = [];
    for (const t of candidates) {
        const info = await backend.getTerminal({ backendId: t.address, status: 'running' });
        if (info.ok && info.value.labels?.[CO_AGENT_LABELS.PARENT] === selfAddr) {
            children.push(info.value);
        }
    }
    return ok(children);
}

/**
 * Get full terminal info (including labels when supported) for a co-agent.
 */
export async function getCoAgentTerminal(
    backendId: string,
    opts?: ApiOpts
): Promise<CoAgentResult<TerminalInfo>> {
    return resolveBackend(opts).getTerminal({ backendId, status: 'running' });
}

/**
 * Get the last status reported by a co-agent via the status label.
 * Returns undefined when no status has been set.
 */
export async function getCoAgentStatus(
    backendId: string,
    opts?: ApiOpts
): Promise<CoAgentResult<CoAgentStatus | undefined>> {
    const info = await getCoAgentTerminal(backendId, opts);
    if (!info.ok) return info;
    const raw = info.value.labels?.[CO_AGENT_LABELS.STATUS];
    if (raw === undefined) return ok(undefined);
    let value: unknown;
    try {
        value = JSON.parse(raw);
    } catch {
        value = raw;
    }
    return ok({ raw, value });
}

/**
 * Set the status label on this terminal (for reporting to a parent),
 * or on an explicit backendId when given.
 */
export async function setCoAgentStatus(
    status: unknown,
    opts?: ApiOpts & { backendId?: string | undefined }
): Promise<CoAgentResult<void>> {
    const backendId = opts?.backendId ?? getSelfBackendId();
    if (!backendId) {
        return err(
            'setCoAgentStatus requires running inside a herdr terminal (HC_TERMINAL_ID) or an explicit backendId'
        );
    }
    const raw = typeof status === 'string' ? status : JSON.stringify(status);
    return resolveBackend(opts).setLabels(
        { backendId, status: 'running' },
        {
            [CO_AGENT_LABELS.STATUS]: raw,
        }
    );
}

/**
 * Wait until a co-agent's program stops working (idle or finished).
 * Blocks up to timeoutMs (default: configured defaultTimeoutMs).
 */
export async function waitForCoAgent(
    backendId: string,
    opts?: ApiOpts & { timeoutMs?: number | undefined }
): Promise<CoAgentResult<void>> {
    return resolveBackend(opts).waitFor(
        { backendId, status: 'running' },
        {
            timeoutMs: opts?.timeoutMs,
        }
    );
}

/** Re-export types for convenience */
export type { CoAgentHandle, CoAgentResult, CoAgentBackend } from './types.js';
export { CO_AGENT_LABELS, CO_AGENT_NAME_PREFIX } from './types.js';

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
import type {
    CoAgentHandle,
    CoAgentResult,
    CoAgentBackend,
    SpawnParams,
    TerminalInfo,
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
    skills: string[];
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

/**
 * Build the pi harness command from spawn parameters.
 * Returns full command array starting with 'pi'.
 */
export function buildHarnessCommand(params: SpawnCoAgentParams): string[] {
    const args: string[] = ['pi'];

    // Skills (multiple --skill flags)
    for (const skill of params.skills) {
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
    const spawnParams: SpawnParams = {
        name: params.name,
        directory: params.directory ?? defaultCwd,
        backendOptions: params.backendOptions,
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

    const cancelResult = await backend.cancel(handle);
    if (!cancelResult.ok) {
        return cancelResult;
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
 * List all co-agent terminals known to the backend.
 */
export async function listCoAgentTerminals(opts?: ApiOpts): Promise<CoAgentResult<TerminalInfo[]>> {
    const backend = resolveBackend(opts);
    return backend.listTerminals();
}

/** Re-export types for convenience */
export type { CoAgentHandle, CoAgentResult, CoAgentBackend } from './types.js';

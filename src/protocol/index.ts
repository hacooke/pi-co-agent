/**
 * Protocol dispatch functions for co-agent operations.
 * These are backend-agnostic and take a CoAgentBackend instance.
 */

import type { CoAgentBackend, SpawnParams, CoAgentHandle, CoAgentResult } from '../types.js';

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

/**
 * Build the pi harness command from spawn parameters.
 * This is backend-agnostic - the same command is passed to any backend's spawn().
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
 * Convert protocol params to backend SpawnParams with defaults from context.
 */
function toSpawnParams(params: SpawnCoAgentParams, defaultCwd: string): SpawnParams {
    return {
        name: params.name,
        directory: params.directory ?? defaultCwd,
        backendOptions: params.backendOptions,
    };
}

/**
 * Spawn a new co-agent.
 * Returns the handle (backendId, workerId, status) of the spawned agent.
 */
export async function spawnCoAgent(
    backend: CoAgentBackend,
    params: SpawnCoAgentParams,
    defaultCwd: string
): Promise<CoAgentResult<CoAgentHandle>> {
    const harnessCmd = buildHarnessCommand(params);
    return backend.spawn(toSpawnParams(params, defaultCwd), harnessCmd);
}

/**
 * Send a message/prompt to a running co-agent.
 */
export async function messageCoAgent(
    backend: CoAgentBackend,
    params: MessageCoAgentParams
): Promise<CoAgentResult<void>> {
    const handle: CoAgentHandle = {
        backendId: params.backendId,
        status: 'running',
    };
    return backend.sendPrompt(handle, params.prompt);
}

/**
 * Close a co-agent (kill it), optionally reading its terminal content.
 * This cancels/kills the co-agent and returns its final status.
 */
export async function closeCoAgent(
    backend: CoAgentBackend,
    params: CloseCoAgentParams
): Promise<CoAgentResult<CloseCoAgentResult>> {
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

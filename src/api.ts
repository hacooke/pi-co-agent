/**
 * High-level API for other extensions to use co-agent functionality.
 * Handles config reading, backend creation, and protocol dispatch internally.
 *
 * Config comes from config files / env vars (see config.ts), not Pi settings,
 * so the API also works from processes external to Pi.
 */

import { createBackend, createDefaultBackendContext } from './backends/index.js';
import { resolveCoAgentConfig, type ResolvedCoAgentConfig } from './config.js';
import type { CoAgentConfig } from './config.js';
import {
    spawnCoAgent,
    messageCoAgent,
    closeCoAgent,
    type SpawnCoAgentParams,
    type MessageCoAgentParams,
    type CloseCoAgentParams,
} from './protocol/index.js';
import type { CoAgentHandle, CoAgentResult } from './types.js';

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
 * Get the resolved config. Requires initCoAgentApi to have been called.
 */
export function getResolvedCoAgentConfig(): ResolvedCoAgentConfig {
    if (!resolvedConfig) {
        throw new Error('coAgentApi not initialized. Call initCoAgentApi() first.');
    }
    return resolvedConfig;
}

/**
 * Get the initialized backend instance.
 * Throws if initCoAgentApi hasn't been called.
 */
export function getCoAgentBackend(): ReturnType<typeof createBackend> {
    if (!coAgentBackend) {
        throw new Error('coAgentApi not initialized. Call initCoAgentApi(pi) first.');
    }
    return coAgentBackend;
}

/**
 * Spawn a new co-agent.
 * Simple interface - pass params, get back handle or error.
 */
export async function spawnCoAgentTask(
    params: SpawnCoAgentParams,
    defaultCwd: string = getResolvedCoAgentConfig().defaultCwd
): Promise<CoAgentResult<CoAgentHandle>> {
    const backend = getCoAgentBackend();
    return spawnCoAgent(backend, params, defaultCwd);
}

/**
 * Send a message to a running co-agent.
 */
export async function messageCoAgentTask(
    params: MessageCoAgentParams
): Promise<CoAgentResult<void>> {
    const backend = getCoAgentBackend();
    return messageCoAgent(backend, params);
}

/**
 * Close a co-agent (kill and optionally read output).
 */
export async function closeCoAgentTask(
    params: CloseCoAgentParams
): Promise<CoAgentResult<{ identity: CoAgentHandle; content: string | undefined }>> {
    const backend = getCoAgentBackend();
    return closeCoAgent(backend, params);
}

/** Re-export types for convenience */
export type {
    SpawnCoAgentParams,
    MessageCoAgentParams,
    CloseCoAgentParams,
} from './protocol/index.js';
export type { CoAgentHandle, CoAgentResult, CoAgentBackendKind } from './types.js';

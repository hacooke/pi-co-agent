/**
 * High-level API for other extensions to use co-agent functionality.
 * Handles config reading, backend creation, and protocol dispatch internally.
 */

import type { ExtensionAPI, Settings } from '@earendil-works/pi-coding-agent';
import { createBackend, createDefaultBackendContext } from './backends/index.js';
import {
    spawnCoAgent,
    messageCoAgent,
    closeCoAgent,
    type SpawnCoAgentParams,
    type MessageCoAgentParams,
    type CloseCoAgentParams,
} from './protocol/index.js';
import type { CoAgentHandle, CoAgentResult, CoAgentBackendKind } from './types.js';

/** Internal backend instance for the extension */
let coAgentBackend: ReturnType<typeof createBackend> | null = null;

/**
 * Initialize the co-agent API from Pi settings.
 * Call this once in your extension's session_start handler.
 */
export function initCoAgentApi(pi: ExtensionAPI): void {
    const settings = pi.getSettings() as Settings;
    const backendKind = (settings.coAgent?.backend as CoAgentBackendKind) ?? 'herdr';
    const context = createDefaultBackendContext();
    coAgentBackend = createBackend(backendKind, context);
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
    defaultCwd: string = process.cwd()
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

/**
 * Backend-agnostic types for co-agent spawning and management.
 * Used by pi-workflows engine and standalone agents.
 */

import type { CoAgentResult } from './result.js';

/** Backend kind - string for extensibility, known values documented */
export type CoAgentBackendKind = string;

/** Known backend kinds (for documentation/validation) */
export const KnownBackendKinds = {
    herdr: 'herdr' as CoAgentBackendKind,
} as const;

/** Re-export CoAgentResult for convenience */
export type { CoAgentResult };

/**
 * Minimal spawn parameters needed by the backend itself.
 * Only what the backend infrastructure needs - CLI args go in harnessCmd.
 */
export interface SpawnParams {
    /** Name to assign to the agent (used for terminal naming) */
    name: string;
    /** Working directory for the agent */
    directory: string;
    /** Backend-specific options */
    backendOptions?: Record<string, unknown> | undefined;
}

/** Herdr-specific backend options */
export interface HerdrBackendOptions {
    /** Herdr space ID (sp...) or space name to place the terminal in */
    space?: string;
    /** Use --no-parent flag (default: true) */
    noParent?: boolean;
    /** Use --no-notify flag (default: true) */
    noNotify?: boolean;
}

/** Enhanced spawn result with herdr tab info */
export interface HerdrSpawnResult {
    backendId: string;
    workerId?: string;
    status: 'running' | 'finished' | 'killed' | 'unknown' | 'not_found';
    /** Herdr tab ID */
    tab?: string;
    /** Herdr tab name */
    tabName?: string;
    /** Whether tab rename was verified */
    tabRenamed?: boolean;
    /** Herdr space ID */
    space?: string;
    /** Any tab/space error */
    tabError?: string;
}

/**
 * Backend infrastructure configuration.
 * Provided once at extension/backend setup time, not per-spawn.
 */
export interface BackendContext {
    /** Command executor (default: system_executor, overridden in tests) */
    executor: (
        args: string[],
        env?: Record<string, string>,
        timeoutMs?: number
    ) => Promise<CommandResult>;
    /** Default launch timeout in ms */
    defaultTimeoutMs?: number | undefined;
    /** Default environment variables for all spawned agents */
    defaultEnv?: Record<string, string> | undefined;
    /** Default working directory */
    defaultCwd?: string | undefined;
}

/** Result of a command execution */
export interface CommandResult {
    stdout: string;
    stderr: string;
    exitCode: number;
}

/**
 * Runtime identity of a spawned co-agent.
 * Returned from spawn, used for message/join operations.
 */
export interface CoAgentHandle {
    /** Backend-specific identifier (e.g., herdr terminal address) */
    backendId: string;
    /** Backend-specific worker/agent identifier */
    workerId?: string | undefined;
    /** Current status */
    status: 'running' | 'finished' | 'killed' | 'unknown' | 'not_found';
}

/** Terminal info from backend list command */
export interface TerminalInfo {
    address: string;
    name?: string | undefined;
    state: 'live' | 'finished' | string;
    agent?: string | undefined;
    reason?: string | undefined;
}

/**
 * Backend interface.
 * Constructed with BackendContext (infrastructure), methods take only runtime params.
 */
export interface CoAgentBackend {
    readonly kind: CoAgentBackendKind;
    /** Spawn a new co-agent */
    spawn(params: SpawnParams, harnessCmd: string[]): Promise<CoAgentResult<CoAgentHandle>>;
    /** Send a prompt to a running co-agent */
    sendPrompt(handle: CoAgentHandle, prompt: string): Promise<CoAgentResult<void>>;
    /** Read terminal output */
    read(handle: CoAgentHandle): Promise<CoAgentResult<string>>;
    /** Get current identity/status */
    getIdentity(handle: CoAgentHandle): Promise<CoAgentResult<CoAgentHandle>>;
    /** Cancel/kill the co-agent */
    cancel(handle: CoAgentHandle): Promise<CoAgentResult<void>>;
    /** List all terminals */
    listTerminals(): Promise<CoAgentResult<TerminalInfo[]>>;
}

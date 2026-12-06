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
 * Label keys used by the co-agent convention.
 * Backends with metadata support attach these; others drop them (name-prefix
 * `co-agent-` is the portable identification floor).
 */
export const CO_AGENT_LABELS = {
    /** Marks a terminal as managed by pi-co-agent (value '1') */
    MANAGED: 'co-agent',
    /** Backend ID of the terminal that spawned this co-agent */
    PARENT: 'co-agent.parent',
    /** Last reported status (string or JSON) */
    STATUS: 'co-agent.status',
    /** Marks a terminal as spawned without the co-agent extension (cannot drain an inbox) */
    BARE: 'co-agent.bare',
} as const;

/** Name prefix given to every spawned co-agent terminal (portable across backends) */
export const CO_AGENT_NAME_PREFIX = 'co-agent-';

/** Optional backend capabilities, reported by the backend */
export interface CoAgentBackendCapabilities {
    /** Backend supports per-terminal key-value labels (set at spawn, mutable, queryable) */
    labels?: boolean;
}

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
    /** Metadata labels to attach (backends without support drop them) */
    labels?: Record<string, string> | undefined;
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

/**
 * Herdr-specific spawn result. Tab discovery/rename is fire-and-forget (see
 * `findAndRenameTab`), so tab details are deliberately absent from the result:
 * spawn returns as soon as the terminal exists.
 */
export interface HerdrSpawnResult {
    backendId: string;
    workerId?: string;
    status: 'running' | 'finished' | 'killed' | 'unknown' | 'not_found';
    /** Herdr space ID the terminal was requested in (raw, not re-resolved) */
    space?: string;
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
        timeoutMs?: number,
        signal?: AbortSignal | undefined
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
    /** True when the process was killed via the caller's AbortSignal */
    aborted?: boolean;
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
    /** Backend terminal name (e.g. `co-agent-dev`), when known at spawn.
     * Doubles as the task correlation id: one task per spawn, so messages
     * carrying the sender's name match back to the spawn without any label. */
    terminalName?: string | undefined;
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
    /** Ingested agent working state (e.g. 'working'/'idle'/'done'), when reported */
    agentStatus?: string | undefined;
    /** Agent turn count, when reported */
    turn?: number | undefined;
    /** Metadata labels, only when the backend supports them */
    labels?: Record<string, string> | undefined;
}

/**
 * Backend interface.
 * Constructed with BackendContext (infrastructure), methods take only runtime params.
 */
export interface CoAgentBackend {
    readonly kind: CoAgentBackendKind;
    /** Optional capability flags */
    readonly capabilities?: CoAgentBackendCapabilities | undefined;
    /** Spawn a new co-agent */
    spawn(params: SpawnParams, harnessCmd: string[]): Promise<CoAgentResult<CoAgentHandle>>;
    /** Send a prompt to a running co-agent */
    sendPrompt(handle: CoAgentHandle, prompt: string): Promise<CoAgentResult<void>>;
    /** Read terminal output */
    read(handle: CoAgentHandle): Promise<CoAgentResult<string>>;
    /** Get current identity/status */
    getIdentity(handle: CoAgentHandle): Promise<CoAgentResult<CoAgentHandle>>;
    /** Get full terminal info including labels (when supported) */
    getTerminal(handle: CoAgentHandle): Promise<CoAgentResult<TerminalInfo>>;
    /** Set metadata labels on a terminal (requires labels capability) */
    setLabels(handle: CoAgentHandle, labels: Record<string, string>): Promise<CoAgentResult<void>>;
    /** Wait until the terminal's program stops working (idle or finished) */
    waitFor(
        handle: CoAgentHandle,
        opts?: { timeoutMs?: number | undefined; signal?: AbortSignal | undefined }
    ): Promise<CoAgentResult<void>>;
    /** Interrupt a running co-agent (press its stop key); it stays alive for steering */
    interrupt(handle: CoAgentHandle): Promise<CoAgentResult<void>>;
    /** Kill the co-agent */
    kill(handle: CoAgentHandle): Promise<CoAgentResult<void>>;
    /** List all terminals */
    listTerminals(): Promise<CoAgentResult<TerminalInfo[]>>;
}

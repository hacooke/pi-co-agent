export interface HcLsResult {
    hidden_finished: number;
    machines: HcMachine[];
    terminals: HcTerminal[];
}

export interface HcMachine {
    name: string;
    state: 'connected' | 'disconnected';
}

export type TerminalState = 'live' | 'finished';
/** Agent working state reported inside `status.state` by `hc get` / `hc ls` */
export type TerminalStatusState = 'done' | 'working' | 'idle';
/** Newer herdr returns `status: { app, state }`; older fixtures carry a bare string */
export interface TerminalStatusInfo {
    app?: string | undefined;
    state?: TerminalStatusState | undefined;
}
export type TerminalStatus = TerminalStatusState | TerminalStatusInfo;
export type TerminalReason = 'killed' | 'exited' | 'stopped_by_restart';

// Base fields present on all terminals
export interface TerminalBase {
    address: string;
    agent: string;
    cwd: string;
    state: TerminalState;
    turn: number;
    where?: string;
    labels?: Record<string, string>;
}

// Live terminal
export interface LiveTerminal extends TerminalBase {
    state: 'live';
    status: TerminalStatus;
    name?: string;
    parent?: string;
}

// Finished terminal
export interface FinishedTerminal extends TerminalBase {
    state: 'finished';
    reason: TerminalReason;
    exit_code?: number;
    signal?: number;
    name?: string;
    parent?: string;
}

export type HcTerminal = LiveTerminal | FinishedTerminal;

// Type guards
export function isLiveTerminal(t: HcTerminal): t is LiveTerminal {
    return t.state === 'live';
}

export function isFinishedTerminal(t: HcTerminal): t is FinishedTerminal {
    return t.state === 'finished';
}

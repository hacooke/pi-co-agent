# Writing a backend

A backend is the only part of pi-co-agent that knows how terminals work. Everything above it — spawning protocol, durable inbox, wait snapshots, wake-on-write, receipts — is backend-neutral and needs no changes.

`herdr` is the reference implementation (`src/backends/herdr/index.ts`). This document is the contract a new backend must satisfy.

## The interface

```typescript
interface CoAgentBackend {
    readonly kind: CoAgentBackendKind;

    getSelfTerminalId(): string | undefined;

    spawn(params: SpawnParams, harnessCmd: string[]): Promise<CoAgentResult<CoAgentHandle>>;
    sendPrompt(handle: CoAgentHandle, prompt: string): Promise<CoAgentResult<void>>;
    read(handle: CoAgentHandle): Promise<CoAgentResult<string>>;
    getIdentity(handle: CoAgentHandle): Promise<CoAgentResult<CoAgentHandle>>;
    getTerminal(handle: CoAgentHandle): Promise<CoAgentResult<TerminalInfo>>;
    waitFor(
        handle: CoAgentHandle,
        opts?: { timeoutMs?: number | undefined; signal?: AbortSignal | undefined }
    ): Promise<CoAgentResult<void>>;
    interrupt(handle: CoAgentHandle): Promise<CoAgentResult<void>>;
    kill(handle: CoAgentHandle): Promise<CoAgentResult<void>>;
    listTerminals(): Promise<CoAgentResult<TerminalInfo[]>>;
}
```

Every method returns `CoAgentResult<T>` from `pi-co-agent`:

```typescript
type CoAgentResult<T> = { ok: true; value: T } | { ok: false; error: string };
```

Never throw for an expected failure (missing terminal, command exit code, timeout) — return `err(message)`. Throwing is reserved for programming errors.

## Types you work with

```typescript
interface BackendContext {
    /** Run a command; forward `signal` and `timeoutMs` to the child */
    executor: (
        args: string[],
        env?: Record<string, string>,
        timeoutMs?: number,
        signal?: AbortSignal
    ) => Promise<CommandResult>;
    defaultEnv: Record<string, string>;
    defaultCwd: string;
    defaultTimeoutMs?: number;
}

interface CommandResult {
    stdout: string;
    stderr: string;
    exitCode: number;
    aborted?: boolean; // the caller's signal killed it
}

interface SpawnParams {
    name: string; // logical name, e.g. "reviewer"
    directory?: string;
    backendOptions?: Record<string, unknown>; // your namespace, e.g. { tmux: { session } }
}

interface CoAgentHandle {
    backendId: string; // your terminal/pane id — used in every later call
    workerId?: string;
    terminalName?: string; // REQUIRED for durable inbox delivery
    status: 'running' | 'finished' | 'killed' | 'unknown' | 'not_found';
}

interface TerminalInfo {
    address: string; // same value as handle.backendId
    name?: string;
    state: 'live' | 'finished' | string;
    agent?: string;
    reason?: string;
    agentStatus?: string; // "working" | "idle" | "done" when knowable
    turn?: number;
}
```

## Per-method contract

### `getSelfTerminalId()`

The id of the terminal this process is running in, or `undefined` when the process is not inside one (an orchestrator, a CI job, a script). This drives:

- resolving the session's own inbox key
- `message_co_agent_parent` (a child must find its parent)
- the `children` list scope

Return `undefined` rather than guessing when the environment variable or socket is absent.

### `spawn(params, harnessCmd)`

`harnessCmd` is the complete argv to run — already built from `SpawnCoAgentParams` (`pi --skill … --model … -- <prompt>`). Run it as given; do not re-parse it.

Requirements:

1. **Return only after the terminal exists** and is addressable — later calls use `backendId` immediately.
2. **Return `terminalName`.** It is the durable inbox key. Without it, delivery falls back to the direct plane and no durability is possible.
3. **Unique names.** If the name is taken, derive a new one (`-2`, `-3`, …) and return the one you used. Names, not addresses, survive restarts, so a relaunch with the same name re-attaches the same inbox.
4. **Non-blocking.** The child's first turn can take minutes; do not wait for it. Cosmetic work (renaming tabs, deriving a workspace) must not block the return.
5. Treat `params.backendOptions?.[<your kind>]` as your namespace; ignore other keys.

### `sendPrompt(handle, prompt)`

Type `prompt` into the running terminal (plus whatever "enter" your backend needs). Used for direct-plane delivery and for stale-marker pings, not for normal inbox delivery — but it must work, because it is the fallback for targets without an inbox.

Return `err` when the terminal is gone; the caller reports it rather than silently dropping the message.

### `read(handle)`

Return the terminal's visible output as text. Used only for debugging and for `close_co_agent`'s optional `readContent`. Keep it cheap and bounded — it is never the delivery path.

### `getIdentity(handle)`

Return the same handle with `status` refreshed (`running` / `finished` / `killed` / `not_found`). Callers use it to decide whether an address is still meaningful.

### `getTerminal(handle)`

Return `TerminalInfo`. This feeds wait snapshots and `list_co_agents`, so report what you can observe:

- `state` — required; `live` while the program runs, `finished` when it exited
- `agentStatus` / `turn` — optional; only if your terminal manager actually surfaces them (herdr ingests them from the running agent). Do not synthesise them.
- `name` — required for inbox key derivation, so always include it when known.

Return `err` when the terminal does not exist; the API degrades to an outcome-only wait snapshot in that case.

### `waitFor(handle, opts)`

Block until the program stops working (idle or finished), then resolve.

Two hard requirements:

1. **Honour `opts.signal`.** Abort the underlying wait (kill the subprocess, cancel the poll) and resolve promptly. This is the user-steering pause: the extension aborts in-flight waits when the human types, and a backend that ignores the signal turns that into a silent no-op. With the default `executor`, pass the signal through — it already maps to `execFile` cancellation.
2. **Treat a timeout as a resolved wait, not an error you swallow.** Return `err` when the wait did not complete (timeout or failure); `waitForCoAgent` converts that into a snapshot with `timedOut: true` for the caller, which is the decision point for re-wait / interrupt / kill.

`opts.timeoutMs` defaults to the configured `defaultTimeoutMs` (300 s) — resolve rather than block forever.

### `interrupt(handle)`

Send the program's stop key (`Ctrl+C` equivalent). The terminal stays alive afterwards: interrupting is for redirecting work, `kill` is for ending it. Do not kill as part of an interrupt.

### `kill(handle)`

End the program. Idempotent: killing an already-finished terminal is `ok`. The caller purges the inbox separately, so a kill must not delete the agent's state directory.

### `listTerminals()`

Return every terminal you know about. Callers filter by the `co-agent-` name prefix and by state; you do not need to mark anything. Include `name` and `state` at minimum.

## Registration and selection

```typescript
import { registerBackendClass } from 'pi-co-agent';
import { TmuxBackend } from './tmux.js';

registerBackendClass('tmux', TmuxBackend);
```

Registration must happen before `initCoAgentApi()` resolves the backend — from your extension factory, or before the first call in a script.

Constructors receive a `BackendContext`. Build one with `createDefaultBackendContext(overrides?)` (system executor, real cwd) or provide your own for tests:

```typescript
initCoAgentApi({ backend: 'tmux', defaultTimeoutMs: 120_000 });
```

`backend` can also come from `.pi/co-agent.json`, `~/.pi/co-agent.json`, or `PI_CO_AGENT_BACKEND`.

## What the core does for you

You do not implement any of this:

- message files, sequence numbers, leases and acks
- wake-on-write (the session watches its own inbox; the backend is not involved)
- read receipts, retention and quarantine
- the child protocol preamble and the quiet-run nudge
- parent/child routing and task correlation (the spawn record and terminal names carry it)
- the `wait_co_agent` snapshot and the delivery of waiting mail in its result

Your backend only has to make a terminal: start it, write to it, read it, wait on it, stop it, list it.

## Remote and multi-machine backends

The inbox lives in a machine-local state root, so delivery to a terminal on another machine currently takes the direct plane: `sendPrompt` into a remote terminal, no durability. If you implement remote spawn, keep the direct plane working as the fallback — that is what `isRemoteTarget()` and the missing-inbox branch already do.

## Testing a backend

Inject a fake executor; assert commands rather than running them:

```typescript
const captured: string[][] = [];
const executor = async (args: string[]) => {
    captured.push(args);
    return { stdout: '{"id":"pane-1"}', stderr: '', exitCode: 0 };
};

const backend = new TmuxBackend(createDefaultBackendContext({ executor }));
const result = await backend.spawn({ name: 'reviewer', directory: '/repo' }, ['pi', '--', 'task']);
expect(result.ok && result.value.terminalName).toBeDefined();
```

For an end-to-end check against real processes, `npm run soak` exercises the public API (spawn → report → collect) and reports delivery metrics; it works for any backend selected in config.

## Reference implementation

`src/backends/herdr/index.ts` shows every method against a real CLI (`hc`), including signal forwarding, name de-duplication, non-blocking cosmetic work, and JSON error handling.

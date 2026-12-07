# pi-co-agent — API guide

For extension authors and tools that drive co-agents programmatically. User-facing docs are in the [README](../README.md).

```typescript
import {
    initCoAgentApi,
    spawnCoAgentTask,
    messageCoAgentTask,
    waitForCoAgent,
    closeCoAgentTask,
} from 'pi-co-agent';
```

Everything is ESM. The package exports the high-level API, the inbox plane, the backend interface, and the tool registration helper.

## Initialisation

Call once per process before any other call — in a Pi extension that is `session_start`:

```typescript
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { initCoAgentApi, registerCoAgentTools } from 'pi-co-agent';

export default function (pi: ExtensionAPI) {
    pi.on('session_start', async (_event, ctx) => {
        initCoAgentApi(); // reads config files + env
        registerCoAgentTools(pi); // optional: expose the tools
    });
}
```

`initCoAgentApi(config?)` accepts an override object and throws nothing; `getCoAgentBackend()` and `getResolvedCoAgentConfig()` throw if it was never called.

```typescript
interface CoAgentConfig {
    backend?: CoAgentBackendKind; // default 'herdr'
    defaultTimeoutMs?: number; // default 300000
    defaultCwd?: string;
    defaultEnv?: Record<string, string>;
    backendOptions?: Record<string, unknown>;
    stateDir?: string; // inbox root
}
```

Resolution order: explicit argument → env → project `.pi/co-agent.json` → user `~/.pi/co-agent.json` → defaults. Environment keys: `PI_CO_AGENT_BACKEND`, `PI_CO_AGENT_TIMEOUT_MS`, `PI_CO_AGENT_CWD`, `PI_CO_AGENT_DEFAULT_ENV`, `PI_CO_AGENT_BACKEND_OPTIONS`, `PI_CO_AGENT_STATE_DIR`.

## Core functions

All return `CoAgentResult<T>` — `{ ok: true, value: T }` or `{ ok: false, error: string }`.

| Function                                            | Purpose                                                        |
| --------------------------------------------------- | -------------------------------------------------------------- |
| `spawnCoAgentTask(params, opts?)`                   | Spawn a child; returns immediately with its handle             |
| `messageCoAgentTask(params, opts?)`                 | Send a message; resolves to `'inbox'` or `'direct'`            |
| `waitForCoAgent(backendId, opts?)`                  | Block until the target stops working; returns a snapshot       |
| `interruptCoAgent(backendId, opts?)`                | Press stop; the agent stays alive for steering                 |
| `closeCoAgentTask(params, opts?)`                   | Kill (and optionally read output); purges the inbox            |
| `getCoAgentTerminal(backendId, opts?)`              | Terminal info: state, agentStatus, turn, name                  |
| `listCoAgentTerminals(opts?)`                       | Scope `'all' \| 'co-agents' \| 'children'`                     |
| `registerCoAgentSelf(opts?)`                        | Create this terminal's inbox (receive mail)                    |
| `drainCoAgentInbox(opts?)`                          | Consume and ack this terminal's mail manually                  |
| `collectMailForInjection(opts?)`                    | Drain + format + ack control mail; the delivery decision point |
| `ackCoAgentMail(messageIds, opts?)`                 | Ack after committing an injection                              |
| `quarantineCoAgentInbox(opts?)`                     | Move undrained mail to `stale/` (fresh-session semantics)      |
| `purgeCoAgentInbox(key, opts?)`                     | Delete an agent's inbox state                                  |
| `getSelfBackendId(opts?)`                           | This process's terminal address, if any                        |
| `resolveSelfInboxKey(opts?)`                        | This process's inbox key (cached per address)                  |
| `getSelfSpawnRecord(opts?)`                         | `{ key, meta }` when this terminal was spawned by a parent     |
| `inboxKeyOf(address, name?)`                        | Derive an inbox key from terminal identity                     |
| `getInboxStore(opts?)`                              | The `InboxStore` instance                                      |
| `setSessionStartedAt(ms)` / `getSessionStartedAt()` | Mark when the session began (mail ageing)                      |
| `pauseActiveWaits()`                                | Abort in-flight waits (what user input does)                   |
| `shouldNudgeQuietRun(state)`                        | Quiet-run nudge decision (pure)                                |
| `buildHarnessCommand(params)`                       | The `pi … -- prompt` argv for a child                          |

### spawnCoAgentTask

```typescript
interface SpawnCoAgentParams {
    name: string;
    prompt: string;
    skills?: string[];
    directory?: string;
    allowedTools?: string[];
    extensions?: string[];
    model?: string;
    thinking?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
    piArgs?: string[];
    backendOptions?: Record<string, unknown>;
    /** Skip loading the pi-co-agent extension into the child (bespoke comms) */
    bareHarness?: boolean;
}
```

Returns a `CoAgentHandle`:

```typescript
interface CoAgentHandle {
    backendId: string; // terminal address, e.g. "t7"
    workerId?: string; // backend worker id
    terminalName?: string; // e.g. "co-agent-reviewer"; doubles as the taskId
    status: 'running' | 'finished' | 'killed' | 'unknown' | 'not_found';
}
```

Side effects of a successful spawn: the child's inbox is created, a spawn record (`meta.json`: parent, bare, spawnedAt) is written next to it, and this terminal's own inbox is created so children can reply. All best-effort — a missing store still allows direct injection. `close_co_agent` deletes the child's whole agent directory, spawn record included.

Unless `bareHarness` is set, the child is launched with this extension loaded and a short protocol preamble prepended to its prompt.

### messageCoAgentTask

```typescript
interface MessageCoAgentParams {
    backendId: string;
    prompt: string;
    type?: 'task' | 'steer' | 'report' | 'control'; // default 'steer'
    taskId?: string;
}
```

Two delivery planes, chosen automatically:

1. **Inbox** (durable) — target is local, has a registered inbox, and is not `bare`. The message is written as a file and the receiver wakes itself. Returns `'inbox'`. The sender's inbox key is attached as `fromKey` so acks can post a read receipt.
2. **Direct** — target has no inbox, is `bare`, or is remote (`machine/t7`). The text is typed into the terminal with a sender envelope. Returns `'direct'`.

A failed direct injection returns `ok: false`; a failed inbox write returns `ok: false`. Nothing is silently dropped.

### waitForCoAgent

```typescript
interface WaitSnapshot {
    timedOut: boolean; // wait ended without the agent stopping working
    interruptedByUser: boolean; // aborted by user input (steering pause)
    state?: string; // terminal state, e.g. "live"
    agentStatus?: string; // "working" | "idle" | "done", when reported
    turn?: number;
}
```

`opts.timeoutMs` overrides the configured default. In-flight waits are registered so `pauseActiveWaits()` (called by the extension on user input, and by any host that can observe user input) aborts them: the wait returns immediately with `interruptedByUser: true` instead of blocking until timeout. `timedOut` is `false` in that case.

## Types

```typescript
type ListScope = 'all' | 'co-agents' | 'children';
type MessageDelivery = 'inbox' | 'direct';

interface TerminalInfo {
    address: string;
    name?: string;
    state: 'live' | 'finished' | string;
    agent?: string;
    reason?: string;
    agentStatus?: string;
    turn?: number;
}

interface ApiOpts {
    backend?: CoAgentBackend; // override the module default
    defaultCwd?: string;
    inboxStore?: InboxStore; // DI, used by tests
    sessionStartedAt?: number; // mail-age framing
}
```

Passing `backend` or `inboxStore` in `ApiOpts` is how tests avoid subprocesses and the real state root.

## Inbox plane

```typescript
import { createInboxStore, InboxStore, inboxKeyOf } from 'pi-co-agent';

const store = await createInboxStore(); // rooted at config.stateDir
await store.ensureInbox('co-agent-reviewer');

const sent = await store.send('co-agent-reviewer', {
    from: 't7',
    type: 'steer',
    body: 'status?',
    fromKey: 'inbox-t7', // optional: enables read receipts
});

const messages = await store.drain('co-agent-reviewer'); // leases
await store.ack(
    'co-agent-reviewer',
    messages.map(m => m.id)
); // consumes
```

### Message shape

```typescript
interface InboxMessage {
    id: string; // uuid
    seq: number; // per-receiver monotonic, assigned by the store
    from: string; // sender terminal address
    to: string; // receiver inbox key
    at: string; // ISO8601
    type: 'task' | 'steer' | 'report' | 'control';
    taskId?: string;
    replyTo?: string;
    body: string;
    fromKey?: string; // sender's inbox key, for receipts
}
```

### Semantics

- **Keys.** `co-agent-<name>` → the sanitised terminal name; otherwise `inbox-<address>`. Names are globally unique, so they survive restarts and relaunches.
- **Sequence.** Retained `claims/claim-<n>` files are the ledger: a number is never reissued while its message exists. `seq` gives ordering and duplicate detection.
- **Lease/ack.** `drain` atomically renames messages into `leased/`. Unacked leases redeliver after `leaseTtlMs` (default 10 min, measured from the lease, not the write). `ack` moves them to `acked/`; acks are idempotent.
- **Receipts.** `ack` posts `{ type: 'control', replyTo: <id>, body: 'acked', from: <receiver key> }` to the sender's inbox when `fromKey` is set and the acked message is not itself `control`. Control messages are never receipted, so there is no loop. They are consumed silently — not injected into the model.
- **Retention.** Undrained mail older than `inboxTtlMs` (30d) moves to `stale/`; stale mail older than `staleTtlMs` (90d) is deleted; `acked/` is trimmed to `ackedMaxFiles` (200) / 24h. Sweeps are throttled to once per hour per agent (`gcSweepIntervalMs`).

```typescript
interface InboxStoreOptions {
    ackedTtlMs?: number;
    ackedMaxFiles?: number;
    leaseTtlMs?: number;
    inboxTtlMs?: number;
    staleTtlMs?: number;
    gcSweepIntervalMs?: number; // 0 = sweep on every drain
}
```

Store methods: `hasInbox`, `ensureInbox`, `send`, `drain`, `ack`, `pendingCount`, `purge`, `quarantineInbox`, `setMeta`, `getMeta`, `listAgents`, `inboxDirFor`.

## Using the tools in your own extension

`registerCoAgentTools(pi)` registers all tools inactive except `co_agent_enable`; `activateTools(pi, names)` unlocks specific ones. The bundled extension does more than register tools — if you want its behaviour, load the extension rather than the helper:

- watches the inbox and injects mail (`fs.watch`, idle → follow-up turn, busy → steer)
- drains at `agent_before_settle` and nudges quiet co-agents
- aborts waits on user input (`pauseActiveWaits`)
- marks mail older than the session start when injecting

## Backends

Full contract and per-method requirements: [BACKENDS.md](BACKENDS.md).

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
        opts?: { timeoutMs?: number; signal?: AbortSignal }
    ): Promise<CoAgentResult<void>>;
    interrupt(handle: CoAgentHandle): Promise<CoAgentResult<void>>;
    kill(handle: CoAgentHandle): Promise<CoAgentResult<void>>;
    listTerminals(): Promise<CoAgentResult<TerminalInfo[]>>;
}
```

Register one with `registerBackendClass('my-backend', MyBackend)` and select it via config `backend`. A backend receives a `BackendContext`:

```typescript
interface BackendContext {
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
```

Always forward the `signal` to whatever runs the command — the steering pause depends on it, and a dropped signal makes cancellation a silent no-op.

Backends own no metadata: identity is the terminal name/address, and spawn-time facts live in the inbox directory's spawn record. A backend therefore needs no label or attribute store.

## Error handling

| Situation                        | Behaviour                                                     |
| -------------------------------- | ------------------------------------------------------------- |
| Store unavailable                | `send` errors; messaging falls back to direct injection       |
| Inbox write fails                | `ok: false`, nothing typed into the terminal                  |
| Direct injection fails           | `ok: false` with the backend error                            |
| Target has no inbox              | direct injection (works, no durability)                       |
| Target is remote (`machine/t7`)  | direct injection (state root is machine-local)                |
| Wait times out / user interrupts | `ok: true` with a snapshot (`timedOut` / `interruptedByUser`) |
| Watcher cannot arm               | degraded: mail arrives at the next turn; retried with backoff |

## Testing your integration

Inject a `BackendContext.executor` fake and an `InboxStore` on a temp directory:

```typescript
const opts = { backend: new HerdrBackend({ executor, defaultTimeoutMs: 1000 }), inboxStore: store };
await spawnCoAgentTask({ name: 'dev', prompt: 'task' }, opts);
```

The repository's own suites (`test/`, `test/reliability/`) use exactly this shape, plus `npm run soak` for real-process delivery measurements.

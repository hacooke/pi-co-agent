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

Everything is ESM. The package exports the high-level API, the inbox plane, and the backend interface. The tool registration helper is on the `pi-co-agent/tools` subpath: it imports `typebox`, which Pi provides only to the in-process extension, so the package root must stay typebox-free for resolver/runner child processes that import it.

## Initialisation

Call once per process before any other call — in a Pi extension that is `session_start`:

```typescript
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { initCoAgentApi } from 'pi-co-agent';
import { registerCoAgentTools } from 'pi-co-agent/tools';

export default function (pi: ExtensionAPI) {
    pi.on('session_start', async (_event, ctx) => {
        initCoAgentApi(); // reads config files + env
        registerCoAgentTools(pi); // optional: expose the tools
    });
}
```

`initCoAgentApi(config?)` accepts an override object and throws nothing; `getCoAgentBackend()` and `getResolvedCoAgentConfig()` throw if it was never called. Re-initialising drops the cached inbox store and self key, so a new `stateDir` takes effect (use one init per runner process in production).

```typescript
interface CoAgentConfig {
    backend?: CoAgentBackendKind; // default 'herdr'
    defaultTimeoutMs?: number; // default 300000
    defaultCwd?: string;
    defaultEnv?: Record<string, string>;
    backendOptions?: Record<string, unknown>;
    stateDir?: string; // inbox root
    reportToolNames?: string[]; // replaces the default reporting tools (first = nudge tool)
}
```

Resolution order: explicit argument → env → project `.pi/co-agent.json` → user `~/.pi/co-agent.json` → defaults. Environment keys: `PI_CO_AGENT_BACKEND`, `PI_CO_AGENT_TIMEOUT_MS`, `PI_CO_AGENT_CWD`, `PI_CO_AGENT_DEFAULT_ENV`, `PI_CO_AGENT_BACKEND_OPTIONS`, `PI_CO_AGENT_STATE_DIR`, `PI_CO_AGENT_REPORT_TOOLS`.

## Core functions

Every fallible operation returns `CoAgentResult<T>` — `{ ok: true, value: T }` or
`{ ok: false, error: string }`. That includes the whole inbox family (`receiveCoAgentMessages`,
`ackCoAgentMessages`, `ackCoAgentMail`, `quarantineCoAgentInbox`, `purgeCoAgentInbox`), so a runner
retries or logs a failure instead of catching an exception mid-flight.

Only three calls still return plain values, and all are intentionally non-fallible in practice:
`getInboxStore`, `resolveSelfInboxKey` and `getResolvedCoAgentConfig` throw solely when
`initCoAgentApi()` was never called. Treat any throw from them as a programmer error, not a runtime
condition.

**Call shape.** Three consistent families: task-shaped calls take `(params, opts?)`; single-entity
lookups take `(id, opts?)`; and key-scoped inbox calls take `(key, …, opts?)`. The one documented
exception is `ensureCoAgentInbox(key, meta?, opts?)`, whose optional spawn record sits between the
key and the options — it is the only call that writes a mailbox _and_ its metadata.

| Function                                            | Purpose                                                                    |
| --------------------------------------------------- | -------------------------------------------------------------------------- |
| `spawnCoAgentTask(params, opts?)`                   | Spawn a child; returns immediately with its handle                         |
| `messageCoAgentTask(params, opts?)`                 | Send a message; resolves to `'inbox'` or `'direct'`                        |
| `sendCoAgentMessage(params, opts?)`                 | Send to a participant key; never falls back to typing                      |
| `messageCoAgentParent(params, opts?)`               | Child side: reply to the terminal or logical parent                        |
| `ensureCoAgentInbox(key, meta?, opts?)`             | Create a participant mailbox (+ optional spawn record)                     |
| `receiveCoAgentMessages(key, opts?)`                | Lease a participant's pending mail (ack after committing)                  |
| `ackCoAgentMessages(key, ids, opts?)`               | Ack committed mail (typed result); posts read receipts                     |
| `listCoAgentChildren(parentKey, opts?)`             | List children of a logical participant (parent needs no terminal identity) |
| `waitForCoAgent(backendId, opts?)`                  | Block until the target stops working; returns a snapshot                   |
| `interruptCoAgent(backendId, opts?)`                | Press stop; the agent stays alive for steering                             |
| `closeCoAgentTask(params, opts?)`                   | Kill (and optionally read output); purges only when closed                 |
| `getCoAgentTerminal(backendId, opts?)`              | Terminal info: state, agentStatus, turn, name                              |
| `listCoAgentTerminals(opts?)`                       | Scope `'all' \| 'co-agents' \| 'children'`                                 |
| `registerCoAgentSelf(opts?)`                        | Create this terminal's inbox (receive mail)                                |
| `drainCoAgentInbox(opts?)`                          | Consume and ack this terminal's mail manually                              |
| `collectMailForInjection(opts?)`                    | Drain + format + ack control mail; the delivery decision point             |
| `ackCoAgentMail(messageIds, opts?)`                 | Ack this terminal's committed injection (typed result)                     |
| `quarantineCoAgentInbox(opts?)`                     | Move undrained mail to `stale/`; returns the count moved                   |
| `purgeCoAgentInbox(key, opts?)`                     | Delete an agent's inbox state (typed result)                               |
| `getSelfBackendId(opts?)`                           | This process's terminal address, if any                                    |
| `resolveSelfInboxKey(opts?)`                        | This process's inbox key (cached per address)                              |
| `resolveCoAgentStateRoot(opts?)`                    | Config-aware inbox root to forward to a child                              |
| `getSelfSpawnRecord(opts?)`                         | `{ key, meta }` when this terminal was spawned by a parent                 |
| `getSelfSpawnRecordWithRetry(opts?)`                | Same, retried briefly to cover the write-after-spawn race                  |
| `inboxKeyOf(address, name?)`                        | Derive an inbox key from terminal identity                                 |
| `getInboxStore(opts?)`                              | The `InboxStore` instance                                                  |
| `setSessionStartedAt(ms)` / `getSessionStartedAt()` | Mark when the session began (mail ageing)                                  |
| `pauseActiveWaits(reason?)`                         | Abort in-flight waits (user input or injected mail)                        |
| `shouldNudgeQuietRun(state)`                        | Quiet-run nudge decision (pure)                                            |
| `buildCoAgentNudge(reportToolName?)`                | Nudge text naming that report tool (default `message_co_agent_parent`)     |
| `selectNudgeReportTool(reportToolNames?)`           | Report tool the nudge names: the first configured tool                     |
| `DEFAULT_NUDGE_REPORT_TOOL`                         | `'message_co_agent_parent'` — default nudge tool                           |
| `normalizeReportToolNames(value)`                   | Trim/normalise a tool list; non-strings reject the whole value             |
| `DEFAULT_REPORT_TOOL_NAMES`                         | `['message_co_agent_parent', 'message_co_agent']` (order = preference)     |
| `buildHarnessCommand(params)`                       | Child argv: `env K=V … <piBinary> … -- prompt`                             |

### spawnCoAgentTask

```typescript
interface SpawnCoAgentParams {
    name: string;
    prompt: string;
    skills?: string[];
    directory?: string;
    allowedTools?: string[]; // reporting tools + drain_inbox are always added
    extensions?: string[];
    model?: string;
    thinking?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
    piArgs?: string[];
    backendOptions?: Record<string, unknown>;
    /** Skip loading the pi-co-agent extension into the child (bespoke comms) */
    bareHarness?: boolean;
    /** Logical parent inbox key for non-terminal spawners; skips terminal detection */
    parentKey?: string;
    /** Resolved pi executable; defaults to "pi" */
    piBinary?: string;
    /** Environment forwarded into the child as `env KEY=value …` */
    env?: Record<string, string>;
    /** Host-specific reporting tools for the child, forwarded as
     * `PI_CO_AGENT_REPORT_TOOLS` unless `env` already sets it */
    reportToolNames?: string[];
    /** Skip the user's default extensions; explicit extensions still load */
    noDefaultExtensions?: boolean;
}
```

Returns a `CoAgentHandle`:

```typescript
interface CoAgentHandle {
    backendId: string; // terminal address, e.g. "t7"
    workerId?: string; // backend worker id
    terminalName?: string; // e.g. "co-agent-reviewer"; doubles as the taskId
    inboxKey?: string; // durable inbox key derived from terminalName
    status: 'running' | 'finished' | 'killed' | 'unknown' | 'not_found';
}
```

Side effects of a successful spawn: the child's inbox is created, a spawn record (`meta.json`:
`parent` or `parentKey`, `bare`, `spawnedAt`) is written next to it, and the parent's inbox is
created so children can reply. With a terminal parent these writes stay best-effort (direct
injection still works). With `parentKey` the spawn record is the child's only reply route, so a
failed record/inbox write returns `ok: false` **and best-effort kills the launched terminal** before
returning (the error says whether the cleanup kill succeeded). An invalid `parentKey` fails before
anything is launched.
`close_co_agent` deletes the child's whole agent directory, spawn record included, once the terminal
is provably closed.

Unless `bareHarness` is set, the child is launched with this extension loaded and a short protocol
preamble prepended to its prompt. The preamble is also included for a `parentKey` (logical parent)
spawn. `env` is prepended to the harness argv, so `PI_CO_AGENT_STATE_DIR` and
`PI_CO_AGENT_BACKEND` reach the child without shell quoting. When the caller does not set
`PI_CO_AGENT_STATE_DIR`, spawn forwards the live store root automatically, so parent and child cannot
disagree. If you need the root yourself (manual env, diagnostics), use
`await resolveCoAgentStateRoot()`: unlike plain `resolveStateRoot()`, it honours config `stateDir`.

### closeCoAgentTask

```typescript
interface CloseCoAgentParams {
    backendId: string;
    readContent?: boolean;
    /** Authoritative inbox key from the spawn handle, for terminals that are already gone */
    inboxKey?: string;
}
```

The kill outcome is decided before anything is purged. The purge requires a positive closed signal:
kill succeeded, `getTerminal` reports `finished`, or `getIdentity` reports
`finished`/`killed`/`not_found`. A live, `restarting`, `starting`, unknown-state, or transport-fault
terminal returns the kill error and keeps `meta.json` and all mail, because the child may still
report. When the terminal may already be missing, pass the handle's `inboxKey` so the purge still
has an authoritative key (a pre-kill `getTerminal` cannot derive one from a vanished terminal).

### messageCoAgentTask

```typescript
interface MessageCoAgentParams {
    backendId: string;
    prompt: string;
    type?: 'task' | 'steer' | 'report' | 'control'; // default 'steer'
    taskId?: string;
    /** Error instead of falling back to direct terminal injection */
    requireInbox?: boolean;
}
```

Two delivery planes, chosen automatically:

1. **Inbox** (durable) — target is local, has a registered inbox, and is not `bare`. The message is written as a file and the receiver wakes itself. Returns `'inbox'`. The sender's inbox key is attached as `fromKey` so acks can post a read receipt.
2. **Direct** — target has no inbox, is `bare`, or is remote (`machine/t7`). The text is typed into the terminal with a sender envelope. Returns `'direct'`.

A failed direct injection returns `ok: false`; a failed inbox write returns `ok: false`. Nothing is silently dropped. With `requireInbox: true`, every direct-plane case returns `ok: false` (remote target, missing/unregistered inbox, bare harness, or unavailable store) — use it from an orchestrator that must never type into a pane.

### waitForCoAgent

```typescript
type WaitKind = 'success' | 'timeout' | 'fault' | 'aborted' | 'interrupted';

interface WaitSnapshot {
    kind: WaitKind; // branch on this, not on prose in `error`
    timedOut: boolean; // derived: true for timeout and fault
    interruptedByUser: boolean; // user input paused the wait; false for mail
    aborted?: boolean; // aborted by the caller-supplied AbortSignal
    error?: string; // backend failure text, preserved on timeout/failure
    state?: string; // terminal state, e.g. "live"
    agentStatus?: string; // "working" | "idle" | "done", when reported
    turn?: number;
}
```

`opts.timeoutMs` overrides the configured default. `opts.signal` is forwarded to
`backend.waitFor`, and the API also races the wait against the abort, so a caller cancellation (a
workflow node timeout or run cancellation) resolves promptly even if a backend ignores the signal.
An already-aborted signal short-circuits without leaking the backend promise's rejection. The end
states are distinct:

- success: `kind: 'success'`, `timedOut: false`, no `aborted`/`error`
- timeout: `kind: 'timeout'`, `timedOut: true`, backend text in `error` (re-wait is safe)
- backend fault: `kind: 'fault'`, `timedOut: true`, backend text in `error`
  (permanent — fail the node instead of re-waiting forever)
- caller abort: `kind: 'aborted'`, `aborted: true`, `timedOut: false`; steering pause gives
  `kind: 'interrupted'` and `interruptedByUser: true`, an inbound-mail interrupt gives
  `kind: 'interrupted'` and `interruptedByUser: false`

The backend supplies the classification structurally: `waitFor` returns
`{ outcome: 'completed' | 'timeout' | 'fault' | 'aborted', error? }` (see
[BACKENDS.md](BACKENDS.md)). The API never parses error prose. Herdr classifies its own budget
expiry from elapsed time versus the requested timeout; every other failure is a `fault`.
Malformed results and a legacy 0.1-shaped `{ ok: false }` are normalized to `fault`; a legacy
`{ ok: true }` maps to `completed`, because under the 0.1 contract a resolved wait meant the
program stopped working. Neither path can produce an undefined outcome.

In-flight waits are also registered so `pauseActiveWaits(reason?)` aborts them: the wait returns
immediately with `kind: 'interrupted'` instead of blocking until timeout. The extension calls it on
user input (`interruptedByUser: true`, the default wording) and when it injects inbound mail
(`interruptedByUser: false`, `WAIT_INTERRUPTED_BY_MAIL`), so a report is never stuck behind a wait.
A host that injects mail itself should call it with its own reason.

### Logical participants (non-terminal parents)

A participant is a durable inbox key with no terminal. It uses the same store as a co-agent, so
sequence numbers, leases, acks, receipts, and retention all apply.

```typescript
import {
    ensureCoAgentInbox,
    sendCoAgentMessage,
    receiveCoAgentMessages,
    ackCoAgentMessages,
    messageCoAgentParent,
    listCoAgentChildren,
} from 'pi-co-agent';

await ensureCoAgentInbox('pi-workflows-run-r1'); // before spawn

const spawned = await spawnCoAgentTask(
    { name: 'dev', prompt: 'task', parentKey: 'pi-workflows-run-r1' },
    opts
);

// Child side: the spawn record carries parentKey (the child itself is still a terminal)
await messageCoAgentParent({ prompt: 'done', type: 'report' }, childOpts);

// Parent side: drain → commit → ack (the order is mandatory)
const received = await receiveCoAgentMessages('pi-workflows-run-r1', opts);
if (received.ok) {
    // ...commit the report... (skip/ack `control` receipts, never parse them)
    await ackCoAgentMessages(
        'pi-workflows-run-r1',
        received.value.map(message => message.id),
        opts
    );
}

const children = await listCoAgentChildren('pi-workflows-run-r1', opts);
```

| Function                                | Semantics                                                                                                                                                                                                                                                  |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ensureCoAgentInbox(key, meta?, opts?)` | Creates the mailbox directories (idempotent), optionally writes a spawn record. Call before spawning so an immediate report cannot race creation.                                                                                                          |
| `sendCoAgentMessage(params, opts?)`     | Always durable. `toKey` is a mailbox, never a terminal address, so there is no direct fallback. Creates the mailbox if missing. Attaches `fromKey` for read receipts.                                                                                      |
| `receiveCoAgentMessages(key, opts?)`    | Leases pending messages in `seq` order. A second receive sees nothing until ack or lease expiry. Works for any key.                                                                                                                                        |
| `ackCoAgentMessages(key, ids, opts?)`   | Moves committed messages to `acked/`, idempotent, posts a `control` receipt to `fromKey` when that sender still has an inbox. Returns `CoAgentResult<void>` (no throw). Ack only after the effect is committed; a crash between commit and ack redelivers. |
| `messageCoAgentParent(params, opts?)`   | Child-side reply. Prefers `meta.parentKey` (logical parent), then `meta.parent` (terminal parent). Retries the spawn-record lookup briefly to cover the write-after-spawn race.                                                                            |
| `listCoAgentChildren(parentKey, opts?)` | Terminals whose spawn record `parentKey` matches. No terminal identity required on the parent side.                                                                                                                                                        |

Spawn records are the routing source: `parentKey` for logical participants, `parent` for terminal
parents. A child spawned with `parentKey` gets the protocol preamble even though its parent has no
backend address.

**`receiveCoAgentMessages` can return `control` messages.** They are read receipts posted by another
participant's `ack` (`body: 'acked'`, `replyTo: <message id>`). Never parse a `control` message as a
task report; ack it silently in the same batch. If you do not ack it, it redelivers every lease TTL.
Receipts are suppressed when the sender has no inbox, so acking a report after closing a child does
not recreate its directory.

**Reply identity.** `parentKey` removes the terminal requirement for the _parent_; the child still
needs its own backend terminal identity to resolve which inbox key is its own (and to find its spawn
record). A backend without `getSelfTerminalId` cannot host a replying child.

**Both fields.** When a spawn supplies `parentKey`, only `parentKey` is recorded (routing prefers
it). A terminal parent that also passes `parentKey` is therefore not matched by
`listCoAgentTerminals({ scope: 'children' })` (which matches `meta.parent`); use
`listCoAgentChildren(parentKey)` instead.

```typescript
interface SendCoAgentMessageParams {
    toKey: string;
    from: string;
    fromKey?: string; // attach so the receiver's ack can post a receipt
    type: 'task' | 'steer' | 'report' | 'control';
    body: string;
    taskId?: string;
    replyTo?: string;
}

interface MessageCoAgentParentParams {
    prompt: string;
    type?: 'steer' | 'report'; // default 'steer'
    taskId?: string; // default: this agent's inbox key
}

interface SpawnRecordLookupOptions {
    attempts?: number; // default 6
    delayMs?: number; // default 100
}
// messageCoAgentParent opts also accept { spawnRecordRetry: SpawnRecordLookupOptions }
```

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

`messageCoAgentParent` and `getSelfSpawnRecordWithRetry` additionally accept
`{ spawnRecordRetry?: SpawnRecordLookupOptions }` to tune the spawn-record lookup window.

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

- **Keys.** `co-agent-<name>` → the sanitised terminal name; otherwise `inbox-<address>`. Names are globally unique, so they survive restarts and relaunches. Participant keys are also sanitised to `[A-Za-z0-9._-]`; two raw keys that sanitise to the same string share one mailbox, so pass a filesystem-safe key (and use the sanitised value returned by `ensureCoAgentInbox`).
- **Sequence.** Retained `claims/claim-<n>` files are the ledger: a number is never reissued while its message exists. `seq` gives ordering and duplicate detection.
- **Lease/ack.** `drain` atomically renames messages into `leased/`. Unacked leases redeliver after `leaseTtlMs` (default 10 min, measured from the lease, not the write). `ack` moves them to `acked/`; acks are idempotent.
- **Receipts.** `ack` posts `{ type: 'control', replyTo: <id>, body: 'acked', from: <receiver key> }` to the sender's inbox when `fromKey` is set, the acked message is not itself `control`, and the sender still has an inbox (a receipt never resurrects a purged/closed mailbox). Control messages are never receipted, so there is no loop. They are consumed silently — not injected into the model — and a participant runner must ack them silently too, never treat them as reports.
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

`registerCoAgentTools(pi)` registers all tools inactive except `co_agent_enable`; `activateTools(pi, names)` unlocks specific ones. Both live on the `pi-co-agent/tools` subpath (they need `typebox`, which the package root deliberately does not import). The bundled extension does more than register tools — if you want its behaviour, load the extension rather than the helper:

- watches the inbox and injects mail (`fs.watch`, idle → follow-up turn, busy → steer)
- drains at `agent_before_settle` and nudges quiet co-agents
- aborts waits on user input and on injected mail (`pauseActiveWaits`)
- marks mail older than the session start when injecting

### Quiet-run nudge

A spawned co-agent that settles without reporting gets a bounded reminder (at most `MAX_QUIET_RUN_NUDGES` = 2 consecutive quiet runs). The tool list is configurable, so a host integration that reports through another tool is not nudged toward `message_co_agent_parent`:

```typescript
default(pi, {
    reportToolNames: ['workflow_status', 'message_co_agent_parent'],
});
```

Resolution is order-based: the nudge names the **first** configured tool, so no downstream tool name is known to this library. `CoAgentExtensionOptions.reportToolNames` overrides the resolved config for that session; the config path is `reportToolNames` in `co-agent.json` or `PI_CO_AGENT_REPORT_TOOLS` (JSON array or comma-separated), defaulting to `['message_co_agent_parent', 'message_co_agent']` — which reproduces the historical wording byte-for-byte. Only configured sending/reporting tools count as activity; `drain_inbox` and `co_agent_enable` never do. `buildCoAgentNudge(toolName)` is exported for hosts that emit their own reminder text.

**The list replaces the defaults; it does not extend them.** A host that sets `reportToolNames: ['workflow_status']` gets a child for which `message_co_agent_parent` is no longer reporting activity: a child that reports to its parent the ordinary way is still nudged, and the nudge names a tool it may not even have. Include the standard tools when they remain valid:

```typescript
reportToolNames: ['workflow_status', 'message_co_agent_parent', 'message_co_agent'];
```

This also reaches ordinary co-agents: the resolved list is forwarded to every child as `PI_CO_AGENT_REPORT_TOOLS`, and the variable is inherited by anything spawned from that process. Set it only when the whole subtree really has a different reporting vocabulary.

`reportToolNames` on the extension is **session-only**: it is not written to spawned children. Spawn forwards the _resolved config_ list to the child as `PI_CO_AGENT_REPORT_TOOLS`, so a host whose parent-side vocabulary is not in config must also pass it explicitly — either `spawnCoAgentTask({ reportToolNames: [...] })` (caller wins, forwarded verbatim) or `env: { PI_CO_AGENT_REPORT_TOOLS: '…' }` (raw env wins over everything). Otherwise parent and child disagree: the child would be nudged toward `message_co_agent_parent` and its own report calls would not clear the streak.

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
    ): Promise<CoAgentWaitResult>; // { outcome: 'completed'|'timeout'|'fault'|'aborted', error? }
    // Only waitFor is not a CoAgentResult: the outcome itself is the result.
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

| Situation                         | Behaviour                                                                     |
| --------------------------------- | ----------------------------------------------------------------------------- |
| Store unavailable                 | `send` errors; messaging falls back to direct injection                       |
| Inbox write fails                 | `ok: false`, nothing typed into the terminal                                  |
| Direct injection fails            | `ok: false` with the backend error                                            |
| Target has no inbox               | direct injection (works, no durability)                                       |
| Target is remote (`machine/t7`)   | direct injection (state root is machine-local)                                |
| `requireInbox` cannot use inbox   | `ok: false`; no direct injection, nothing typed                               |
| Wait times out                    | `ok: true` snapshot with `kind: 'timeout'`, `timedOut: true`, backend `error` |
| Backend wait fault                | `ok: true` snapshot with `kind: 'fault'`, `timedOut: true`, backend `error`   |
| Ack store unavailable             | `ok: false` (`ackCoAgentMessages` returns, never throws)                      |
| Wait aborted by caller signal     | `ok: true` snapshot with `aborted: true`                                      |
| Wait interrupted by user input    | `ok: true` snapshot with `interruptedByUser: true`                            |
| Wait interrupted by mail          | `ok: true` snapshot with `interruptedByUser: false`                           |
| Close a missing/finished terminal | `ok: true` (idempotent); inbox purged                                         |
| Failed kill, terminal still live  | `ok: false`; inbox and spawn record left intact                               |
| Failed kill, state unverifiable   | `ok: false` (transport fault); no purge, retry the close                      |
| `parentKey` reply path unwritable | `ok: false` from spawn; the launched terminal is killed first                 |
| Watcher cannot arm                | degraded: mail arrives at the next turn; retried with backoff                 |

## Testing your integration

Inject a `BackendContext.executor` fake and an `InboxStore` on a temp directory:

```typescript
const opts = { backend: new HerdrBackend({ executor, defaultTimeoutMs: 1000 }), inboxStore: store };
await spawnCoAgentTask({ name: 'dev', prompt: 'task' }, opts);
```

The repository's own suites (`test/`, `test/reliability/`) use exactly this shape, plus `npm run soak` for real-process delivery measurements.

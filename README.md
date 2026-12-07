# pi-co-agent

**Durable co-agent spawning and messaging for Pi. Built for herdr-core, plug in any multiplexer.**

One Pi session spawns another, hands it a task, and keeps working. Inter-agent messages travel
through an on-disk inbox so a busy, idle, or restarting agent still receives them. Currently built
to run on `herdr-core`/`herdr-app`, but the pluggable `CoAgentBackend` interface can be implemented
for any multiplexer.

## Install

```bash
pi install npm:@hacooke/pi-co-agent
```

Restart Pi (or `/reload`). Requires [herdr](https://herdr.dev/) (`hc`) on `PATH` (or your custom
backend).

Or try it out with `pi -e npm:@hacooke/pi-co-agent`.

## Try this first

No setup needed, your agent has the tools. Ask it to delegate:

```text
Spawn a co-agent to fix the flaky test in `src/queue.ts` while you continue testing.
```

```text
Create a new worktree `feature` and spawn a co-agent to plan our next feature.
```

## What you get

- **Pluggable backends:** Spawn, send, read, wait and kill go through `CoAgentBackend`. `herdr` is
  the reference implementation — [writing another](docs/API.md#backends) is one class.
- **Non-blocking spawn:** `spawn_co_agent` returns at once; the child's report lands later. No
  terminal babysitting.
- **A durable inbox, not a terminal read:** Messages are files on disk. A receiver that is mid-task,
  idle, or restarting still gets its mail — the next turn or a file-watch wake delivers it.
- **Ask, don't guess:** Children can reply mid-task (`type: 'steer'`) or finish (`type: 'report'`),
  and a quiet child is nudged rather than silently abandoned.
- **Minimal context:** One small `co_agent_enable` tool is visible; the rest appear only when you
  need them, and spawned children get their reply tools automatically.
- **An agent-spawning API:** Need inter-agent communication in your own extension? Co-agent actions
  are wrapped into an API which re-uses `pi-co-agent`'s backend configuration.
- **Non-terminal participants:** A workflow runner or service can own a durable inbox and act as a
  parent without being a terminal. See [External orchestrators](#external-orchestrators-non-terminal-participants).

## What the agent sees

A parent waiting on a child gets the report inside the wait result:

```
Co-agent stopped working. Snapshot: state=live agentStatus=idle turn=4

[co-agent-mail #3 report from=t8s task=co-agent-reviewer]
Fixed in src/queue.ts — the timer was never unref'd. Tests pass.
```

## Tools

| Tool                      | What it does                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------ |
| `co_agent_enable`         | Unlock the rest of these tools for this session                                      |
| `spawn_co_agent`          | Launch a co-agent                                                                    |
| `message_co_agent`        | Send a message to a co-agent                                                         |
| `message_co_agent_parent` | Child side: reply to the parent (inbox, else direct); `type: 'report'` ends the task |
| `wait_co_agent`           | Block until it stops working — includes any waiting mail                             |
| `interrupt_co_agent`      | Stop it without killing; it stays alive for steering                                 |
| `close_co_agent`          | Kill it, optionally read its output                                                  |
| `read_co_agent`           | Debug a stuck terminal                                                               |
| `list_co_agents`          | Children / co-agents / all terminals                                                 |
| `drain_inbox`             | Manually consume mail (normally injected for you)                                    |
| `register_co_agent`       | Opt this session in as a message recipient                                           |

Tool parameters and the programmatic API: [docs/API.md](docs/API.md).

## External orchestrators (non-terminal participants)

A workflow runner, service, or script can be a full participant without a terminal. It owns a
durable inbox key, spawns children with `parentKey`, and uses the same store semantics as an agent:
sequence numbers, leases, acks, and read receipts.

```typescript
import {
    initCoAgentApi,
    ensureCoAgentInbox,
    spawnCoAgentTask,
    receiveCoAgentMessages,
    ackCoAgentMessages,
    listCoAgentChildren,
    waitForCoAgent,
    closeCoAgentTask,
    resolveCoAgentStateRoot,
} from 'pi-co-agent';

initCoAgentApi();
const orchestratorKey = 'pi-workflows-run-<runId>';
await ensureCoAgentInbox(orchestratorKey); // before spawn: an immediate report cannot race it

const spawned = await spawnCoAgentTask({
    name: 'dev',
    prompt: 'Do the task',
    parentKey: orchestratorKey,
    // The child inherits the parent's actual inbox root automatically. Only
    // set env.PI_CO_AGENT_STATE_DIR explicitly to override it; if you need the
    // value for diagnostics, use `await resolveCoAgentStateRoot()` (config-aware).
    noDefaultExtensions: true,
    extensions: ['/path/to/workflow-bridge.js'],
});

// The child reports to orchestratorKey. Drain, commit, then ack.
const received = await receiveCoAgentMessages(orchestratorKey);
if (received.ok) {
    // ...process received.value (taskId = the child's inbox key)...
    await ackCoAgentMessages(
        orchestratorKey,
        received.value.map(message => message.id)
    );
}

const children = await listCoAgentChildren(orchestratorKey);
const snapshot = await waitForCoAgent(childAddress, { signal: abortController.signal });
await closeCoAgentTask({ backendId: childAddress }); // idempotent
```

Rules for non-terminal parents:

- **`parentKey`** is written to the child's spawn record. Child replies route there through
  `message_co_agent_parent`, so the _parent_ needs no terminal identity. The child still resolves its
  own terminal name for its reply mailbox, and needs a backend with a self terminal id.
- **`env`** is forwarded into the child as `env KEY=value …` (before the `pi` binary). Spawn
  automatically forwards the live store root as `PI_CO_AGENT_STATE_DIR` and the resolved backend
  kind as `PI_CO_AGENT_BACKEND` unless you set them, so both sides share the mailbox and backend.
  `piBinary` overrides the default `pi` executable.
- **`noDefaultExtensions`** suppresses the user's default extensions; explicit `extensions` still
  load, and the pi-co-agent extension is still added unless `bareHarness` is set.
- **`requireInbox: true`** on `messageCoAgentTask` (or use `sendCoAgentMessage`) refuses direct
  terminal injection. A missing, bare, or remote inbox becomes an error instead of a typed message.
- **`signal`** on `waitForCoAgent` cancels the wait promptly. The snapshot sets `kind: 'aborted'`
  for a caller abort, distinct from `kind: 'timeout'` and `kind: 'fault'`, and keeps backend failure
  text in `error`. Branch on `kind`: a permanent backend fault must not be retried like a timeout.
  The distinction is structural, supplied by the backend (`waitFor` returns a typed outcome), not
  parsed from error prose.
- **`listCoAgentChildren(parentKey)`** lists terminals whose spawn record names that key as parent;
  it needs no terminal identity (unlike the `children` list scope).
- **`closeCoAgentTask` is idempotent.** A missing or already-finished terminal is a successful
  close (`status: 'not_found'` / `'finished'`) and the inbox is purged. A failed kill on a
  still-live/restarting/unknown terminal, or an unverifiable transport fault, returns the error and
  leaves the inbox and spawn record intact. Pass the handle's `inboxKey` when the terminal may
  already be missing, so the purge has an authoritative key.
- **Ack only after committing.** `receiveCoAgentMessages` leases messages; unacked mail redelivers
  when the lease expires, which is the at-least-once contract. Use one key per run, not per attempt.
  `ackCoAgentMessages` returns a typed result, so a failed ack is retryable, not a crash.
- **Ack `control` receipts silently.** The drained batch can include read receipts (`type:
'control'`, `body: 'acked'`). Never validate them as reports; ack them in the same batch. Receipts
  are only posted to senders that still have an inbox, so a late ack cannot resurrect a closed child.

## Configuration

Config is file- and env-based rather than Pi settings, so the same values apply to processes running outside Pi. Precedence, lowest to highest: `~/.pi/co-agent.json` → `.pi/co-agent.json` → environment variables.

| Option             | Default                                           | Env var                       | What it does                                                                                                                                                                                                                    |
| ------------------ | ------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backend`          | `"herdr"`                                         | `PI_CO_AGENT_BACKEND`         | Backend kind; any registered backend name works                                                                                                                                                                                 |
| `defaultTimeoutMs` | `300000`                                          | `PI_CO_AGENT_TIMEOUT_MS`      | Default timeout for spawn, `wait_co_agent`, and backend commands                                                                                                                                                                |
| `defaultCwd`       | current working directory                         | `PI_CO_AGENT_CWD`             | Working directory for spawned children when the tool call omits `directory`                                                                                                                                                     |
| `defaultEnv`       | `{}`                                              | `PI_CO_AGENT_DEFAULT_ENV`     | Env merged into the backend executor for spawns (JSON object); the child inherits it by process inheritance                                                                                                                     |
| `backendOptions`   | `{}`                                              | `PI_CO_AGENT_BACKEND_OPTIONS` | Backend-specific options, e.g. `{"herdr": {"space": "sp123…"}}` (JSON object)                                                                                                                                                   |
| `stateDir`         | `$XDG_STATE_HOME/pi-co-agent`                     | `PI_CO_AGENT_STATE_DIR`       | Root of the inbox plane: message files, leases, acks, spawn records                                                                                                                                                             |
| `reportToolNames`  | `["message_co_agent_parent", "message_co_agent"]` | `PI_CO_AGENT_REPORT_TOOLS`    | Tools that count as reporting activity; the first entry is the tool the quiet-run nudge names (JSON array or comma-separated). **Replaces** the default list — keep the message tools if children can still report through them |

```json
{
    "backend": "herdr",
    "defaultTimeoutMs": 300000,
    "defaultCwd": "/home/me/projects/api",
    "defaultEnv": { "NODE_ENV": "test" },
    "backendOptions": { "herdr": { "noNotify": true } },
    "stateDir": "/home/me/.local/state/pi-co-agent",
    "reportToolNames": ["message_co_agent_parent", "message_co_agent"]
}
```

Env values for `defaultEnv` and `backendOptions` are parsed as JSON, so quote them.
`PI_CO_AGENT_REPORT_TOOLS` accepts either a JSON array or a comma-separated list:

```bash
PI_CO_AGENT_DEFAULT_ENV='{"NODE_ENV":"test"}' pi
PI_CO_AGENT_REPORT_TOOLS='workflow_status,message_co_agent_parent' pi
```

Only configured sending/reporting tools count. Reading mail (`drain_inbox`) and unlocking the
toolset (`co_agent_enable`) never reset the quiet-run streak. Order is preference: the nudge names
the first entry, so a host integration that reports through another tool puts that tool first
(`reportToolNames: ["workflow_status", "message_co_agent_parent"]`). A list with any non-string
entry is rejected as a whole rather than half-applied.

Spawn forwards the resolved config list to the child as `PI_CO_AGENT_REPORT_TOOLS` unless you set
it yourself (`env` wins, then a `reportToolNames` argument on `spawnCoAgentTask`). The extension
option `reportToolNames` is session-only and does not reach children, so a host that overrides it
programmatically must pass the same list when spawning.

Malformed config files and unparseable env values are ignored rather than fatal. Inbox retention windows (lease, quarantine, ack trimming) are `InboxStoreOptions` rather than config — see [docs/API.md](docs/API.md#inbox-plane).

## How it works

1. **Spawn** launches `pi` in a new terminal named `co-agent-<name>`, with this extension loaded and a short protocol preamble.
2. **Send** writes a message file into the child's inbox directory under `stateDir` — or types into the terminal when the target has no inbox.
3. **Wake** is push-based: each session watches its own inbox, so mail arriving mid-run is steered into the conversation and mail arriving idle starts a turn.
4. **Ack** moves delivered mail to `acked/`; unacknowledged mail redelivers after a lease timeout, so a crash costs at most a duplicate.

## Bring your own backend

The protocol is backend-neutral: identity is a terminal name and address, and spawn-time facts live in the spawn record next to the inbox — so a backend needs no label, attribute, or annotation store.

| Backend | Status    | Transport                           |
| ------- | --------- | ----------------------------------- |
| `herdr` | default   | `hc` / `herdr-app` terminals        |
| other   | interface | implement `CoAgentBackend` yourself |

A backend is one class implementing `CoAgentBackend` — spawn, send, read, interrupt, kill, wait, list, identity — registered once and selected by name. Add your own minimal extension which registers a custom backend:

```typescript
import { registerBackendClass, createDefaultBackendContext } from 'pi-co-agent';
import type { BackendContext, CoAgentBackend, CoAgentHandle, SpawnParams } from 'pi-co-agent';

class TmuxBackend implements CoAgentBackend {
    readonly kind = 'tmux';
    constructor(private readonly ctx: BackendContext) {}

    getSelfTerminalId() {
        return process.env.TMUX_PANE;
    }
    async spawn(params: SpawnParams, harnessCmd: string[]) {
        // run harnessCmd in a new tmux window; return its pane id
    }
    async sendPrompt(handle: CoAgentHandle, prompt: string) {
        // type into the pane
    }
    // ...read, getIdentity, getTerminal, waitFor, interrupt, kill, listTerminals
}

registerBackendClass('tmux', TmuxBackend);
```

```json
{ "backend": "tmux" }
```

## Requirements

- Pi **0.99+** (extension API: `agent_before_settle`, tool `defaultActive`, `setActiveTools`)
- Node **22+**
- **herdr** (`hc`) for the default backend; the backend interface is pluggable
- Linux/macOS filesystem with inotify/FSEvents for wake-on-write (watch failure degrades to delivery at the next turn)

## If something feels off

**The co-agent tools are missing.** Call `co_agent_enable`. The unlock is per session, so after resuming a session you enable again.

**A child finished but nothing came back.** Check `list_co_agents` for its state, then `wait_co_agent` — waiting mail is returned in the result. If the child already exited before it could report, mail sent to it waits in its inbox until that name is spawned again. `read_co_agent` is a last resort: it is a screen, not a result.

**Old mail showed up in a new session.** Inboxes belong to the terminal, not the session, so a previous task's leftovers are marked `queued=… before this session`. Starting a fresh session with `/new` or `/fork` moves them to `stale/` instead.

**A message arrived twice.** Unacknowledged mail redelivers after the lease timeout, so a crash or a killed process can duplicate. Duplicates share the same message `id`.

**Nothing wakes an idle agent.** The watch may have failed to arm (watch limits, unusual filesystems). Mail then arrives at the next turn, and the extension retries with backoff.

## Privacy and permissions

Like any Pi extension, this runs inside the Pi process with your OS permissions.

- **What it stores:** message bodies, sender/receiver terminal names or participant keys, spawn records (parent or parentKey, timestamp) under `stateDir`. Nothing is sent off-machine.
- **Retention:** undrained mail is quarantined after 30 days and deleted after a further 90; acknowledged mail is trimmed to 200 files per agent.
- **What it runs:** `hc`/`herdr-app` and `pi` subprocesses for the herdr backend.
- **Remote targets** (`machine/t7`) skip the inbox and are typed into directly, because the state root is machine-local. External orchestrators should use `requireInbox`/`sendCoAgentMessage` so this fallback can never happen silently.

## Documentation

| Doc                                  | Contents                                   |
| ------------------------------------ | ------------------------------------------ |
| [docs/API.md](docs/API.md)           | Programmatic API, inbox store, integration |
| [docs/BACKENDS.md](docs/BACKENDS.md) | Full backend interface contract            |

Development: `npm run check` runs format, lint, typecheck, build, and the unit + reliability suites. `npm run soak` drives real terminals and agents (delivery, duplicates, latency) — run it when asked, not on every change.

## License

MIT

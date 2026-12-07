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

## What the agent sees

A parent waiting on a child gets the report inside the wait result:

```
Co-agent stopped working. Snapshot: state=live agentStatus=idle turn=4

[co-agent-mail #3 report from=t8s task=co-agent-reviewer]
Fixed in src/queue.ts — the timer was never unref'd. Tests pass.
```

## Tools

| Tool                      | What it does                                                    |
| ------------------------- | --------------------------------------------------------------- |
| `co_agent_enable`         | Unlock the rest of these tools for this session                 |
| `spawn_co_agent`          | Launch a co-agent                                               |
| `message_co_agent`        | Send a message to a co-agent                                    |
| `message_co_agent_parent` | Child side: reply to the parent; `type: 'report'` ends the task |
| `wait_co_agent`           | Block until it stops working — includes any waiting mail        |
| `interrupt_co_agent`      | Stop it without killing; it stays alive for steering            |
| `close_co_agent`          | Kill it, optionally read its output                             |
| `read_co_agent`           | Debug a stuck terminal                                          |
| `list_co_agents`          | Children / co-agents / all terminals                            |
| `drain_inbox`             | Manually consume mail (normally injected for you)               |
| `register_co_agent`       | Opt this session in as a message recipient                      |

Tool parameters and the programmatic API: [docs/API.md](docs/API.md).

## Configuration

Config is file- and env-based rather than Pi settings, so the same values apply to processes running outside Pi. Precedence, lowest to highest: `~/.pi/co-agent.json` → `.pi/co-agent.json` → environment variables.

| Option             | Default                       | Env var                       | What it does                                                                  |
| ------------------ | ----------------------------- | ----------------------------- | ----------------------------------------------------------------------------- |
| `backend`          | `"herdr"`                     | `PI_CO_AGENT_BACKEND`         | Backend kind; any registered backend name works                               |
| `defaultTimeoutMs` | `300000`                      | `PI_CO_AGENT_TIMEOUT_MS`      | Default timeout for spawn, `wait_co_agent`, and backend commands              |
| `defaultCwd`       | current working directory     | `PI_CO_AGENT_CWD`             | Working directory for spawned children when the tool call omits `directory`   |
| `defaultEnv`       | `{}`                          | `PI_CO_AGENT_DEFAULT_ENV`     | Environment variables added to every spawned child (JSON object)              |
| `backendOptions`   | `{}`                          | `PI_CO_AGENT_BACKEND_OPTIONS` | Backend-specific options, e.g. `{"herdr": {"space": "sp123…"}}` (JSON object) |
| `stateDir`         | `$XDG_STATE_HOME/pi-co-agent` | `PI_CO_AGENT_STATE_DIR`       | Root of the inbox plane: message files, leases, acks, spawn records           |

```json
{
    "backend": "herdr",
    "defaultTimeoutMs": 300000,
    "defaultCwd": "/home/me/projects/api",
    "defaultEnv": { "NODE_ENV": "test" },
    "backendOptions": { "herdr": { "noNotify": true } },
    "stateDir": "/home/me/.local/state/pi-co-agent"
}
```

Env values for `defaultEnv` and `backendOptions` are parsed as JSON, so quote them:

```bash
PI_CO_AGENT_DEFAULT_ENV='{"NODE_ENV":"test"}' pi
```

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

- **What it stores:** message bodies, sender/receiver terminal names, spawn records (parent, timestamp) under `stateDir`. Nothing is sent off-machine.
- **Retention:** undrained mail is quarantined after 30 days and deleted after a further 90; acknowledged mail is trimmed to 200 files per agent.
- **What it runs:** `hc`/`herdr-app` and `pi` subprocesses for the herdr backend.
- **Remote targets** (`machine/t7`) skip the inbox and are typed into directly, because the state root is machine-local.

## Documentation

| Doc                                  | Contents                                   |
| ------------------------------------ | ------------------------------------------ |
| [docs/API.md](docs/API.md)           | Programmatic API, inbox store, integration |
| [docs/BACKENDS.md](docs/BACKENDS.md) | Full backend interface contract            |

Development: `npm run check` runs format, lint, typecheck, build, and the unit + reliability suites. `npm run soak` drives real terminals and agents (delivery, duplicates, latency) — run it when asked, not on every change.

## License

MIT

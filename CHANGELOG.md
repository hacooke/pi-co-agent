# Changelog

## [Unreleased]

### Breaking (public root export)

- The package root no longer exports `registerCoAgentTools` / `activateTools`. They moved to the
  `pi-co-agent/tools` subpath, which stays exported. Reason: `./tools` imports `typebox`, which Pi
  supplies only to the in-process extension. pi-workflows imports the package root from
  resolver/runner child processes, where that import failed before any workflow started. Root
  imports (API, inbox, backends, config) are now typebox-free; the bundled extension imports the
  tools helper directly.

## [0.2.0]

External orchestrator and participant API. Generic transport only: no workflow states, report
schemas, run ids, or SQLite concepts.

## [0.2.1]

### Fixed

- **HCO-81**: Herdr backend space resolution now matches exact directory only. Previously
  `deriveSpaceFromDirectory` would match a parent directory's space when no exact match existed
  for the target directory (e.g., spawning in `/project/subdir` would reuse a space created for
  `/project`). Now it returns `undefined` for non-exact matches, causing a new space to be created
  (`sp` + 32 hex). The `--label herdr.space=<id>` passed to `hc run` always reflects the exact-match
  space or a newly generated one — never a parent directory's space.

### Breaking (custom backend implementors)

- `CoAgentBackend.waitFor` now returns `CoAgentWaitResult` (`{ outcome: 'completed' | 'timeout' |
'fault' | 'aborted', error? }`) instead of `CoAgentResult<void>`. The API classifies outcomes
  structurally and never parses error prose; a legacy `{ ok: false }` result is treated as `fault`,
  so a legacy timeout is no longer retried as a timeout.
- `WaitSnapshot` gained a required `kind` field (readers are unaffected; constructors/mocks must
  supply it).

- **Non-terminal participants:** `ensureCoAgentInbox`, `sendCoAgentMessage`,
  `receiveCoAgentMessages`, and `ackCoAgentMessages` give a workflow runner or service a durable
  mailbox with the same sequence numbers, leases, acks, receipts, and retention as an agent.
  `ackCoAgentMessages` returns `CoAgentResult<void>` instead of throwing. Drained `control` messages
  (read receipts) must be acked silently, never treated as reports; receipts are suppressed when the
  sender has no inbox, so an ack cannot resurrect a purged mailbox.
- **Logical parents:** `SpawnCoAgentParams.parentKey` writes the parent's inbox key into the child's
  spawn record; `messageCoAgentParent` routes replies there, so the _parent_ needs no terminal
  identity (the child still resolves its own terminal name). An invalid `parentKey` fails before
  launch, and a failed reply-path write on this path returns an error after best-effort killing the
  launched terminal, instead of leaving a live child that can never report. The child protocol
  preamble is included for logical parents too.
- **Spawn handoff:** `piBinary`, `env`, and `noDefaultExtensions` are real spawn parameters.
  Forwarded env (state root, backend kind) is prepended to the harness argv as `env KEY=value …`
  (`buildHarnessCommand` may therefore start with `env`, not the executable), and explicit
  extensions still load alongside the pi-co-agent extension. Spawn forwards the live store root as
  `PI_CO_AGENT_STATE_DIR` and the resolved backend kind as `PI_CO_AGENT_BACKEND` when the caller did
  not set them; `resolveCoAgentStateRoot()` returns the config-aware root for manual hand-offs.
- **Delivery guarantees:** `messageCoAgentTask({ requireInbox: true })` errors instead of falling
  back to direct terminal injection. `messageCoAgentTask` still auto-selects the durable inbox when
  it is usable.
- **Wait cancellation:** `waitForCoAgent` accepts an `AbortSignal`, forwards it to the backend, and
  resolves promptly on abort (an already-aborted signal does not leak the backend promise's
  rejection). The backend `waitFor` contract now returns a typed outcome
  (`completed`/`timeout`/`fault`/`aborted`); herdr derives `timeout` from elapsed budget versus the
  requested timeout, and transport failures are `fault`. A wait that the supervisor has to kill is
  `fault`, not a retryable timeout: herdr gives `hc wait` a grace window past its own budget, so
  being killed means it hung. `WaitSnapshot` gains `kind`
  (`success`/`timeout`/`fault`/`aborted`/`interrupted`) plus `aborted`/`error`, so a runner can tell
  a retryable timeout from a permanent backend fault without parsing prose. The redundant `errored`
  mirror was dropped.
- **Child listing:** `listCoAgentChildren(parentKey)` lists spawn-record children of a logical
  participant without requiring a terminal identity on the parent side.
- **Idempotent close:** `closeCoAgentTask` decides the kill outcome before purging. A missing or
  already-finished terminal is a successful close and the inbox is purged; a failed kill on a
  still-live terminal returns the error with the inbox and spawn record intact. `CloseCoAgentParams`
  gains `inboxKey` so the purge still works when the terminal vanished before the close. Purging
  requires a positive closed signal (kill ok, `finished`, or an identity that proves
  finished/killed/absent); live/restarting/unknown states and transport faults keep the state.
- **Child activation:** the extension retries the spawn record only at session_start (bounded) and
  allows one cheap settle re-check while the result is unknown. The tri-state cache stops checking
  once a record resolves (including a parentless record), so `tool_result`/`agent_settled` no longer
  pay a retry tax.
- **Herdr status normalization:** `hc get`/`hc ls` return `status: { app, state }`; the
  backend now reads `status.state`, so `agentStatus` is `working`/`idle`/`done` instead of an object.
  `list_co_agents` prints state, agentStatus, turn, and reason; `wait_co_agent` never prints
  `[object Object]`.
- **Typed inbox contract:** `ackCoAgentMail`, `quarantineCoAgentInbox`, `purgeCoAgentInbox`, and
  `drainCoAgentInbox` return `CoAgentResult` instead of throwing or returning bare values, so an
  orchestrator branches on `ok`. `drainCoAgentInbox` now composes receive+ack, and inbox sending has
  a single implementation shared by `messageCoAgentTask` and `sendCoAgentMessage`.
- **Deliberate plan deviation:** `ackCoAgentMessages` returns `CoAgentResult<void>` instead of the
  plan's `Promise<void>`, so a runner can retry/log an ack failure instead of crashing. The plan
  text lives in another repository and is not edited here.
- Docs: external-orchestrator guide in the README, participant API in `docs/API.md`, backend
  clarification in `docs/BACKENDS.md`, and historical messaging claims marked in `COMPARISON.md`.

## [0.1.0]

First public release.

- Spawn co-agents in their own terminals (herdr backend) without blocking the parent session.
- Durable on-disk inbox for parent/child messages: sequence numbers, leases, acks, read receipts, crash recovery.
- Push wake-up: agents watch their own inbox, so mail arrives mid-run (steered) or idle (starts a turn) with no typed pings or polling.
- `wait_co_agent` returns a state snapshot and any waiting mail, so a finished child and its report arrive together.
- User steering pauses an in-flight wait.
- Lazy tool surface: `co_agent_enable` unlocks the rest; spawned children get their reply tools automatically.
- Pluggable backend interface (`CoAgentBackend`) with no metadata/label dependency.

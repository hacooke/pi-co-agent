/**
 * High-level API for other extensions and external processes to use co-agent functionality.
 * Handles config reading, backend creation, and dispatch to the backend interface.
 *
 * Config comes from config files / env vars (see config.ts), not Pi settings,
 * so the API also works from processes external to Pi.
 *
 * All task functions accept an optional `{ backend }` to use a specific backend
 * instance; if omitted, the module default (created by initCoAgentApi) is used.
 */

import { createBackend, createDefaultBackendContext } from './backends/index.js';
import {
    resolveCoAgentConfig,
    normalizeReportToolNames,
    DEFAULT_REPORT_TOOL_NAMES,
    CHILD_REQUIRED_TOOLS,
    type ResolvedCoAgentConfig,
} from './config.js';
import type { CoAgentConfig } from './config.js';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { err, ok } from './result.js';
import {
    CO_AGENT_NAME_PREFIX,
    type CoAgentHandle,
    type CoAgentResult,
    type CoAgentBackend,
    type SpawnParams,
    type TerminalInfo,
    type CoAgentWaitResult,
    type CoAgentWaitOutcome,
} from './types.js';
import type { AgentMeta, InboxMessageType } from './inbox/index.js';
import {
    createInboxStore,
    formatInboxMessages,
    InboxStore,
    sanitizeInboxKey,
    type InboxMessage,
    type OutgoingInboxMessage,
} from './inbox/index.js';

/** Thinking level values matching pi CLI */
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/**
 * Parameters for spawning a co-agent.
 * Clean mapping to pi CLI flags - piArgs only for discretionary extra args.
 */
export interface SpawnCoAgentParams {
    /** Name to assign to the agent (used for terminal naming) */
    name: string;
    /** Skills to load - paths or skill names (for --skill flag, can specify multiple) */
    skills?: string[];
    /** Task prompt to send as Pi's initial message (passed after --) */
    prompt: string;
    /** Working directory for the agent */
    directory?: string;
    /**
     * Tool allowlist for the Pi worker (for --tools flag). Your report tools and
     * `drain_inbox` are always merged in; everything else here is a real restriction.
     */
    allowedTools?: string[];
    /** Pi extensions to load (for -e/--extension flags) */
    extensions?: string[];
    /** Pi CLI model selection (for --model flag) */
    model?: string;
    /** Thinking level (for --thinking flag) */
    thinking?: ThinkingLevel;
    /** Additional pi CLI arguments (for discretionary extra args) */
    piArgs?: string[];
    /** Backend-specific options (e.g., herdr terminal config). Merged over the
     * configured `backendOptions` for the same backend kind. */
    backendOptions?: Record<string, unknown>;
    /** Skip auto-loading the pi-co-agent extension into the child (for bespoke comms) */
    bareHarness?: boolean;
    /** Durable inbox key of the parent, for spawners that are not themselves
     * backend terminals (workflow runners, services). When set, this process's
     * terminal identity is not consulted: the child reports to `parentKey`. */
    parentKey?: string | undefined;
    /** Resolved pi executable; defaults to `pi`. */
    piBinary?: string | undefined;
    /** Environment forwarded into the child (state root, backend kind, ...),
     * prepended to the harness command as `env KEY=value ...`. */
    env?: Record<string, string> | undefined;
    /** Host-specific reporting tools for the child, forwarded as
     * `PI_CO_AGENT_REPORT_TOOLS`. Use this instead of writing that key into
     * `env` when the parent session's own list came from
     * `CoAgentExtensionOptions.reportToolNames` (session-only). Precedence in
     * the child env: `env.PI_CO_AGENT_REPORT_TOOLS` → this → resolved config. */
    reportToolNames?: string[] | undefined;
    /** Do not load the user's default extensions. Explicit `extensions` still
     * load, and the pi-co-agent extension is still added unless `bareHarness`. */
    noDefaultExtensions?: boolean | undefined;
}

/**
 * Parameters for messaging a co-agent.
 */
export interface MessageCoAgentParams {
    /** The backend ID (terminal address) of the co-agent */
    backendId: string;
    /** The prompt/message to send */
    prompt: string;
    /** Message kind (default 'steer'; use 'report' for a final task report) */
    type?: InboxMessageType;
    /** Task correlation id (e.g. the child's terminal name) attached as data */
    taskId?: string;
    /** Require durable inbox delivery: error instead of falling back to direct
     * terminal injection when the target has no usable inbox. External
     * orchestrators use this so a message is never silently typed into a pane. */
    requireInbox?: boolean | undefined;
}

/**
 * Parameters for closing a co-agent (kill and optionally read output).
 */
export interface CloseCoAgentParams {
    /** The backend ID (terminal address) of the co-agent */
    backendId: string;
    /** Whether to read terminal content after closing */
    readContent?: boolean;
    /** Authoritative inbox key of the co-agent (from its spawn handle), used
     * for the close purge. Pass this when the terminal may already be missing:
     * a pre-kill `getTerminal` cannot derive the key from a vanished terminal. */
    inboxKey?: string | undefined;
}

/**
 * Result of closing a co-agent.
 */
export interface CloseCoAgentResult {
    /** The final identity/status of the co-agent */
    identity: CoAgentHandle;
    /** Terminal content if readContent was true */
    content: string | undefined;
}

/** Optional overrides for API task functions */
export interface ApiOpts {
    /** Use a specific backend instance instead of the module default */
    backend?: CoAgentBackend;
    /** Working directory default for spawn (overrides resolved config) */
    defaultCwd?: string;
    /** Use a specific inbox store instead of the module default (DI/tests) */
    inboxStore?: InboxStore;
    /** When this session started (epoch ms), used to mark mail queued before it */
    sessionStartedAt?: number;
}

/** When the current session started, for marking mail queued before it */
let sessionStartedAtMs: number | undefined;

/** Record when this session started (called by the extension on session_start) */
export function setSessionStartedAt(ms: number): void {
    sessionStartedAtMs = ms;
}

/** When this session started, if known */
export function getSessionStartedAt(): number | undefined {
    return sessionStartedAtMs;
}

/** Scope for listCoAgentTerminals */
export type ListScope = 'all' | 'co-agents' | 'children';

/** Result of messageCoAgentTask: which plane carried the message */
export type MessageDelivery = 'inbox' | 'direct';

/** Internal backend instance for the extension */
let coAgentBackend: ReturnType<typeof createBackend> | null = null;
let resolvedConfig: ResolvedCoAgentConfig | null = null;
let inboxStorePromise: Promise<InboxStore> | null = null;

/**
 * Initialize the co-agent API.
 * Reads config from files/env unless an explicit config is passed.
 * Call this once in your extension's session_start handler (or at process start).
 */
export function initCoAgentApi(config?: CoAgentConfig): void {
    resolvedConfig = resolveCoAgentConfig(config);
    // State-root caches are process-scoped: the store promise and the resolved
    // self key both bake in the old root, so a re-init (tests, window reload
    // after a config edit) must drop them. Without this, a new stateDir is
    // silently ignored.
    inboxStorePromise = null;
    selfInboxKeyCache = undefined;
    const context = createDefaultBackendContext({
        defaultTimeoutMs: resolvedConfig.defaultTimeoutMs,
        defaultEnv: resolvedConfig.defaultEnv,
        defaultCwd: resolvedConfig.defaultCwd,
    });
    coAgentBackend = createBackend(resolvedConfig.backend, context);
}

/**
 * Get the module default backend instance.
 * Throws if initCoAgentApi hasn't been called.
 */
export function getCoAgentBackend(): ReturnType<typeof createBackend> {
    if (!coAgentBackend) {
        throw new Error('coAgentApi not initialized. Call initCoAgentApi() first.');
    }
    return coAgentBackend;
}

/**
 * Get the resolved config. Requires initCoAgentApi to have been called.
 */
export function getResolvedCoAgentConfig(): ResolvedCoAgentConfig {
    if (!resolvedConfig) {
        throw new Error('coAgentApi not initialized. Call initCoAgentApi() first.');
    }
    return resolvedConfig;
}

/**
 * One-line envelope prepended to legacy direct-send inter-agent messages,
 * identifying sender and time. Inbox-delivered messages carry the same
 * information as structured fields instead.
 */
function messageEnvelope(fromAddr: string): string {
    return `[co-agent-msg at=${new Date().toISOString()} from=${fromAddr}]\n`;
}

/**
 * Resolve the inbox state root the *resolved config* selects (config
 * `stateDir` > `PI_CO_AGENT_STATE_DIR` > XDG default). This is the root a
 * parent must forward to a child; plain `resolveStateRoot()` would ignore a
 * configured `stateDir` and silently split parent and child mailboxes.
 * Requires `initCoAgentApi()`.
 */
export async function resolveCoAgentStateRoot(opts?: ApiOpts): Promise<string> {
    // Same resolution the store uses, so a forwarded root can never disagree
    // with where this process actually writes (and tests can inject a store).
    return (await getInboxStore(opts)).rootDir;
}

/**
 * Get the inbox store (module default, created lazily from resolved config).
 * Throws if initCoAgentApi hasn't been called.
 */
export async function getInboxStore(opts?: ApiOpts): Promise<InboxStore> {
    if (opts?.inboxStore) return opts.inboxStore;
    if (!resolvedConfig) {
        throw new Error('coAgentApi not initialized. Call initCoAgentApi() first.');
    }
    if (!inboxStorePromise) {
        const configuredStateDir = resolvedConfig.stateDir;
        inboxStorePromise = createInboxStore(configuredStateDir);
    }
    return inboxStorePromise;
}

/**
 * Inbox key for a terminal, derived deterministically from getTerminal output
 * (no backend-specific metadata needed):
 * 1. co-agent-prefixed terminal name (spawned agents)
 * 2. otherwise `inbox-<address>` (unnamed/named user terminals)
 *
 * Naming assumption: backends may uniquify colliding spawn names with numeric
 * suffixes (`co-agent-dev-2`), so a relaunched logical agent may land on a
 * different key while old mail lingers under the previous one. Normal flow
 * covers this: close_co_agent purges the closed key, and mail sent to a
 * not-yet-restarted name is rare. Remote terminals (backend-specific remote
 * addressing, e.g. `machine/t7`) must never use the inbox plane — the state
 * root is machine-local (see paths.ts); messageCoAgentTask routes them to
 * direct injection.
 */
export function inboxKeyOf(terminalAddress: string, terminalName?: string): string {
    if (terminalName?.startsWith(CO_AGENT_NAME_PREFIX)) {
        return sanitizeInboxKey(terminalName);
    }
    return sanitizeInboxKey(`inbox-${terminalAddress}`);
}

/**
 * Whether a backend address refers to a terminal on another machine.
 * The inbox state root is machine-local, so a remote target can never drain
 * our store — such targets always take the direct-injection plane.
 * Address-format assumption: remote terminals are `machine/terminal`
 * (herdr); update here if a backend addresses remote terminals differently.
 */
export function isRemoteTarget(backendId: string): boolean {
    return backendId.includes('/');
}

/** Resolved-and-cached inbox key of this process's terminal (max one backend call) */
let selfInboxKeyCache: { address: string; key: string } | undefined;

/**
 * Inbox key of this process's terminal, resolved lazily (one backend
 * getTerminal call per process/address) and cached. Undefined when not
 * running inside a backend terminal.
 */
export async function resolveSelfInboxKey(opts?: ApiOpts): Promise<string | undefined> {
    const selfAddr = getSelfBackendId(opts);
    if (!selfAddr) return undefined;
    if (selfInboxKeyCache?.address === selfAddr) return selfInboxKeyCache.key;
    const info = await resolveBackend(opts).getTerminal({ backendId: selfAddr, status: 'running' });
    if (!info.ok) return undefined;
    const key = inboxKeyOf(info.value.address, info.value.name);
    selfInboxKeyCache = { address: selfAddr, key };
    return key;
}

/**
 * Collect this session's pending mail for injection. Returns the formatted
 * block plus the message ids — the caller MUST call `ack` (via the store) once
 * the injection is committed; unacked leases expire (leaseTtlMs) and
 * redeliver. Returns undefined when there is nothing to inject: not in a
 * backend terminal, no registered inbox, or inbox empty. This is the single
 * decision point shared by the wake-up and turn-end injection hooks (tested
 * at the API level; the extension hooks stay thin wiring).
 */
export async function collectMailForInjection(
    opts?: ApiOpts
): Promise<{ mail: string; messageIds: string[] } | undefined> {
    const key = await resolveSelfInboxKey(opts);
    if (!key) return undefined;
    let store: InboxStore;
    try {
        store = await getInboxStore(opts);
    } catch {
        return undefined;
    }
    if (!(await store.hasInbox(key))) return undefined;
    const messages = await store.drain(key);
    if (messages.length === 0) return undefined;
    const injectable = messages.filter(m => m.type !== 'control');
    // `control` messages (read receipts) are consumed immediately — injecting
    // them would spend a continuation turn on noise, and their content is
    // already reflected in the sender's state. Acking them cannot generate
    // receipts (control messages are never receipted). Note: because this hook
    // acks control on every run, receipts are effectively store-level data
    // (external orchestrators reading the state dir, e.g. pi-workflows); the
    // in-session drain_inbox tool sees them only best-effort, within the same
    // run before settle.
    const controlIds = messages.filter(m => m.type === 'control').map(m => m.id);
    if (controlIds.length > 0) await store.ack(key, controlIds);
    if (injectable.length === 0) return undefined;
    return {
        mail: formatInboxMessages(
            injectable,
            opts?.sessionStartedAt !== undefined ? { sessionStartedAt: opts.sessionStartedAt } : {}
        ),
        messageIds: injectable.map(m => m.id),
    };
}

/** Acknowledge collected messages after their injection is committed */
export async function ackCoAgentMail(
    messageIds: string[],
    opts?: ApiOpts
): Promise<CoAgentResult<void>> {
    if (messageIds.length === 0) return ok(undefined);
    const key = await resolveSelfInboxKey(opts).catch(() => undefined);
    // No inbox: nothing was delivered through this process, nothing to ack.
    if (!key) return ok(undefined);
    return ackCoAgentMessages(key, messageIds, opts);
}

/**
 * Register this terminal to receive inbox mail: creates the inbox directories
 * and returns the key. Spawned co-agents get their inbox from the spawning
 * parent (see spawnCoAgentTask); standalone agents opt in with this.
 * Requires a terminal identity from the backend.
 */
export async function registerCoAgentSelf(opts?: ApiOpts): Promise<CoAgentResult<{ key: string }>> {
    const key = await resolveSelfInboxKey(opts);
    if (!key) {
        return err(
            'register_co_agent requires this process to run inside a backend terminal (no terminal identity available)'
        );
    }
    const store = await getInboxStore(opts);
    await store.ensureInbox(key);
    return ok({ key });
}

/**
 * This terminal's spawn record, when it was spawned as a co-agent by a
 * parent (record written by spawnCoAgentTask next to the child's inbox).
 * Replaces the backend PARENT label as the child->parent routing source.
 * `key` is the terminal's inbox key — for named co-agents, the terminal name.
 */
export async function getSelfSpawnRecord(
    opts?: ApiOpts
): Promise<{ key: string; meta: AgentMeta } | undefined> {
    const key = await resolveSelfInboxKey(opts);
    if (!key) return undefined;
    const store = await getInboxStore(opts);
    const meta = await store.getMeta(key);
    return meta ? { key, meta } : undefined;
}

/**
 * Drain this terminal's inbox (consume all pending messages, in seq order)
 * and acknowledge them immediately — the tool result IS the delivery, so no
 * lease wait is needed. Errors when this process is not in a backend terminal
 * or has no registered inbox (register_co_agent / spawning a co-agent creates
 * one).
 */
export async function drainCoAgentInbox(opts?: ApiOpts): Promise<CoAgentResult<InboxMessage[]>> {
    const key = await resolveSelfInboxKey(opts).catch(() => undefined);
    if (!key) {
        return err(
            'Not running inside a backend terminal (no terminal identity available); no inbox to drain.'
        );
    }
    try {
        const store = await getInboxStore(opts);
        if (!(await store.hasInbox(key))) {
            return err(
                'No inbox registered for this terminal. Run register_co_agent (or spawn a co-agent) to receive mail.'
            );
        }
        const received = await receiveCoAgentMessages(key, opts);
        if (!received.ok) return received;
        // The tool result IS the delivery, so ack immediately (no lease wait).
        const acked = await ackCoAgentMessages(
            key,
            received.value.map(m => m.id),
            opts
        );
        if (!acked.ok) return acked;
        return ok(received.value);
    } catch (error) {
        return err(`drain failed: ${errorText(error)}`);
    }
}

/**
 * Move this terminal's undrained mail aside as stale. Called when the user
 * explicitly starts a fresh session: the mailbox belongs to the terminal, so
 * a previous task's leftovers must not be injected into unrelated work.
 * Returns the number of messages quarantined.
 */
export async function quarantineCoAgentInbox(opts?: ApiOpts): Promise<CoAgentResult<number>> {
    const key = await resolveSelfInboxKey(opts).catch(() => undefined);
    if (!key) return ok(0);
    try {
        const store = await getInboxStore(opts);
        if (!(await store.hasInbox(key))) return ok(0);
        return ok(await store.quarantineInbox(key));
    } catch (error) {
        return err(`quarantine failed: ${errorText(error)}`);
    }
}

/** Remove an agent's entire inbox state (used when closing a co-agent) */
export async function purgeCoAgentInbox(key: string, opts?: ApiOpts): Promise<CoAgentResult<void>> {
    try {
        const store = await getInboxStore(opts);
        await store.purge(key);
        return ok(undefined);
    } catch (error) {
        return err(`purge failed: ${errorText(error)}`);
    }
}

/**
 * Delivery-assurance nudge: injected after a quiet run (no co-agent tool use)
 * of a spawned co-agent. Plain terminal text never reaches the parent, so a
 * run that ends without communication is the prime missed-report window.
 * Bounded to MAX_QUIET_RUN_NUDGES consecutive quiet runs, reset by any
 * co-agent tool call.
 */
export const MAX_QUIET_RUN_NUDGES = 2;

/** Default report tool named by the nudge when none is configured: the first
 * configured default, so the two can never drift apart. */
export const DEFAULT_NUDGE_REPORT_TOOL: string = DEFAULT_REPORT_TOOL_NAMES[0];

/**
 * Choose the report tool the nudge text should name: the first configured tool.
 * Selection is purely order-based — the caller's list order is its preference,
 * so no downstream tool name is baked into this generic library. Undefined for
 * an empty list (the nudge falls back to the default wording).
 */
export function selectNudgeReportTool(reportToolNames?: readonly string[]): string | undefined {
    return reportToolNames?.[0];
}

/**
 * Build the quiet-run nudge text for a report tool. The default argument
 * reproduces the historical message_co_agent_parent wording exactly.
 */
export function buildCoAgentNudge(reportToolName: string = DEFAULT_NUDGE_REPORT_TOOL): string {
    return (
        `Reminder: text you print does NOT reach your parent - only ${reportToolName} does. ` +
        `If the task is fully complete, send your final report via ${reportToolName} with type 'report'. ` +
        `If you need information or approval, ask via ${reportToolName} with type 'steer' and wait for the reply. ` +
        `If you are deliberately idle (e.g. waiting on something outside this task), say so via ${reportToolName} with type 'steer' so your parent knows.`
    );
}

export const CO_AGENT_NUDGE = buildCoAgentNudge();

/** Inputs for the quiet-run nudge decision */
export interface NudgeState {
    /** Mail was injected at this settle (child has something to process; no nudge) */
    mailInjected: boolean;
    /** A co-agent tool was called since the last settle */
    coAgentToolUsedSinceLastSettle: boolean;
    /** Consecutive quiet-run nudges already sent (reset by co-agent tool use) */
    quietRunNudgesSent: number;
    /** This terminal is a spawned co-agent with a known parent */
    isSpawnedCoAgent: boolean;
}

/** Pure decision: should this settle emit a nudge? */
export function shouldNudgeQuietRun(state: NudgeState): boolean {
    return (
        state.isSpawnedCoAgent &&
        !state.mailInjected &&
        !state.coAgentToolUsedSinceLastSettle &&
        state.quietRunNudgesSent < MAX_QUIET_RUN_NUDGES
    );
}

/** Resolve which backend to use for a task call */
function resolveBackend(opts?: ApiOpts): CoAgentBackend {
    return opts?.backend ?? getCoAgentBackend();
}

/**
 * Backend ID of the terminal this process runs in, or undefined for external
 * processes. Delegated to the backend so no backend-specific environment
 * coupling leaks into the API layer.
 */
export function getSelfBackendId(opts?: ApiOpts): string | undefined {
    return resolveBackend(opts).getSelfTerminalId();
}

/** Path of the bundled pi extension, for auto-loading into spawned co-agents */
function coAgentExtensionPath(): string | undefined {
    const base = fileURLToPath(new URL('./extension/index.js', import.meta.url));
    if (fs.existsSync(base)) return base;
    const ts = base.replace(/\.js$/, '.ts');
    if (fs.existsSync(ts)) return ts;
    return undefined;
}

/**
 * Build the pi harness command from spawn parameters.
 * Returns the full command array: `env K=V ... <piBinary> [flags] -- prompt`.
 *
 * `reportToolNames` is the already-resolved reporting vocabulary; when omitted only
 * `drain_inbox` is merged into `--tools`, so external callers must resolve it.
 */
export function buildHarnessCommand(
    params: SpawnCoAgentParams,
    reportToolNames?: readonly string[]
): string[] {
    const args: string[] = [];

    // Child environment (inbox state root, backend kind, ...) is forwarded
    // explicitly: the child must agree with the parent on where mail lives and
    // which backend owns terminal identity. `env` keeps it shell-free.
    const envEntries = Object.entries(params.env ?? {});
    if (envEntries.length > 0) {
        args.push('env');
        for (const [key, value] of envEntries) args.push(`${key}=${value}`);
    }

    args.push(params.piBinary ?? 'pi');

    // User default extensions off; explicit extensions (and the pi-co-agent
    // extension below) still load.
    if (params.noDefaultExtensions) {
        args.push('--no-extensions');
    }

    // Skills (multiple --skill flags)
    for (const skill of params.skills ?? []) {
        args.push('--skill', skill);
    }

    // Tools
    // Report tools and the inbox transport must survive --tools filtering.
    if (params.allowedTools?.length) {
        const trimAndFilter = (arr: readonly string[]): string[] =>
            arr.map(t => t.trim()).filter(t => t.length > 0);
        let effectiveTools = trimAndFilter(params.allowedTools);
        const requiredTools: string[] = [];
        if (reportToolNames?.length) requiredTools.push(...trimAndFilter(reportToolNames));
        requiredTools.push(...trimAndFilter(CHILD_REQUIRED_TOOLS));
        const requiredSet = new Set(requiredTools);
        const allowedSet = new Set(effectiveTools);
        for (const tool of requiredSet) allowedSet.add(tool);
        effectiveTools = [...allowedSet];
        args.push('--tools', effectiveTools.join(','));
    }

    // Extensions
    for (const ext of params.extensions ?? []) {
        args.push('-e', ext);
    }

    // Auto-load our own extension so spawned agents have co-agent tools
    if (!params.bareHarness) {
        const selfExt = coAgentExtensionPath();
        if (selfExt) args.push('-e', selfExt);
    }

    // Model
    if (params.model) {
        args.push('--model', params.model);
    }

    // Thinking level
    if (params.thinking) {
        args.push('--thinking', params.thinking);
    }

    // Additional discretionary args
    for (const arg of params.piArgs ?? []) {
        args.push(arg);
    }

    // Prompt (after --)
    args.push('--', params.prompt);

    return args;
}

/**
 * Protocol preamble prepended to the initial prompt of spawned co-agents so
 * they know the messaging conventions. Skipped for bare harnesses (the tools
 * it references are not loaded there) and for spawns without a known parent
 * (nothing can report back).
 *
 * Task correlation: one task per spawn, so the child's terminal name is the
 * task id — its messages carry it as `taskId` (attached by
 * message_co_agent_parent from the self terminal name), no label needed. If a
 * child ever handles multiple sequential tasks, the orchestration layer (e.g.
 * pi-workflows) mints and tracks its own ids instead.
 */
function coAgentPromptPrefix(): string {
    return (
        'You are a co-agent. Messages from your parent arrive in your durable inbox ' +
        'and are injected automatically between your turns; an inbound [co-agent-mail] ping means ' +
        'mail is waiting. If you need information or approval, ask your parent via ' +
        "message_co_agent_parent (type 'steer') and wait for the reply. Send interim progress " +
        "updates via message_co_agent_parent with type 'steer'. When the task is fully complete, " +
        "send your final report via message_co_agent_parent with type 'report' - that is how your parent knows the task is done.\n"
    );
}

/** Plain-object check for backend option merging */
function isOptionRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Merge configured backend options with per-spawn ones, per backend kind.
 * Config options are the defaults (`{ herdr: { space: 'sp…' } }`); a spawn may
 * override individual keys without dropping the rest.
 */
function mergeBackendOptions(
    configured: Record<string, unknown> | undefined,
    perSpawn: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
    if (!configured && !perSpawn) return undefined;
    const merged: Record<string, unknown> = { ...configured };
    for (const [kind, value] of Object.entries(perSpawn ?? {})) {
        const base = merged[kind];
        merged[kind] =
            isOptionRecord(base) && isOptionRecord(value) ? { ...base, ...value } : value;
    }
    return merged;
}

/**
 * Forward the actual inbox root, backend kind, and report-tool list to the
 * child unless the caller already chose them. The critical hand-off: the child
 * must resolve the same store root, backend, and reporting vocabulary as the
 * parent, or reports land in a mailbox nobody drains (and cross-cwd configs
 * can disagree). Uses the live store's root (config `stateDir`/env/XDG already
 * applied) rather than asking the caller to recompute it.
 *
 * Report tools come from `params.reportToolNames` when the caller passes them
 * (hosts whose parent-side vocabulary is not in config, e.g. an extension
 * option), otherwise from the resolved config/env, so parent and child agree.
 */
async function resolveSpawnEnv(
    params: SpawnCoAgentParams,
    backendKind: string,
    opts?: ApiOpts
): Promise<Record<string, string> | undefined> {
    const env: Record<string, string> = { ...params.env };
    if (!env.PI_CO_AGENT_STATE_DIR) {
        try {
            env.PI_CO_AGENT_STATE_DIR = (await getInboxStore(opts)).rootDir;
        } catch {
            // No usable store: leave the child env untouched (spawn wiring will
            // surface the failure separately when a parentKey is set).
        }
    }
    if (!env.PI_CO_AGENT_BACKEND) env.PI_CO_AGENT_BACKEND = backendKind;
    // The child must judge "did I report?" with the same tool list as the
    // parent: the caller's explicit list first, else the resolved config/env.
    if (!env.PI_CO_AGENT_REPORT_TOOLS) {
        const reportToolNames =
            normalizeReportToolNames(params.reportToolNames) ??
            getResolvedCoAgentConfig().reportToolNames;
        if (reportToolNames.length > 0) {
            env.PI_CO_AGENT_REPORT_TOOLS = JSON.stringify(reportToolNames);
        }
    }
    return Object.keys(env).length > 0 ? env : undefined;
}

/** Best-effort kill of a child whose reply path could not be wired. */
async function discardSpawnedChild(
    backend: CoAgentBackend,
    handle: CoAgentHandle
): Promise<string> {
    try {
        const killed = await backend.kill(handle);
        return killed.ok ? 'the terminal was killed' : `cleanup kill failed: ${killed.error}`;
    } catch (error) {
        return `cleanup kill failed: ${errorText(error)}`;
    }
}

/**
 * Spawn a new co-agent.
 * Pass params, get back handle or error. Non-blocking: returns immediately;
 * the child's final report arrives later as an inbox message (type 'report',
 * taskId = child's terminal name).
 */
export async function spawnCoAgentTask(
    params: SpawnCoAgentParams,
    opts?: ApiOpts
): Promise<CoAgentResult<CoAgentHandle>> {
    const backend = resolveBackend(opts);
    const config = getResolvedCoAgentConfig();
    const defaultCwd = opts?.defaultCwd ?? config.defaultCwd;
    // Validate the logical parent before launching anything: an invalid key
    // would otherwise spawn a child with no possible reply path.
    let parentKey: string | undefined;
    if (params.parentKey !== undefined) {
        try {
            parentKey = sanitizeInboxKey(params.parentKey);
        } catch (error) {
            return err(`invalid parentKey: ${errorText(error)}`);
        }
    }
    // A logical parent (external participant) owns the conversation: when one
    // is supplied, this process's terminal identity is irrelevant (and may not
    // even exist).
    const parentAddr = parentKey ? undefined : getSelfBackendId(opts);
    const spawnParams: SpawnParams = {
        name: params.name,
        directory: params.directory ?? defaultCwd,
        backendOptions: mergeBackendOptions(config.backendOptions, params.backendOptions),
    };
    // Protocol preamble only when the child can act on it (extension loaded,
    // and a parent — terminal or logical — to report to)
    const promptPrefix =
        params.bareHarness || (!parentAddr && !parentKey) ? '' : coAgentPromptPrefix();
    const effectiveReportToolNames =
        normalizeReportToolNames(params.reportToolNames) ??
        getResolvedCoAgentConfig().reportToolNames;
    const env = await resolveSpawnEnv(params, backend.kind, opts);
    const harness = buildHarnessCommand(
        { ...params, prompt: promptPrefix + params.prompt, env },
        effectiveReportToolNames
    );
    const result = await backend.spawn(spawnParams, harness);
    // A successful spawn wires up both sides of the inbox: the child's inbox
    // (created before the child can drain, so early parent messages are never
    // lost to the direct fallback) and the parent's inbox, since from now on
    // the child may report back. The child's spawn record (parent, parentKey,
    // bare) replaces backend labels as the machine-local source of spawn-time
    // facts.
    //
    // With a terminal parent, failures stay best-effort (direct-send fallback
    // still works). With a logical parent, the spawn record *is* the only reply
    // route, so a failure is reported instead of leaving the orchestrator
    // waiting for a report that can never arrive.
    if (result.ok) {
        const terminalName = result.value.terminalName;
        if (terminalName) {
            // Derived once here so callers never recompute the key from a name
            // the backend may have uniquified.
            result.value.inboxKey = inboxKeyOf(result.value.backendId, terminalName);
        }
        if (parentKey && !result.value.inboxKey) {
            const cleanup = await discardSpawnedChild(backend, result.value);
            return err(
                `spawned ${result.value.backendId} but the backend returned no terminalName, ` +
                    `so the child has no inbox and cannot report to ${parentKey} (${cleanup}). ` +
                    `Use a backend that returns terminalName.`
            );
        }
        let wiringError: string | undefined;
        try {
            const store = await getInboxStore(opts);
            if (result.value.inboxKey) {
                const childKey = result.value.inboxKey;
                await store.ensureInbox(childKey);
                await store.setMeta(childKey, {
                    ...(parentAddr ? { parent: parentAddr } : {}),
                    ...(parentKey ? { parentKey } : {}),
                    ...(params.bareHarness ? { bare: true } : {}),
                    spawnedAt: Date.now(),
                });
            }
            const selfKey = parentKey ?? (await resolveSelfInboxKey(opts));
            if (selfKey) await store.ensureInbox(selfKey);
        } catch (error) {
            wiringError = errorText(error);
        }
        if (wiringError !== undefined && parentKey) {
            const cleanup = await discardSpawnedChild(backend, result.value);
            return err(
                `spawned ${result.value.backendId} but could not create its reply path ` +
                    `(${wiringError}); the child cannot report to ${parentKey} (${cleanup}). ` +
                    `Fix the state root and retry.`
            );
        }
    }
    return result;
}

/** Explain why requireInbox delivery was impossible (never falls through). */
function requireInboxError(
    backendId: string,
    ctx: {
        targetIsRemote: boolean;
        info: CoAgentResult<TerminalInfo>;
        store: InboxStore | undefined;
        storeError?: string | undefined;
        targetMeta?: AgentMeta | undefined;
    }
): string {
    if (ctx.targetIsRemote) {
        return `requireInbox: target ${backendId} is remote; the inbox state root is machine-local, so durable delivery is impossible`;
    }
    if (!ctx.store) {
        const detail = ctx.storeError ? `: ${ctx.storeError}` : '';
        return `requireInbox: durable inbox store unavailable${detail}`;
    }
    if (!ctx.info.ok) {
        return `requireInbox: cannot resolve target ${backendId}: ${ctx.info.error}`;
    }
    const key = inboxKeyOf(ctx.info.value.address, ctx.info.value.name);
    if (ctx.targetMeta?.bare === true) {
        return `requireInbox: target ${backendId} is a bare harness with no inbox (${key})`;
    }
    return `requireInbox: target ${backendId} has no registered inbox (${key})`;
}

/**
 * Send a message to a co-agent.
 *
 * Durable plane by default: writes a sequenced message to the target's inbox
 * (keyed by terminal name). The target's extension wakes itself on the file
 * event (fs.watch) or drains at turn end, so nothing is typed into its terminal.
 *
 * Falls back to legacy direct injection (sendPrompt with envelope) when the
 * target has no inbox: not found, bare harness (per its spawn record), never
 * registered, remote (machine/t7 — inbox root is machine-local), or no usable
 * state root. Set `requireInbox` to turn that fallback into an error instead:
 * external orchestrators must never have a message silently typed into a pane.
 */
export async function messageCoAgentTask(
    params: MessageCoAgentParams,
    opts?: ApiOpts
): Promise<CoAgentResult<MessageDelivery>> {
    const backend = resolveBackend(opts);
    const handle: CoAgentHandle = { backendId: params.backendId, status: 'running' };

    const info = await backend.getTerminal(handle);
    // Remote targets (`machine/t7`) can never drain our machine-local
    // inbox root — route them straight to the direct plane.
    const targetIsRemote = isRemoteTarget(params.backendId);
    const inboxKey =
        info.ok && !targetIsRemote ? inboxKeyOf(info.value.address, info.value.name) : undefined;
    let store: InboxStore | undefined;
    let storeError: string | undefined;
    try {
        store = await getInboxStore(opts);
    } catch (error) {
        store = undefined;
        storeError = errorText(error);
    }
    // A bare-harness child cannot drain mail: its spawn record says so (the
    // record replaces the backend label). No record + inbox => normal agent.
    const targetMeta =
        store && inboxKey ? await store.getMeta(inboxKey).catch(() => undefined) : undefined;

    const inboxUsable =
        store !== undefined &&
        inboxKey !== undefined &&
        targetMeta?.bare !== true &&
        (await store.hasInbox(inboxKey));

    if (!inboxUsable && params.requireInbox) {
        return err(
            requireInboxError(params.backendId, {
                targetIsRemote,
                info,
                store,
                storeError,
                targetMeta,
            })
        );
    }

    if (store && inboxKey && inboxUsable) {
        // One send path for both APIs: the inbox write (message body, sender,
        // receipt key) lives in `sendCoAgentMessage`.
        // No typed ping: the receiver watches its own inbox directory and wakes
        // itself when the file lands. Nothing is typed into its terminal.
        const sent = await sendCoAgentMessage(
            {
                toKey: inboxKey,
                from: getSelfBackendId(opts) ?? 'external',
                type: params.type ?? 'steer',
                body: params.prompt,
                ...(params.taskId ? { taskId: params.taskId } : {}),
            },
            opts
        );
        if (!sent.ok) return sent;
        return ok('inbox');
    }

    // Fallback plane: direct text injection with envelope
    const selfAddr = getSelfBackendId(opts);
    const prompt = selfAddr ? messageEnvelope(selfAddr) + params.prompt : params.prompt;
    const sent = await backend.sendPrompt(handle, prompt);
    if (!sent.ok) return sent;
    return ok('direct');
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Ensure a durable inbox exists for a participant key, optionally writing its
 * spawn record. This is the entry point for participants that are not backend
 * terminals: a workflow runner, a service, or any process that wants durable
 * mail. Call it before spawning a child so an immediate report cannot race the
 * inbox creation.
 */
export async function ensureCoAgentInbox(
    key: string,
    meta?: AgentMeta,
    opts?: ApiOpts
): Promise<CoAgentResult<{ key: string }>> {
    try {
        const store = await getInboxStore(opts);
        const sanitized = sanitizeInboxKey(key);
        await store.ensureInbox(sanitized);
        if (meta) await store.setMeta(sanitized, meta);
        return ok({ key: sanitized });
    } catch (error) {
        return err(`ensure inbox failed: ${errorText(error)}`);
    }
}

/**
 * Drain a participant's pending messages (leases them, in seq order). The
 * caller acks after committing: unacked mail redelivers once the lease TTL
 * expires. Works for any key — terminal-backed or external.
 *
 * The batch may include `control` messages (read receipts posted by another
 * participant's ack). They are not task reports: ack them silently and never
 * parse/validate them as report payloads.
 */
export async function receiveCoAgentMessages(
    key: string,
    opts?: ApiOpts
): Promise<CoAgentResult<InboxMessage[]>> {
    try {
        const store = await getInboxStore(opts);
        return ok(await store.drain(key));
    } catch (error) {
        return err(`receive failed: ${errorText(error)}`);
    }
}

/**
 * Acknowledge received messages once their effects are committed. Ack is
 * idempotent and posts a read receipt to the sender's inbox when it has one.
 * Returns a typed result instead of throwing, so a runner can retry or log an
 * ack failure without crashing (commit succeeded but ack failed → leave the
 * message to redeliver when its lease expires; processing is idempotent).
 *
 * The drained batch can contain `control` messages (read receipts). Ack those
 * silently too, and never treat them as task reports.
 */
export async function ackCoAgentMessages(
    key: string,
    messageIds: string[],
    opts?: ApiOpts
): Promise<CoAgentResult<void>> {
    if (messageIds.length === 0) return ok(undefined);
    try {
        const store = await getInboxStore(opts);
        await store.ack(key, messageIds);
        return ok(undefined);
    } catch (error) {
        return err(`ack failed: ${errorText(error)}`);
    }
}

/**
 * Parameters for a direct durable-inbox send.
 */
export interface SendCoAgentMessageParams {
    /** Receiver inbox key (terminal name or any participant key) */
    toKey: string;
    /** Sender identity for display/routing (terminal address or participant name) */
    from: string;
    /** Sender's inbox key, so the receiver's ack can post a read receipt */
    fromKey?: string | undefined;
    /** Message kind */
    type: InboxMessageType;
    /** Message content */
    body: string;
    /** Optional correlation id tying the message to a spawned task */
    taskId?: string | undefined;
    /** Optional id of the message this one answers */
    replyTo?: string | undefined;
}

/**
 * Send a message to a participant key over the durable inbox.
 *
 * Unlike `messageCoAgentTask` this never falls back to typing into a terminal:
 * the key is a mailbox, not a backend address. Sending to a key with no inbox
 * creates one (the recipient will see the mail when it next drains).
 */
export async function sendCoAgentMessage(
    params: SendCoAgentMessageParams,
    opts?: ApiOpts
): Promise<CoAgentResult<MessageDelivery>> {
    try {
        const store = await getInboxStore(opts);
        // Attach the sender's inbox key so the receiver's ack can post a read
        // receipt back. External senders without an inbox skip receipts.
        const fromKey = params.fromKey ?? (await resolveSelfInboxKey(opts));
        const outgoing: OutgoingInboxMessage = {
            from: params.from,
            type: params.type,
            body: params.body,
            ...(params.taskId ? { taskId: params.taskId } : {}),
            ...(params.replyTo ? { replyTo: params.replyTo } : {}),
            ...(fromKey ? { fromKey } : {}),
        };
        await store.send(params.toKey, outgoing);
        return ok('inbox');
    } catch (error) {
        return err(`inbox send failed: ${errorText(error)}`);
    }
}

/**
 * Parameters for a child's reply to its parent.
 */
export interface MessageCoAgentParentParams {
    /** Message content */
    prompt: string;
    /** Message kind (default 'steer'; use 'report' for the final task report) */
    type?: 'steer' | 'report' | undefined;
    /** Task correlation id (defaults to this agent's inbox key) */
    taskId?: string | undefined;
}

/** Bounded spawn-record lookup retry (the parent writes the record right
 * after spawn, so a very fast child can beat it). */
export interface SpawnRecordLookupOptions {
    attempts?: number | undefined;
    delayMs?: number | undefined;
}

const DEFAULT_SPAWN_RECORD_ATTEMPTS = 6;
const DEFAULT_SPAWN_RECORD_DELAY_MS = 100;

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Spawn record of this process, retried for a short bounded window: the parent
 * writes the record immediately after spawn, so a child's first turn can race
 * the write. Retrying only makes sense inside a terminal; external processes
 * have no spawn record to wait for. Used by the reply helper and by the
 * extension's child-activation/nudge detection (same race).
 */
export async function getSelfSpawnRecordWithRetry(
    opts?: ApiOpts & { spawnRecordRetry?: SpawnRecordLookupOptions }
): Promise<{ key: string; meta: AgentMeta } | undefined> {
    if (!getSelfBackendId(opts)) return undefined;
    const attempts = Math.max(1, opts?.spawnRecordRetry?.attempts ?? DEFAULT_SPAWN_RECORD_ATTEMPTS);
    const delayMs = Math.max(0, opts?.spawnRecordRetry?.delayMs ?? DEFAULT_SPAWN_RECORD_DELAY_MS);
    let record = await getSelfSpawnRecord(opts);
    for (let attempt = 1; attempt < attempts && !record; attempt++) {
        if (delayMs > 0) await sleep(delayMs);
        record = await getSelfSpawnRecord(opts);
    }
    return record;
}

/**
 * Child-side reply helper. Routes to `meta.parentKey` when the spawn record
 * carries one (external participant parent), otherwise to the terminal parent
 * via `messageCoAgentTask`. Task correlation defaults to this agent's inbox key
 * (one task per spawn).
 */
export async function messageCoAgentParent(
    params: MessageCoAgentParentParams,
    opts?: ApiOpts & { spawnRecordRetry?: SpawnRecordLookupOptions }
): Promise<CoAgentResult<MessageDelivery>> {
    const spawned = await getSelfSpawnRecordWithRetry(opts);
    if (!spawned) {
        return err(
            'Parent unknown: this terminal has no spawn record (only spawned co-agents can reply).'
        );
    }
    const selfKey = spawned.key;
    const type = params.type ?? 'steer';
    const taskId = params.taskId ?? selfKey;
    const from = getSelfBackendId(opts) ?? selfKey;
    const parentKey = spawned.meta.parentKey;
    if (parentKey) {
        return sendCoAgentMessage(
            {
                toKey: parentKey,
                from,
                fromKey: selfKey,
                type,
                body: params.prompt,
                taskId,
            },
            opts
        );
    }
    const parentAddr = spawned.meta.parent;
    if (parentAddr) {
        return messageCoAgentTask(
            { backendId: parentAddr, prompt: params.prompt, type, taskId },
            opts
        );
    }
    return err(
        "Parent unknown: this terminal's spawn record names no parent (only spawned co-agents can reply)."
    );
}

/** Handle derived from a post-kill terminal observation. */
function identityFromTerminal(backendId: string, info: TerminalInfo): CoAgentHandle {
    return {
        backendId,
        ...(info.agent ? { workerId: info.agent } : {}),
        ...(info.name ? { terminalName: info.name } : {}),
        status:
            info.state === 'finished'
                ? info.reason === 'killed'
                    ? 'killed'
                    : 'finished'
                : 'unknown',
    };
}

/** Purge a closed agent's inbox; non-fatal because the terminal is already gone. */
async function purgeClosedInbox(key: string | undefined, opts?: ApiOpts): Promise<void> {
    if (!key) return;
    try {
        await purgeCoAgentInbox(key, opts);
    } catch {
        // Non-fatal: the terminal is closed, retention will eventually clean up.
    }
}

/**
 * Close a co-agent (kill and optionally read output).
 * Cancels/kills the co-agent and returns its final status.
 *
 * Idempotent: closing a terminal that is already gone/finished is a success,
 * not a fatal error. The kill outcome is decided *first*; the child's inbox is
 * purged only when the terminal is provably closed (kill ok, finished, or
 * definitely missing). A failed kill on a still-live terminal returns the kill
 * error and leaves the inbox, leased mail, and spawn record intact — the child
 * may still be running and may still report.
 *
 * Pass `inboxKey` (the spawn handle's key) when the terminal may already be
 * missing, so the purge is still possible.
 */
export async function closeCoAgentTask(
    params: CloseCoAgentParams,
    opts?: ApiOpts
): Promise<CoAgentResult<CloseCoAgentResult>> {
    const backend = resolveBackend(opts);
    const handle: CoAgentHandle = {
        backendId: params.backendId,
        status: 'running',
    };

    let explicitInboxKey: string | undefined;
    if (params.inboxKey !== undefined) {
        try {
            explicitInboxKey = sanitizeInboxKey(params.inboxKey);
        } catch (error) {
            return err(`invalid inboxKey: ${errorText(error)}`);
        }
    }

    // Capture the inbox key before the kill: it keys the inbox to purge. A
    // terminal that is already gone yields no key, hence the explicit override.
    const infoBeforeKill = await backend.getTerminal(handle);
    const inboxKeyBeforeKill = infoBeforeKill.ok
        ? inboxKeyOf(infoBeforeKill.value.address, infoBeforeKill.value.name)
        : undefined;
    const closedInboxKey = explicitInboxKey ?? inboxKeyBeforeKill;

    const killResult = await backend.kill(handle);

    let finalIdentity: CoAgentHandle;
    if (killResult.ok) {
        // Kill succeeded: the terminal is closed, so its mail must not linger.
        await purgeClosedInbox(closedInboxKey, opts);
        const finalIdentityResult = await backend.getIdentity(handle);
        if (!finalIdentityResult.ok) return finalIdentityResult;
        finalIdentity = finalIdentityResult.value;
    } else {
        // Purge only on a positive closed signal: `finished` from getTerminal, or a
        // finished/killed/not_found identity. Any other state (`restarting`,
        // `starting`, unknown backend states) keeps mail/meta so a retry cannot
        // destroy a live child's reply path.
        const after = await backend.getTerminal(handle);
        if (after.ok && after.value.state === 'live') return killResult;
        if (after.ok && after.value.state === 'finished') {
            finalIdentity = identityFromTerminal(params.backendId, after.value);
        } else {
            const identity = await backend.getIdentity(handle);
            if (
                identity.ok &&
                (identity.value.status === 'not_found' ||
                    identity.value.status === 'finished' ||
                    identity.value.status === 'killed')
            ) {
                finalIdentity = identity.value;
            } else {
                const stateDetail = after.ok ? `state ${after.value.state}` : after.error;
                const identityDetail = identity.ok
                    ? `identity status ${identity.value.status}`
                    : `identity error ${identity.error}`;
                return err(
                    `${killResult.error}; close state unknown (${stateDetail}; ${identityDetail})`
                );
            }
        }
        await purgeClosedInbox(closedInboxKey, opts);
    }

    let content: string | undefined;
    if (params.readContent) {
        const readResult = await backend.read(handle);
        if (readResult.ok) {
            content = readResult.value;
        }
    }

    return {
        ok: true,
        value: {
            identity: finalIdentity,
            content,
        },
    };
}

/**
 * Interrupt a co-agent (press its stop key) without killing it,
 * so it can be steered with a follow-up message.
 */
export async function interruptCoAgent(
    backendId: string,
    opts?: ApiOpts
): Promise<CoAgentResult<void>> {
    return resolveBackend(opts).interrupt({ backendId, status: 'running' });
}

/**
 * List terminals known to the backend, optionally scoped.
 * 'co-agents': terminals whose name carries the co-agent prefix.
 * 'children': co-agents whose spawn record names this terminal as parent
 * (errors when this process has no backend terminal identity).
 */
export async function listCoAgentTerminals(
    opts?: ApiOpts & { scope?: ListScope }
): Promise<CoAgentResult<TerminalInfo[]>> {
    const backend = resolveBackend(opts);
    const scope = opts?.scope ?? 'all';
    const result = await backend.listTerminals();
    if (!result.ok) return result;
    if (scope === 'all') return result;

    // Identification is the portable co-agent- name prefix; every spawned
    // terminal gets one.
    const candidates = result.value.filter(t => t.name?.startsWith(CO_AGENT_NAME_PREFIX) ?? false);
    if (scope === 'co-agents') return ok(candidates);

    // scope === 'children': match spawn records naming this terminal as parent
    const selfAddr = getSelfBackendId(opts);
    if (!selfAddr) {
        return err(
            'children scope requires this process to run inside a backend terminal (no terminal identity available)'
        );
    }
    const store = await getInboxStore(opts);
    const childKeys = new Set(
        (await store.listAgents())
            .filter(({ meta }) => meta.parent === selfAddr)
            .map(({ key }) => key)
    );
    const children = candidates.filter(t => childKeys.has(inboxKeyOf(t.address, t.name)));
    return ok(children);
}

/**
 * List co-agent terminals spawned by a logical participant (spawn record
 * `parentKey`), e.g. a workflow runner that is not a backend terminal.
 * Unlike the `children` scope this needs no terminal identity: the parent is
 * just a durable inbox key.
 */
export async function listCoAgentChildren(
    parentKey: string,
    opts?: ApiOpts
): Promise<CoAgentResult<TerminalInfo[]>> {
    let key: string;
    try {
        key = sanitizeInboxKey(parentKey);
    } catch (error) {
        return err(`invalid parentKey: ${errorText(error)}`);
    }
    const backend = resolveBackend(opts);
    const result = await backend.listTerminals();
    if (!result.ok) return result;
    try {
        const store = await getInboxStore(opts);
        const childKeys = new Set(
            (await store.listAgents())
                .filter(({ meta }) => meta.parentKey === key)
                .map(({ key: childKey }) => childKey)
        );
        if (childKeys.size === 0) return ok([]);
        // Spawn records are authoritative: a backend may name children without
        // the co-agent prefix (inboxKeyOf then yields `inbox-<address>`), and
        // reconciliation must still see them.
        return ok(result.value.filter(t => childKeys.has(inboxKeyOf(t.address, t.name))));
    } catch (error) {
        return err(`list children failed: ${errorText(error)}`);
    }
}

/**
 * Get full terminal info (including labels when supported) for a co-agent.
 */
export async function getCoAgentTerminal(
    backendId: string,
    opts?: ApiOpts
): Promise<CoAgentResult<TerminalInfo>> {
    return resolveBackend(opts).getTerminal({ backendId, status: 'running' });
}

/** How a wait ended: the flag a runner must branch on. */
export type WaitKind = 'success' | 'timeout' | 'fault' | 'aborted' | 'interrupted';

/**
 * State snapshot attached to every wait result: lets the parent decide
 * re-wait vs interrupt vs kill from one result instead of re-polling blind.
 */
export interface WaitSnapshot {
    /** Outcome class. `timeout` means the wait slice ended normally and the
     * agent may still be working (re-wait); `fault` means the backend failed
     * (do not loop forever — surface the error); `aborted`/`interrupted` mean
     * the wait was cancelled, not that the agent stopped. */
    kind: WaitKind;
    /** Derived from `kind`: true for `timeout` and `fault`, when the wait did
     * not observe the agent stopping. False for success and for aborts. */
    timedOut: boolean;
    /** True when the wait was aborted by user input (steering pause); false
     * when inbound mail interrupted it. Either way the agent had not
     * necessarily stopped working — re-wait after handling. */
    interruptedByUser: boolean;
    /** True when the wait was aborted by the caller-supplied AbortSignal
     * (workflow node timeout, run cancellation). Distinct from `timedOut`. */
    aborted?: boolean | undefined;
    /** Backend failure text, preserved so a permanent fault is distinguishable
     * from a plain timeout. Absent on success. */
    error?: string | undefined;
    /** Terminal state (live/finished/...) */
    state?: string | undefined;
    /** Ingested agent working state (working/idle/done), when reported */
    agentStatus?: string | undefined;
    /** Agent turn count, when reported */
    turn?: number | undefined;
}

/** Wait outcome fields before the terminal snapshot is merged in. The legacy
 * booleans are derived from `kind` in one place so they cannot drift. */
interface WaitOutcome {
    kind: WaitKind;
    timedOut: boolean;
    interruptedByUser: boolean;
    aborted?: boolean | undefined;
    error?: string | undefined;
}

/** Abort reason used when inbound mail interrupts a wait (shared with the extension). */
export const WAIT_INTERRUPTED_BY_MAIL = 'wait interrupted by new co-agent mail';

/** Build a consistent outcome: `kind` is authoritative, booleans derive from it. */
function waitOutcome(
    kind: WaitKind,
    error?: string | undefined,
    interruptedBy: 'user' | 'mail' = 'user'
): WaitOutcome {
    return {
        kind,
        timedOut: kind === 'timeout' || kind === 'fault',
        interruptedByUser: kind === 'interrupted' && interruptedBy === 'user',
        ...(kind === 'aborted' ? { aborted: true } : {}),
        ...(error !== undefined ? { error } : {}),
    };
}

/**
 * Build the wait snapshot from the terminal's current info. Errors degrade to
 * an outcome-only snapshot — the outcome itself is still valid.
 */
async function buildWaitSnapshot(
    backendId: string,
    outcome: WaitOutcome,
    opts?: ApiOpts
): Promise<WaitSnapshot> {
    const snapshot: WaitSnapshot = { ...outcome };
    try {
        const info = await resolveBackend(opts).getTerminal({ backendId, status: 'running' });
        if (info.ok) {
            snapshot.state = info.value.state;
            snapshot.agentStatus = info.value.agentStatus;
            snapshot.turn = info.value.turn;
        }
    } catch {
        // Outcome-only snapshot
    }
    return snapshot;
}

const WAIT_OUTCOMES: ReadonlySet<string> = new Set<CoAgentWaitOutcome>([
    'completed',
    'timeout',
    'fault',
    'aborted',
]);

/**
 * Normalize a backend wait result. The typed outcome is the contract; a
 * legacy 0.1-shaped `{ ok: false }` (or any malformed/undefined result) is a
 * permanent fault, never a silent successful stop.
 */
function normalizeWaitResult(value: unknown): CoAgentWaitResult {
    if (typeof value === 'object' && value !== null) {
        const candidate = value as { outcome?: unknown; error?: unknown; ok?: unknown };
        if (typeof candidate.outcome === 'string' && WAIT_OUTCOMES.has(candidate.outcome)) {
            return {
                outcome: candidate.outcome as CoAgentWaitOutcome,
                ...(typeof candidate.error === 'string' ? { error: candidate.error } : {}),
            };
        }
        // Backward compatibility with the pre-typed `{ ok, value/error }` shape.
        if (candidate.ok === true) return { outcome: 'completed' };
        if (candidate.ok === false) {
            return {
                outcome: 'fault',
                error:
                    typeof candidate.error === 'string'
                        ? candidate.error
                        : 'backend wait returned a failed legacy result',
            };
        }
    }
    return { outcome: 'fault', error: 'backend wait returned a malformed result' };
}

/** Race a backend wait against an abort so a signal resolves the caller even
 * when a backend ignores it. The backend still receives the signal itself, so
 * its subprocess is cancelled; this is only a promptness guarantee. Abort
 * resolution is deferred one microtask so a backend that settles on the same
 * abort event keeps its own failure text. */
async function raceWaitWithAbort(
    promise: Promise<CoAgentWaitResult>,
    signal: AbortSignal
): Promise<{ kind: 'result'; result: CoAgentWaitResult } | { kind: 'aborted' }> {
    if (signal.aborted) {
        // The backend call was already started by the caller. Consume a
        // rejection so an already-aborted wait cannot crash the process after
        // returning the documented aborted snapshot.
        void promise.catch(() => {});
        return { kind: 'aborted' };
    }
    return new Promise(resolve => {
        const onAbort = (): void => {
            queueMicrotask(() => resolve({ kind: 'aborted' }));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
            result => {
                signal.removeEventListener('abort', onAbort);
                resolve({ kind: 'result', result });
            },
            error => {
                signal.removeEventListener('abort', onAbort);
                // Backend methods return a typed outcome rather than throwing;
                // transport throws degrade to a fault instead of escaping.
                resolve({
                    kind: 'result',
                    result: { outcome: 'fault', error: errorText(error) },
                });
            }
        );
    });
}

/** AbortControllers of in-flight waits, for the steering-pause hook */
const activeWaitControllers = new Set<AbortController>();

/**
 * Abort all in-flight `waitForCoAgent` calls (steering pause): user input
 * arrives while a parent is blocked waiting → the wait returns immediately
 * with its snapshot, the user's message gets processed, the model can re-wait.
 * Returns the number of waits aborted.
 */
export function pauseActiveWaits(reason?: string): number {
    const count = activeWaitControllers.size;
    for (const controller of activeWaitControllers) controller.abort(reason);
    activeWaitControllers.clear();
    return count;
}

/**
 * Wait until a co-agent's program stops working (idle or finished).
 * Blocks up to timeoutMs (default: configured defaultTimeoutMs).
 *
 * Returns a WaitSnapshot in all cases — including timeout, steering pause
 * (user input aborts the wait; see pauseActiveWaits), and caller cancellation
 * via `opts.signal` — so the parent always gets enough context to decide
 * re-wait vs interrupt vs kill. A caller abort resolves promptly and sets
 * `aborted: true`; backend failures keep their text in `error` and use the
 * backend's typed `outcome`, so a permanent fault is not retried like a timeout.
 */
export async function waitForCoAgent(
    backendId: string,
    opts?: ApiOpts & { timeoutMs?: number | undefined; signal?: AbortSignal | undefined }
): Promise<CoAgentResult<WaitSnapshot>> {
    const controller = new AbortController();
    activeWaitControllers.add(controller);
    const callerSignal = opts?.signal;
    let callerAborted = callerSignal?.aborted ?? false;
    const abortFromCaller = (): void => {
        callerAborted = true;
        controller.abort();
    };
    if (callerSignal?.aborted) abortFromCaller();
    else callerSignal?.addEventListener('abort', abortFromCaller, { once: true });
    try {
        const raced = await raceWaitWithAbort(
            resolveBackend(opts).waitFor(
                { backendId, status: 'running' },
                { timeoutMs: opts?.timeoutMs, signal: controller.signal }
            ),
            controller.signal
        );

        const interruptedReason = getInterruptedReason(controller.signal);
        const interruptedBy =
            controller.signal.reason === WAIT_INTERRUPTED_BY_MAIL ? 'mail' : 'user';

        if (raced.kind === 'aborted') {
            return ok(
                await buildWaitSnapshot(
                    backendId,
                    callerAborted
                        ? waitOutcome('aborted', 'wait aborted by caller signal')
                        : waitOutcome('interrupted', interruptedReason, interruptedBy),
                    opts
                )
            );
        }

        const result = normalizeWaitResult(raced.result);
        if (result.outcome === 'completed') {
            return ok(await buildWaitSnapshot(backendId, waitOutcome('success'), opts));
        }

        // A caller/steering abort wins over the backend outcome: the wait was
        // cancelled, not necessarily the agent. Otherwise trust the backend's
        // typed outcome (timeout vs fault) instead of parsing its text.
        const kind: WaitKind = callerAborted
            ? 'aborted'
            : controller.signal.aborted
              ? 'interrupted'
              : result.outcome;
        const error = kind === 'interrupted' ? interruptedReason : result.error;
        return ok(
            await buildWaitSnapshot(backendId, waitOutcome(kind, error, interruptedBy), opts)
        );
    } finally {
        callerSignal?.removeEventListener('abort', abortFromCaller);
        activeWaitControllers.delete(controller);
    }
}

/** Read the abort reason from the controller signal for the snapshot error text. */
function getInterruptedReason(signal: AbortSignal): string {
    const reason = signal.reason;
    return typeof reason === 'string' && reason.length > 0 ? reason : 'wait aborted by user input';
}

/** Re-export types for convenience */
export type { CoAgentHandle, CoAgentResult, CoAgentBackend } from './types.js';
export type { InboxMessage } from './inbox/index.js';
export { CO_AGENT_NAME_PREFIX } from './types.js';
export { CO_AGENT_DOORBELL } from './inbox/index.js';

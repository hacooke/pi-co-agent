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
import { resolveCoAgentConfig, type ResolvedCoAgentConfig } from './config.js';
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
} from './types.js';
import type { AgentMeta, InboxMessageType } from './inbox/index.js';
import {
    CO_AGENT_DOORBELL,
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
    /** Tool allowlist for the Pi worker (for --tools flag) */
    allowedTools?: string[];
    /** Pi extensions to load (for -e/--extension flags) */
    extensions?: string[];
    /** Pi CLI model selection (for --model flag) */
    model?: string;
    /** Thinking level (for --thinking flag) */
    thinking?: ThinkingLevel;
    /** Additional pi CLI arguments (for discretionary extra args) */
    piArgs?: string[];
    /** Backend-specific options (e.g., herdr terminal config) */
    backendOptions?: Record<string, unknown>;
    /** Skip auto-loading the pi-co-agent extension into the child (for bespoke comms) */
    bareHarness?: boolean;
    /** Extra metadata labels to attach (merged over the auto co-agent labels) */
    labels?: Record<string, string>;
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
}

/**
 * Parameters for closing a co-agent (kill and optionally read output).
 */
export interface CloseCoAgentParams {
    /** The backend ID (terminal address) of the co-agent */
    backendId: string;
    /** Whether to read terminal content after closing */
    readContent?: boolean;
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
 * decision point shared by the doorbell and turn-end injection hooks (tested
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
export async function ackCoAgentMail(messageIds: string[], opts?: ApiOpts): Promise<void> {
    if (messageIds.length === 0) return;
    const key = await resolveSelfInboxKey(opts);
    if (!key) return;
    const store = await getInboxStore(opts);
    await store.ack(key, messageIds);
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
    const key = await resolveSelfInboxKey(opts);
    if (!key) {
        return err(
            'Not running inside a backend terminal (no terminal identity available); no inbox to drain.'
        );
    }
    const store = await getInboxStore(opts);
    if (!(await store.hasInbox(key))) {
        return err(
            'No inbox registered for this terminal. Run register_co_agent (or spawn a co-agent) to receive mail.'
        );
    }
    const messages = await store.drain(key);
    await store.ack(
        key,
        messages.map(m => m.id)
    );
    return ok(messages);
}

/**
 * Move this terminal's undrained mail aside as stale. Called when the user
 * explicitly starts a fresh session: the mailbox belongs to the terminal, so
 * a previous task's leftovers must not be injected into unrelated work.
 * Returns the number of messages quarantined.
 */
export async function quarantineCoAgentInbox(opts?: ApiOpts): Promise<number> {
    const key = await resolveSelfInboxKey(opts);
    if (!key) return 0;
    const store = await getInboxStore(opts);
    if (!(await store.hasInbox(key))) return 0;
    return store.quarantineInbox(key);
}

/** Remove an agent's entire inbox state (used when closing a co-agent) */
export async function purgeCoAgentInbox(key: string, opts?: ApiOpts): Promise<void> {
    const store = await getInboxStore(opts);
    await store.purge(key);
}

/**
 * Delivery-assurance nudge: injected after a quiet run (no co-agent tool use)
 * of a spawned co-agent. Plain terminal text never reaches the parent, so a
 * run that ends without communication is the prime missed-report window.
 * Bounded to MAX_QUIET_RUN_NUDGES consecutive quiet runs, reset by any
 * co-agent tool call.
 */
export const MAX_QUIET_RUN_NUDGES = 2;

export const CO_AGENT_NUDGE =
    'Reminder: text you print does NOT reach your parent - only message_co_agent_parent does. ' +
    "If the task is fully complete, send your final report via message_co_agent_parent with type 'report'. " +
    "If you need information or approval, ask via message_co_agent_parent with type 'steer' and wait for the reply. " +
    "If you are deliberately idle (e.g. waiting on something outside this task), say so via message_co_agent_parent with type 'steer' so your parent knows.";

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
 * Returns full command array starting with 'pi'.
 */
export function buildHarnessCommand(params: SpawnCoAgentParams): string[] {
    const args: string[] = ['pi'];

    // Skills (multiple --skill flags)
    for (const skill of params.skills ?? []) {
        args.push('--skill', skill);
    }

    // Tools
    if (params.allowedTools?.length) {
        args.push('--tools', params.allowedTools.join(','));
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
    const defaultCwd = opts?.defaultCwd ?? getResolvedCoAgentConfig().defaultCwd;
    const parentAddr = getSelfBackendId(opts);
    const spawnParams: SpawnParams = {
        name: params.name,
        directory: params.directory ?? defaultCwd,
        backendOptions: params.backendOptions,
    };
    // Protocol preamble only when the child can act on it (extension loaded,
    // parent known)
    const promptPrefix = params.bareHarness || !parentAddr ? '' : coAgentPromptPrefix();
    const harness = buildHarnessCommand({ ...params, prompt: promptPrefix + params.prompt });
    const result = await backend.spawn(spawnParams, harness);
    // A successful spawn wires up both sides of the inbox: the child's inbox
    // (created before the child can drain, so early parent messages are never
    // lost to the direct fallback) and this terminal's own inbox, since from
    // now on children may report back. The child's spawn record (parent, bare)
    // replaces backend labels as the machine-local source of spawn-time facts.
    // All best-effort; direct-send fallback still works if the store is
    // unavailable.
    if (result.ok) {
        try {
            const store = await getInboxStore(opts);
            if (result.value.terminalName) {
                const childKey = inboxKeyOf(result.value.backendId, result.value.terminalName);
                await store.ensureInbox(childKey);
                await store.setMeta(childKey, {
                    ...(parentAddr ? { parent: parentAddr } : {}),
                    ...(params.bareHarness ? { bare: true } : {}),
                    spawnedAt: Date.now(),
                });
            }
            const selfKey = await resolveSelfInboxKey(opts);
            if (selfKey) await store.ensureInbox(selfKey);
        } catch {
            // Best-effort; direct-send fallback still works
        }
    }
    return result;
}

/**
 * Send a message to a co-agent.
 *
 * Durable plane by default: writes a sequenced message to the target's inbox
 * (keyed by terminal name) and rings the doorbell (one-line typed-plane ping).
 * The target's extension drains the inbox at turn end or on the doorbell.
 *
 * Falls back to legacy direct injection (sendPrompt with envelope) when the
 * target has no inbox: not found, bare harness (per its spawn record), never
 * registered, remote (machine/t7 — inbox root is machine-local), or no usable
 * state root.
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
    try {
        store = await getInboxStore(opts);
    } catch {
        store = undefined;
    }
    // A bare-harness child cannot drain mail: its spawn record says so (the
    // record replaces the backend label). No record + inbox => normal agent.
    const targetMeta =
        store && inboxKey ? await store.getMeta(inboxKey).catch(() => undefined) : undefined;

    if (store && inboxKey && targetMeta?.bare !== true && (await store.hasInbox(inboxKey))) {
        // Attach the sender's inbox key so the receiver's ack can post a read
        // receipt back. External senders without an inbox skip receipts.
        const fromKey = await resolveSelfInboxKey(opts);
        const outgoing: OutgoingInboxMessage = {
            from: getSelfBackendId(opts) ?? 'external',
            type: params.type ?? 'steer',
            body: params.prompt,
            ...(params.taskId ? { taskId: params.taskId } : {}),
            ...(fromKey ? { fromKey } : {}),
        };
        await store.send(inboxKey, outgoing);
        // Unconditional doorbell: idempotent ping, intercepted by the target's
        // input handler. Never raced past regardless of the target's state.
        const doorbell = await backend.sendPrompt(handle, CO_AGENT_DOORBELL);
        if (!doorbell.ok) {
            return err(
                `Message stored in ${inboxKey}'s inbox but doorbell failed (agent may not wake until its next turn ends): ${doorbell.error}`
            );
        }
        return ok('inbox');
    }

    // Fallback plane: direct text injection with envelope
    const selfAddr = getSelfBackendId(opts);
    const prompt = selfAddr ? messageEnvelope(selfAddr) + params.prompt : params.prompt;
    const sent = await backend.sendPrompt(handle, prompt);
    if (!sent.ok) return sent;
    return ok('direct');
}

/**
 * Close a co-agent (kill and optionally read output).
 * Cancels/kills the co-agent and returns its final status.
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

    // Capture the inbox key before the kill: it keys the inbox to purge
    const infoBeforeKill = await backend.getTerminal(handle);
    const closedInboxKey = infoBeforeKill.ok
        ? inboxKeyOf(infoBeforeKill.value.address, infoBeforeKill.value.name)
        : undefined;

    const killResult = await backend.kill(handle);
    if (!killResult.ok) {
        return killResult;
    }

    // Get final identity after cancel
    const finalIdentityResult = await backend.getIdentity(handle);
    if (!finalIdentityResult.ok) {
        return finalIdentityResult;
    }

    // Purge the closed agent's inbox state (pending + acked)
    if (closedInboxKey) {
        try {
            await purgeCoAgentInbox(closedInboxKey, opts);
        } catch {
            // Non-fatal: the terminal is dead either way
        }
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
            identity: finalIdentityResult.value,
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
 * Get full terminal info (including labels when supported) for a co-agent.
 */
export async function getCoAgentTerminal(
    backendId: string,
    opts?: ApiOpts
): Promise<CoAgentResult<TerminalInfo>> {
    return resolveBackend(opts).getTerminal({ backendId, status: 'running' });
}

/**
 * State snapshot attached to every wait result: lets the parent decide
 * re-wait vs interrupt vs kill from one result instead of re-polling blind.
 */
export interface WaitSnapshot {
    /** True when the wait did not observe the agent stopping working: it timed
     * out or the backend wait failed (stderr is not preserved on the snapshot
     * path; the tool text carries the framing). False when aborted by user
     * input. */
    timedOut: boolean;
    /** True when the wait was aborted by user input (steering pause); the
     * agent had not necessarily stopped working — re-wait after handling */
    interruptedByUser: boolean;
    /** Terminal state (live/finished/...) */
    state?: string | undefined;
    /** Ingested agent working state (working/idle/done), when reported */
    agentStatus?: string | undefined;
    /** Agent turn count, when reported */
    turn?: number | undefined;
}

/**
 * Build the wait snapshot from the terminal's current info. Errors degrade to
 * an outcome-only snapshot — the outcome itself is still valid.
 */
async function buildWaitSnapshot(
    backendId: string,
    outcome: { timedOut: boolean; interruptedByUser: boolean },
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

/** AbortControllers of in-flight waits, for the steering-pause hook */
const activeWaitControllers = new Set<AbortController>();

/**
 * Abort all in-flight `waitForCoAgent` calls (steering pause): user input
 * arrives while a parent is blocked waiting → the wait returns immediately
 * with its snapshot, the user's message gets processed, the model can re-wait.
 * Returns the number of waits aborted.
 */
export function pauseActiveWaits(): number {
    const count = activeWaitControllers.size;
    for (const controller of activeWaitControllers) controller.abort();
    activeWaitControllers.clear();
    return count;
}

/**
 * Wait until a co-agent's program stops working (idle or finished).
 * Blocks up to timeoutMs (default: configured defaultTimeoutMs).
 *
 * Returns a WaitSnapshot in all cases — including timeout and steering pause
 * (user input aborts the wait; see pauseActiveWaits) — so the parent always
 * gets enough context to decide re-wait vs interrupt vs kill.
 */
export async function waitForCoAgent(
    backendId: string,
    opts?: ApiOpts & { timeoutMs?: number | undefined }
): Promise<CoAgentResult<WaitSnapshot>> {
    const controller = new AbortController();
    activeWaitControllers.add(controller);
    try {
        const result = await resolveBackend(opts).waitFor(
            { backendId, status: 'running' },
            { timeoutMs: opts?.timeoutMs, signal: controller.signal }
        );
        if (result.ok) {
            return ok(
                await buildWaitSnapshot(
                    backendId,
                    { timedOut: false, interruptedByUser: false },
                    opts
                )
            );
        }
        const snapshot = await buildWaitSnapshot(
            backendId,
            { timedOut: !controller.signal.aborted, interruptedByUser: controller.signal.aborted },
            opts
        );
        return ok(snapshot);
    } finally {
        activeWaitControllers.delete(controller);
    }
}

/** Re-export types for convenience */
export type { CoAgentHandle, CoAgentResult, CoAgentBackend } from './types.js';
export type { InboxMessage } from './inbox/index.js';
export { CO_AGENT_NAME_PREFIX } from './types.js';
export { CO_AGENT_DOORBELL } from './inbox/index.js';

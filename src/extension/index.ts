/**
 * pi-co-agent Pi extension.
 *
 * Thin wiring only: all inbox decision logic (registered? drain → format?)
 * lives in `collectMailForInjection` and the nudge decision in
 * `shouldNudgeQuietRun` (src/api.ts), covered at the API level. The hooks here
 * translate pi extension events onto them.
 *
 * - `agent_before_settle`: after each run, inject drained mail (guarded
 *   continuation); inject a delivery-assurance nudge after a quiet run of a
 *   spawned co-agent (bounded). Requested continuations keep pi busy, so the
 *   parent's `hc wait` should not observe a transient idle during nudges.
 * - file watch: the agent watches its own inbox directory, so mail that lands
 *   while it is idle wakes it immediately — no typed ping, no polling. The
 *   watcher is armed in `session_start` (and lazily on later events if the
 *   inbox does not exist yet) and closed in `session_shutdown`.
 * - `input`: swallows any stray `[co-agent-mail]` marker so a legacy or manual
 *   typed ping never reaches the LLM.
 */

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import fs from 'node:fs';
import {
    initCoAgentApi,
    quarantineCoAgentInbox,
    setSessionStartedAt,
    collectMailForInjection,
    ackCoAgentMail,
    pauseActiveWaits,
    WAIT_INTERRUPTED_BY_MAIL,
    getSelfSpawnRecordWithRetry,
    resolveSelfInboxKey,
    getInboxStore,
    shouldNudgeQuietRun,
    buildCoAgentNudge,
    selectNudgeReportTool,
    getResolvedCoAgentConfig,
    normalizeReportToolNames,
    DEFAULT_REPORT_TOOL_NAMES,
    CHILD_REQUIRED_TOOLS,
    CO_AGENT_DOORBELL,
    type SpawnRecordLookupOptions,
} from '../index.js';
// Tools live on their own entry: only this path imports `typebox`, which Pi
// supplies to the in-process extension but not to resolver/runner children.
import { registerCoAgentTools, activateTools } from '../tools/index.js';

/** Custom message type used for injected inbox mail */
const MAIL_CUSTOM_TYPE = 'co-agent-mail';

/** Bounded session-start retry for the child's spawn record */
interface SpawnRecordRetrySettings {
    attempts: number;
    delayMs: number;
}

const DEFAULT_SESSION_START_RETRY: SpawnRecordRetrySettings = {
    attempts: 4,
    delayMs: 100,
};

/** Tri-state child detection: unknown is the only state worth a later look. */
type ChildPathState = 'unknown' | 'active' | 'inactive';

/** Options for tests/tuning; production uses the defaults. */
export interface CoAgentExtensionOptions {
    /** Override the bounded session-start spawn-record retry */
    spawnRecordRetry?: SpawnRecordLookupOptions | undefined;
    /** Tool names that count as reporting activity and that the quiet-run nudge
     * names; the first entry is the tool the nudge points at. Only *sending*
     * counts — `drain_inbox` and `co_agent_enable` never reset the streak.
     *
     * REPLACES the default list: include `message_co_agent_parent` /
     * `message_co_agent` too if this agent can still report through them,
     * otherwise a legitimate message report no longer suppresses the nudge.
     *
     * Session-only: it overrides the resolved config for THIS session and is not
     * written to spawned children. Children resolve `PI_CO_AGENT_REPORT_TOOLS`
     * from the config/env path (spawn forwards the resolved config list), so a
     * host whose parent-side vocabulary is not in config must pass
     * `reportToolNames` on the spawn call (or set the env var) as well. */
    reportToolNames?: string[] | undefined;
}

export default function (pi: ExtensionAPI, options: CoAgentExtensionOptions = {}) {
    /** Normalised option override, undefined = fall through to resolved config */
    const optionReportToolNames = normalizeReportToolNames(options.reportToolNames);
    /** Session vocabulary: option override > resolved config > default */
    let commsToolNames = new Set<string>(optionReportToolNames ?? DEFAULT_REPORT_TOOL_NAMES);
    /** Report tool the nudge text should name */
    let nudgeReportTool = selectNudgeReportTool([...commsToolNames]);

    /** Re-resolve the report tool list once the co-agent API is initialised */
    function resolveReportToolNames(): void {
        const resolved = optionReportToolNames ?? getResolvedCoAgentConfig().reportToolNames;
        commsToolNames = new Set(resolved);
        nudgeReportTool = selectNudgeReportTool(resolved);
    }

    // Session-scoped nudge bookkeeping
    let coAgentToolUsedSinceLastSettle = false;
    let quietRunNudgesSent = 0;
    /** Resolved once at session start; `unknown` gets one cheap settle re-check */
    let childPathState: ChildPathState = 'unknown';
    let settleRecheckUsed = false;
    const sessionStartRetry: SpawnRecordRetrySettings = {
        attempts: options.spawnRecordRetry?.attempts ?? DEFAULT_SESSION_START_RETRY.attempts,
        delayMs: options.spawnRecordRetry?.delayMs ?? DEFAULT_SESSION_START_RETRY.delayMs,
    };
    /** When this session started; mail older than this predates the session */
    let sessionStartedAt: number | undefined;
    /** Session context, for user-visible notices */
    let sessionContext: Parameters<Parameters<ExtensionAPI['on']>[1]>[1] | undefined;
    /** True while a run is in flight (mail waits for the settle hook) */
    let isRunning = false;
    /** Open inbox watcher and the directory it watches */
    let inboxWatcher: fs.FSWatcher | undefined;
    let watchedDir: string | undefined;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryAttempt = 0;
    let watcherFailureNotified = false;

    /**
     * Re-arm after a watch failure with backoff. Mail is never lost (it stays in
     * the inbox), but without a watcher an idle agent is deaf until its next
     * turn, so this must keep trying rather than give up.
     */
    function scheduleArmRetry(): void {
        if (retryTimer) return;
        const delayMs = Math.min(60_000, 1000 * 2 ** retryAttempt);
        retryAttempt += 1;
        retryTimer = setTimeout(() => {
            retryTimer = undefined;
            void armInboxWatch().catch(() => scheduleArmRetry());
        }, delayMs);
    }

    /**
     * Inject any pending mail into the current session.
     *
     * Idle: a follow-up message plus a turn, so the agent acts on it now.
     * Mid-run: steered into the running conversation, applied at the next
     * model request. Without that, a parent that keeps calling tools never
     * settles, and its children's reports sit in the inbox until the whole run
     * ends — which reads as "the child never replied".
     */
    async function flushInbox(): Promise<void> {
        const collected = await collectMailForInjection(
            sessionStartedAt !== undefined ? { sessionStartedAt } : undefined
        );
        if (!collected) return;
        pi.sendMessage(
            { customType: MAIL_CUSTOM_TYPE, content: collected.mail, display: true },
            isRunning ? { deliverAs: 'steer' } : { deliverAs: 'followUp', triggerTurn: true }
        );
        if (isRunning) pauseActiveWaits(WAIT_INTERRUPTED_BY_MAIL);
        await ackCoAgentMail(collected.messageIds);
    }

    /**
     * Watch this agent's inbox directory so new mail wakes an idle session.
     * Events are debounced: one send writes a file plus a claim, and a batch
     * arrives as several events.
     */
    async function armInboxWatch(): Promise<void> {
        // Cheap early exit: armed already means nothing to resolve. Key renames
        // are not chased here; the retry path and next settle re-resolve.
        if (inboxWatcher && watchedDir) return;
        try {
            const store = await getInboxStore();
            const key = await resolveSelfInboxKey(); // cached per process
            if (!key || !(await store.hasInbox(key))) return; // not a mail recipient (yet)
            const dir = store.inboxDirFor(key);
            if (watchedDir === dir && inboxWatcher) return; // already armed
            inboxWatcher?.close();
            inboxWatcher = fs.watch(dir, () => {
                if (flushTimer) clearTimeout(flushTimer);
                flushTimer = setTimeout(() => {
                    flushTimer = undefined;
                    void flushInbox().catch(() => {});
                }, 50);
            });
            inboxWatcher.on('error', () => {
                inboxWatcher?.close();
                inboxWatcher = undefined;
                watchedDir = undefined;
                if (!watcherFailureNotified) {
                    watcherFailureNotified = true;
                    // Mail stays queued, so this is degraded delivery, not loss.
                    notifyOnce(
                        'Inbox watch failed; mail will arrive on the next turn while retrying.'
                    );
                }
                scheduleArmRetry();
            });
            watchedDir = dir;
            retryAttempt = 0;
            watcherFailureNotified = false;
        } catch {
            // Inbox missing (not a recipient yet) is expected; anything else retries
            scheduleArmRetry();
        }
    }

    /** Best-effort one-off notice to the user (no-op without a UI) */
    function notifyOnce(message: string): void {
        try {
            const ctx = sessionContext;
            if (ctx?.hasUI) ctx.ui.notify(message, 'warning');
        } catch {
            // Notification is cosmetic
        }
    }

    function closeInboxWatch(): void {
        if (flushTimer) {
            clearTimeout(flushTimer);
            flushTimer = undefined;
        }
        if (retryTimer) {
            clearTimeout(retryTimer);
            retryTimer = undefined;
        }
        inboxWatcher?.close();
        inboxWatcher = undefined;
        watchedDir = undefined;
    }

    // Initialize the high-level API and register tools on session start.
    // Config is read from config files / env vars (see src/config.ts), not Pi settings,
    // so the same config sources work for processes external to Pi.
    // No subprocess work here: inbox keys resolve lazily on first mail contact.
    pi.on('session_start', async (event, ctx) => {
        sessionContext = ctx;
        initCoAgentApi();
        resolveReportToolNames();
        registerCoAgentTools(pi);
        sessionStartedAt = Date.now();
        setSessionStartedAt(sessionStartedAt);
        // The mailbox belongs to the terminal, not the session: a fresh session
        // (or fork) in the same terminal would otherwise inherit a previous
        // task's undrained mail. Quarantine it instead of deleting it.
        if (event.reason === 'new' || event.reason === 'fork') {
            await quarantineCoAgentInbox();
        }
        await armInboxWatch();
        // Spawned children get their receive path (reply + drain) active from
        // turn 1 — no unlock step in the child's critical path. Detection is
        // the spawn record written by the parent next to the child's inbox.
        // The write races the child's first turn, so this is the one place
        // that pays a bounded retry.
        await initializeChildReplyPath();
    });

    // Run state: mail must not be injected mid-run (settle handles that), and a
    // session that registers or spawns later gets its watcher armed on the next
    // event rather than polling for the inbox to appear.
    pi.on('before_agent_start', async () => {
        isRunning = true;
    });

    pi.on('agent_settled', async () => {
        isRunning = false;
        await armInboxWatch();
    });

    // A register/spawn call can create this session's inbox mid-run; arm the
    // watcher as soon as the tool that did it returns. No spawn-record lookup:
    // that retry belongs to session_start, not the hot path.
    pi.on('tool_result', async () => {
        await armInboxWatch();
    });

    // Sending a co-agent message (or the configured report tool) resets the
    // quiet-run streak
    pi.on('tool_call', async event => {
        if (commsToolNames.has(event.toolName)) {
            coAgentToolUsedSinceLastSettle = true;
            quietRunNudgesSent = 0;
        }
    });

    // Steering pause: user input during a blocking wait_co_agent aborts the
    // wait so the user's message is processed immediately. Human-typed input
    // only; extension-injected messages must not abort a wait.
    pi.on('input', async event => {
        if (event.source !== 'interactive') return;
        pauseActiveWaits();
    });

    /** One spawn-record lookup, classified into the tri-state cache. */
    async function lookupChildPath(attempts: number, delayMs: number): Promise<ChildPathState> {
        const record = await getSelfSpawnRecordWithRetry({
            spawnRecordRetry: { attempts, delayMs },
        }).catch(() => undefined);
        if (!record) return 'unknown';
        // A parentless spawn (external spawner) writes a record without a
        // parent: nobody to nudge or reply to. That is a terminal negative.
        return record.meta.parent !== undefined || record.meta.parentKey !== undefined
            ? 'active'
            : 'inactive';
    }

    /** Apply a lookup result; activates the reply tools once, never re-activates. */
    function applyChildPath(state: ChildPathState): boolean {
        if (state === 'active' && childPathState !== 'active') {
            childPathState = 'active';
            // Mirrors the harness --tools merge: reply tool from the vocabulary, transport always.
            activateTools(pi, [...new Set([...commsToolNames, ...CHILD_REQUIRED_TOOLS])]);
        } else if (state === 'inactive') {
            childPathState = 'inactive';
        }
        return childPathState === 'active';
    }

    /** session_start: the only path that pays the bounded retry. */
    async function initializeChildReplyPath(): Promise<boolean> {
        if (childPathState !== 'unknown') return childPathState === 'active';
        return applyChildPath(
            await lookupChildPath(sessionStartRetry.attempts, sessionStartRetry.delayMs)
        );
    }

    /** Spawned co-agent with a known parent? No recurring event polling: at
     * most one cheap re-check while the record is still `unknown`. */
    async function detectSpawnedCoAgent(): Promise<boolean> {
        if (childPathState === 'active') return true;
        if (childPathState === 'inactive') return false;
        if (settleRecheckUsed) return false;
        settleRecheckUsed = true;
        const found = applyChildPath(await lookupChildPath(1, 0));
        if (childPathState === 'unknown') childPathState = 'inactive';
        return found;
    }

    // Legacy safety net: older builds woke agents by typing a marker into the
    // terminal. Swallow it so it never reaches the LLM; the watch or the settle
    // hook already delivers the real mail.
    pi.on('input', async event => {
        if (event.text.trim() !== CO_AGENT_DOORBELL) return;
        const collected = await collectMailForInjection(
            sessionStartedAt !== undefined ? { sessionStartedAt } : undefined
        );
        if (!collected) return { action: 'handled' };
        pi.sendMessage(
            {
                customType: MAIL_CUSTOM_TYPE,
                content: collected.mail,
                display: true,
            },
            {
                deliverAs: event.streamingBehavior ?? 'followUp',
                triggerTurn: true,
            }
        );
        if (isRunning) pauseActiveWaits(WAIT_INTERRUPTED_BY_MAIL);
        await ackCoAgentMail(collected.messageIds);
        return { action: 'handled' };
    });

    // Close the watcher with the session (pi requires session-scoped resources
    // to be released here; a reload re-arms in session_start).
    pi.on('session_shutdown', async () => {
        closeInboxWatch();
    });

    // Turn-end auto-drain + quiet-run nudge. Mail injection takes priority;
    // nudges are bounded (see shouldNudgeQuietRun). Guarded continuation
    // (only when something was injected) avoids loops.
    //
    // Cost note: nudge-only settles also request one continuation turn — the
    // reminder only works if the model gets a chance to act on it. Bounded to
    // MAX_QUIET_RUN_NUDGES per communication streak.
    pi.on('agent_before_settle', async () => {
        const collected = await collectMailForInjection(
            sessionStartedAt !== undefined ? { sessionStartedAt } : undefined
        );
        const entries: {
            type: 'custom_message';
            customType: string;
            content: string;
            display: boolean;
        }[] = [];
        if (collected) {
            entries.push({
                type: 'custom_message',
                customType: MAIL_CUSTOM_TYPE,
                content: collected.mail,
                display: true,
            });
        }
        const isSpawnedCoAgent = await detectSpawnedCoAgent();
        const nudged = shouldNudgeQuietRun({
            mailInjected: !!collected,
            coAgentToolUsedSinceLastSettle,
            quietRunNudgesSent,
            isSpawnedCoAgent,
        });
        if (nudged) {
            entries.push({
                type: 'custom_message',
                customType: 'co-agent-nudge',
                content: buildCoAgentNudge(nudgeReportTool),
                display: true,
            });
            quietRunNudgesSent++;
        }
        // The activity flag measures "co-agent tool use since the last settle":
        // clear it unconditionally after the decision, so it never sticks. A
        // reset only inside the nudge branch would disable the net forever
        // after the first successful communication.
        coAgentToolUsedSinceLastSettle = false;
        if (entries.length === 0) return;
        // Mail injected mid-run aborts any in-flight wait so the new mail is
        // processed immediately rather than waiting for the current turn to end.
        if (isRunning && collected) pauseActiveWaits(WAIT_INTERRUPTED_BY_MAIL);
        // Ack after the entries are built. This minimizes — but does not
        // eliminate — the crash window: a crash after ack but before pi commits
        // the returned entries still loses that mail (pi has no post-commit
        // hook). The alternative — never acking — risks infinite redelivery
        // loops, so this residual window is accepted. A crash before this
        // point leaves the lease to expire and redeliver.
        if (collected) await ackCoAgentMail(collected.messageIds);
        return { entries, continue: true };
    });
}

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
    registerCoAgentTools,
    activateTools,
    quarantineCoAgentInbox,
    setSessionStartedAt,
    collectMailForInjection,
    ackCoAgentMail,
    pauseActiveWaits,
    getSelfSpawnRecord,
    resolveSelfInboxKey,
    getInboxStore,
    shouldNudgeQuietRun,
    CO_AGENT_DOORBELL,
    CO_AGENT_NUDGE,
} from '../index.js';

/** Custom message type used for injected inbox mail */
const MAIL_CUSTOM_TYPE = 'co-agent-mail';

/** Tools whose use counts as co-agent communication activity */
/**
 * Tools that count as co-agent engagement for the quiet-run nudge. Only
 * *sending* a message counts: a run that merely checked mail (drain_inbox) or
 * unlocked the toolset (co_agent_enable) and then finished without reporting
 * is exactly the case the nudge exists for.
 */
const CO_AGENT_COMMS_TOOL_NAMES = new Set(['message_co_agent', 'message_co_agent_parent']);

export default function (pi: ExtensionAPI) {
    // Session-scoped nudge bookkeeping
    let coAgentToolUsedSinceLastSettle = false;
    let quietRunNudgesSent = 0;
    let selfIsSpawnedCoAgent: boolean | undefined;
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
        registerCoAgentTools(pi);
        sessionStartedAt = Date.now();
        setSessionStartedAt(sessionStartedAt);
        // The mailbox belongs to the terminal, not the session: a fresh session
        // (or fork) in the same terminal would otherwise inherit a previous
        // task's undrained mail. Quarantine it instead of deleting it.
        if (event.reason === 'new' || event.reason === 'fork') {
            await quarantineCoAgentInbox().catch(() => 0);
        }
        await armInboxWatch();
        // Spawned children get their receive path (reply + drain) active from
        // turn 1 — no unlock step in the child's critical path. Detection is
        // the spawn record written by the parent next to the child's inbox;
        // resolving it needs no subprocess and completes long before the
        // child's first model turn.
        try {
            const spawned = await getSelfSpawnRecord();
            // Only children with a known parent get the reply path; a
            // parentless spawn (external spawner) has nobody to reply to.
            if (spawned?.meta.parent) {
                activateTools(pi, ['message_co_agent_parent', 'drain_inbox']);
            }
        } catch {
            // Degraded: child tools stay locked; direct-send fallback still works
        }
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
    // watcher as soon as the tool that did it returns.
    pi.on('tool_result', async () => {
        await armInboxWatch();
    });

    // Sending a co-agent message resets the quiet-run streak
    pi.on('tool_call', async event => {
        if (CO_AGENT_COMMS_TOOL_NAMES.has(event.toolName)) {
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

    /** Spawned co-agent with a known parent? Resolved lazily, cached. */
    async function detectSpawnedCoAgent(): Promise<boolean> {
        if (selfIsSpawnedCoAgent !== undefined) return selfIsSpawnedCoAgent;
        const record = await getSelfSpawnRecord().catch(() => undefined);
        // A parentless spawn (external spawner) writes a record without a
        // parent: nobody to nudge reporting towards.
        selfIsSpawnedCoAgent = record?.meta.parent !== undefined;
        return selfIsSpawnedCoAgent;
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
                content: CO_AGENT_NUDGE,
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

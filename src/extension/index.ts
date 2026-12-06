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
 * - `input`: intercept doorbell pings (`[co-agent-mail]`) so they never reach
 *   the LLM; inject the real messages instead (wakes idle agents, no-ops
 *   mid-turn where the settle hook covers delivery).
 */

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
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

    // Initialize the high-level API and register tools on session start.
    // Config is read from config files / env vars (see src/config.ts), not Pi settings,
    // so the same config sources work for processes external to Pi.
    // No subprocess work here: inbox keys resolve lazily on first mail contact.
    pi.on('session_start', async event => {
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

    // Sending a co-agent message resets the quiet-run streak
    pi.on('tool_call', async event => {
        if (CO_AGENT_COMMS_TOOL_NAMES.has(event.toolName)) {
            coAgentToolUsedSinceLastSettle = true;
            quietRunNudgesSent = 0;
        }
    });

    // Steering pause: user input during a blocking wait_co_agent aborts
    // the wait so the user's message is processed immediately. Only for
    // human-typed input — the doorbell ping (also interactive input) reaching
    // an idle parent aborts nothing (no wait in flight), and if one is in
    // flight, pausing is still correct: the ping handler drains mail anyway.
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

    // Doorbell interception: the ping never reaches the LLM; real mail is
    // drained and injected instead. Unconditional doorbells make this race-free.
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

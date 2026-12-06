/**
 * pi-co-agent Pi extension.
 *
 * Thin wiring only: all inbox decision logic (registered? drain → format?)
 * lives in `collectMailForInjection` (src/api.ts) and is covered at the API
 * level. The hooks here just translate pi extension events onto it.
 *
 * - `agent_before_settle`: after each run, inject drained mail as a custom
 *   message and request one continuation turn.
 * - `input`: intercept doorbell pings (`[co-agent-mail]`) so they never reach
 *   the LLM; inject the real messages instead (wakes idle agents; no-ops
 *   mid-turn where the settle hook covers delivery).
 */

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import {
    initCoAgentApi,
    registerCoAgentTools,
    collectMailForInjection,
    CO_AGENT_DOORBELL,
} from '../index.js';

/** Custom message type used for injected inbox mail */
const MAIL_CUSTOM_TYPE = 'co-agent-mail';

export default function (pi: ExtensionAPI) {
    // Initialize the high-level API and register tools on session start.
    // Config is read from config files / env vars (see src/config.ts), not Pi settings,
    // so the same config sources work for processes external to Pi.
    // No subprocess work here: inbox keys resolve lazily on first mail contact.
    pi.on('session_start', async () => {
        initCoAgentApi();
        registerCoAgentTools(pi);
    });

    // Doorbell interception: the ping never reaches the LLM; real mail is
    // drained and injected instead. Unconditional doorbells make this race-free.
    pi.on('input', async event => {
        if (event.text.trim() !== CO_AGENT_DOORBELL) return;
        const mail = await collectMailForInjection();
        if (!mail) return { action: 'handled' };
        pi.sendMessage(
            {
                customType: MAIL_CUSTOM_TYPE,
                content: mail,
                display: true,
            },
            {
                deliverAs: event.streamingBehavior ?? 'followUp',
                triggerTurn: true,
            }
        );
        return { action: 'handled' };
    });

    // Turn-end auto-drain: mail that arrived while working is injected without
    // any doorbell. Guarded continuation (only when mail was found) avoids loops.
    pi.on('agent_before_settle', async () => {
        const mail = await collectMailForInjection();
        if (!mail) return;
        return {
            entries: [
                {
                    type: 'custom_message' as const,
                    customType: MAIL_CUSTOM_TYPE,
                    content: mail,
                    display: true,
                },
            ],
            continue: true,
        };
    });
}

/**
 * Durable inbox plane for inter-agent messaging.
 */

import type { InboxMessage } from './types.js';

export { InboxStore, sanitizeInboxKey, type InboxStoreOptions } from './store.js';
export { createInboxStore, resolveStateRoot } from './paths.js';
export {
    CO_AGENT_DOORBELL,
    type AgentMeta,
    type InboxMessage,
    type InboxMessageType,
    type OutgoingInboxMessage,
} from './types.js';

/** Render an age in ms as a compact `2d` / `3h` / `12m` string */
function formatAge(ageMs: number): string {
    const minutes = Math.floor(ageMs / 60_000);
    if (minutes < 60) return `${Math.max(1, minutes)}m`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h`;
    return `${Math.floor(hours / 24)}d`;
}

/**
 * Render drained messages as one LLM-readable block (one header line per message).
 * Pure helper, shared by the drain tool and the extension auto-injection hooks.
 *
 * Mail longer-lived than `staleAfterMs` carries its age, and mail queued before
 * `sessionStartedAt` is marked as predating this session: the mailbox belongs to
 * the terminal, so a fresh session can inherit a previous task's leftovers and
 * must not read them as current.
 */
export function formatInboxMessages(
    messages: InboxMessage[],
    context: {
        nowMs?: number | undefined;
        sessionStartedAt?: number | undefined;
        staleAfterMs?: number | undefined;
    } = {}
): string {
    const nowMs = context.nowMs ?? Date.now();
    const staleAfterMs = context.staleAfterMs ?? 60 * 60 * 1000;
    return messages
        .map(message => {
            const sentMs = Date.parse(message.at);
            const ageMs = Number.isFinite(sentMs) ? nowMs - sentMs : 0;
            const predatesSession =
                context.sessionStartedAt !== undefined && sentMs < context.sessionStartedAt;
            let ageTag: string | undefined;
            if (predatesSession) {
                ageTag = `queued=${formatAge(ageMs)} before this session`;
            } else if (ageMs > staleAfterMs) {
                ageTag = `queued=${formatAge(ageMs)}`;
            }
            const tags = [
                `#${message.seq}`,
                message.type,
                `from=${message.from}`,
                message.taskId ? `task=${message.taskId}` : undefined,
                message.replyTo ? `replyTo=${message.replyTo}` : undefined,
                ageTag,
            ]
                .filter(Boolean)
                .join(' ');
            return `[co-agent-mail ${tags}]\n${message.body}`;
        })
        .join('\n\n');
}

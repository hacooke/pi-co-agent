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

/**
 * Render drained messages as one LLM-readable block (one header line per message).
 * Pure helper, shared by the drain tool and the extension auto-injection hooks.
 */
export function formatInboxMessages(messages: InboxMessage[]): string {
    return messages
        .map(message => {
            const tags = [
                `#${message.seq}`,
                message.type,
                `from=${message.from}`,
                message.taskId ? `task=${message.taskId}` : undefined,
                message.replyTo ? `replyTo=${message.replyTo}` : undefined,
            ]
                .filter(Boolean)
                .join(' ');
            return `[co-agent-mail ${tags}]\n${message.body}`;
        })
        .join('\n\n');
}

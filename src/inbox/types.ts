/**
 * Inbox message types for durable inter-agent messaging.
 */

/** Message kinds carried by the inbox plane */
export type InboxMessageType = 'task' | 'steer' | 'report' | 'control';

/** A single durable inbox message */
export interface InboxMessage {
    /** Unique message id (UUID) */
    id: string;
    /** Receiver-assigned monotonic sequence number (ordering + duplicate detection) */
    seq: number;
    /** Sender terminal address (reply routing) */
    from: string;
    /** Receiver inbox key (co-agent terminal name) */
    to: string;
    /** ISO8601 creation timestamp */
    at: string;
    /** Message kind */
    type: InboxMessageType;
    /** Optional correlation id tying the message to a spawned task */
    taskId?: string;
    /** Optional id of the message this one answers */
    replyTo?: string;
    /** Message content */
    body: string;
    /** Sender's inbox key (when the sender has one) — delivery target for read receipts */
    fromKey?: string;
}

/** Fields a sender provides; id/seq/to/at are assigned by the store */
export type OutgoingInboxMessage = Pick<InboxMessage, 'from' | 'type' | 'body'> &
    Partial<Pick<InboxMessage, 'taskId' | 'replyTo' | 'fromKey'>>;

/**
 * Legacy wake marker. Delivery no longer types this into a terminal: receivers
 * watch their own inbox directory. Kept so a stray marker (older build, manual
 * `hc send`) is swallowed rather than shown to the model.
 */
export const CO_AGENT_DOORBELL = '[co-agent-mail]';

/**
 * Spawn record for a co-agent: written by the spawning parent next to the
 * child's inbox at spawn time. Replaces backend-specific labels as the
 * machine-local source of spawn-time facts (who spawned me, can I drain).
 */
export interface AgentMeta {
    /** Backend ID of the spawning terminal, when the spawner is a terminal */
    parent?: string | undefined;
    /** Inbox key of the spawning participant — terminal or external (a workflow
     * runner, service, or other non-terminal process). Reply routing prefers
     * this over `parent`, so a child can report to a participant with no
     * backend address. */
    parentKey?: string | undefined;
    /** True when spawned without the co-agent extension (direct-injection only) */
    bare?: boolean | undefined;
    /** Epoch ms of the spawn */
    spawnedAt?: number | undefined;
}

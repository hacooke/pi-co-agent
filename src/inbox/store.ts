/**
 * Durable inbox store: one directory per co-agent, sequenced message files,
 * consume-on-drain semantics. All writes are atomic (temp + rename); reads
 * consume via rename into `acked/`, so the filesystem is the single source
 * of truth for read/unread state.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AgentMeta, InboxMessage, OutgoingInboxMessage } from './types.js';

/** Delete acked messages older than this */
const DEFAULT_ACKED_TTL_MS = 24 * 60 * 60 * 1000;
/** Keep at most this many acked messages per agent (debugging residue) */
const DEFAULT_ACKED_MAX_FILES = 200;
/** Zero-padding width for seq in filenames (lexicographic == numeric order) */
const SEQ_PAD_WIDTH = 12;
/** Counter file holding the highest issued seq hint per agent */
const SEQ_FILE = '.seq';
const META_FILE = 'meta.json';

export interface InboxStoreOptions {
    /** Acked retention window in ms (default 24h) */
    ackedTtlMs?: number;
    /** Max acked files retained per agent (default 200) */
    ackedMaxFiles?: number;
    /** Lease expiry for drained-but-unacked messages (default ~10 min, must
     * exceed normal turn duration). Expired leases redeliver on the next drain. */
    leaseTtlMs?: number;
}

/** Default lease TTL: drained-but-unacked messages redeliver after this */
const DEFAULT_LEASE_TTL_MS = 10 * 60 * 1000;

/** Validate a parsed message well enough to hand to a consumer */
function isValidMessage(value: unknown): value is InboxMessage {
    if (typeof value !== 'object' || value === null) return false;
    const msg = value as Record<string, unknown>;
    return (
        typeof msg.id === 'string' &&
        typeof msg.seq === 'number' &&
        typeof msg.from === 'string' &&
        typeof msg.to === 'string' &&
        typeof msg.at === 'string' &&
        typeof msg.body === 'string' &&
        typeof msg.type === 'string'
    );
}

/** Restrict keys to a filesystem-safe subset (terminal names already satisfy this) */
export function sanitizeInboxKey(key: string): string {
    const sanitized = key.replace(/[^a-zA-Z0-9._-]/g, '-');
    if (!sanitized || sanitized === '.' || sanitized === '..') {
        throw new Error(`Invalid inbox key: ${JSON.stringify(key)}`);
    }
    return sanitized;
}

export class InboxStore {
    constructor(
        private readonly rootDir: string,
        private readonly options: InboxStoreOptions = {}
    ) {}

    private agentDir(key: string): string {
        return path.join(this.rootDir, sanitizeInboxKey(key));
    }

    private inboxDir(key: string): string {
        return path.join(this.agentDir(key), 'inbox');
    }

    private ackedDir(key: string): string {
        return path.join(this.agentDir(key), 'acked');
    }

    private leasedDir(key: string): string {
        return path.join(this.agentDir(key), 'leased');
    }

    private seqFilePath(key: string): string {
        return path.join(this.agentDir(key), SEQ_FILE);
    }

    private messageFileName(message: InboxMessage): string {
        return `${String(message.seq).padStart(SEQ_PAD_WIDTH, '0')}-${message.id}.json`;
    }

    /** Whether this agent has an inbox directory (i.e. is registered to receive mail) */
    async hasInbox(key: string): Promise<boolean> {
        try {
            await fs.access(this.inboxDir(key));
            return true;
        } catch {
            return false;
        }
    }

    /** Create the inbox/leased/acked directories for an agent (idempotent) */
    async ensureInbox(key: string): Promise<void> {
        await fs.mkdir(this.inboxDir(key), { recursive: true });
        await fs.mkdir(this.leasedDir(key), { recursive: true });
        await fs.mkdir(this.ackedDir(key), { recursive: true });
    }

    /** Write the spawn record for an agent (overwrites) */
    async setMeta(key: string, meta: AgentMeta): Promise<void> {
        await fs.mkdir(this.agentDir(key), { recursive: true });
        await fs.writeFile(path.join(this.agentDir(key), META_FILE), JSON.stringify(meta), 'utf8');
    }

    /** Read the spawn record for an agent; undefined when absent (not spawned by us) */
    async getMeta(key: string): Promise<AgentMeta | undefined> {
        try {
            const raw = await fs.readFile(path.join(this.agentDir(key), META_FILE), 'utf8');
            return JSON.parse(raw) as AgentMeta;
        } catch {
            return undefined;
        }
    }

    /** All agents with a spawn record, with their keys */
    async listAgents(): Promise<Array<{ key: string; meta: AgentMeta }>> {
        let entries: string[];
        try {
            entries = await fs.readdir(this.rootDir);
        } catch {
            return [];
        }
        const agents: Array<{ key: string; meta: AgentMeta }> = [];
        for (const entry of entries) {
            const meta = await this.getMeta(entry);
            if (meta) agents.push({ key: entry, meta });
        }
        return agents;
    }

    /** Highest seq previously issued (hint only; EEXIST retries guard races) */
    private async seqHint(key: string): Promise<number> {
        try {
            const raw = await fs.readFile(this.seqFilePath(key), 'utf8');
            const parsed = Number.parseInt(raw, 10);
            return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
        } catch {
            return 0;
        }
    }

    /**
     * Append a message to an agent's inbox. The receiver assigns seq numbers.
     * Seq uniqueness comes from claim files (`claim-<n>`, O_EXCL): concurrent
     * senders race on the claim, colliders retry with the next seq. The claim
     * is released once the message file is written, so a crash between claim
     * and write can only strand a claim (GC'd as stale), never lose mail.
     */
    async send(to: string, partial: OutgoingInboxMessage): Promise<InboxMessage> {
        await this.ensureInbox(to);
        const message: InboxMessage = {
            id: randomUUID(),
            seq: 0,
            to,
            at: new Date().toISOString(),
            ...partial,
        };
        const inboxDir = this.inboxDir(to);
        let seq = (await this.seqHint(to)) + 1;
        for (;;) {
            message.seq = seq;
            const claimPath = path.join(inboxDir, `claim-${seq}`);
            try {
                await fs.writeFile(claimPath, '', { flag: 'wx' });
            } catch (error: unknown) {
                if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
                    seq += 1;
                    continue;
                }
                throw error;
            }
            // Hold the claim: write the message, release the claim, then hint
            const file = path.join(inboxDir, this.messageFileName(message));
            try {
                await fs.writeFile(file, JSON.stringify(message, null, 2), 'utf8');
                await fs.writeFile(this.seqFilePath(to), String(seq), 'utf8');
            } finally {
                await fs.rm(claimPath, { force: true }).catch(() => {});
            }
            return message;
        }
    }

    /**
     * Take all pending messages (lease them): rename each from `inbox/` into
     * `leased/` first (atomic take: concurrent drains never double-take), then
     * parse from the leased location. Returns messages in seq order; the caller
     * must `ack()` once they are committed to the session — unacked leases
     * expire (after leaseTtlMs) and are redelivered by a later drain.
     * Malformed files are leased aside but skipped. Expired leases are
     * reclaimed (back to `inbox/`) at the start of every drain.
     */
    async drain(key: string): Promise<InboxMessage[]> {
        await this.reclaimExpiredLeases(key);
        const dir = this.inboxDir(key);
        let all: string[];
        try {
            all = await fs.readdir(dir);
        } catch (error: unknown) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
            throw error;
        }
        const files = all.filter(f => f.endsWith('.json')).sort();
        const leasedDir = this.leasedDir(key);
        await fs.mkdir(leasedDir, { recursive: true });
        const messages: InboxMessage[] = [];
        for (const file of files) {
            const source = path.join(dir, file);
            const target = path.join(leasedDir, file);
            try {
                await fs.rename(source, target);
            } catch (error: unknown) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; // racing drain took it
                throw error;
            }
            // Anchor the lease TTL to the lease, not to the write: a message
            // that waited longer than leaseTtlMs in `inbox/` would otherwise be
            // reclaimed by the very next drain, and a redelivered lease would
            // be redelivered again on every drain.
            const leasedAt = new Date();
            await fs.utimes(target, leasedAt, leasedAt).catch(() => {});
            try {
                const parsed = JSON.parse(await fs.readFile(target, 'utf8')) as unknown;
                if (isValidMessage(parsed)) messages.push(parsed);
            } catch {
                // Malformed: leased aside but not delivered
            }
        }
        await this.gcStaleClaims(dir);
        await this.gcAcked(key);
        return messages;
    }

    /**
     * Acknowledge drained messages: `leased/` → `acked/`. Match by id suffix
     * (filename is `<seq>-<id>.json`), so no re-parse is needed. Call once the
     * messages are committed to the session; until then they redeliver after
     * the lease TTL.
     */
    async ack(key: string, messageIds: string[]): Promise<void> {
        if (messageIds.length === 0) return;
        const leasedDir = this.leasedDir(key);
        let files: string[];
        try {
            files = await fs.readdir(leasedDir);
        } catch {
            return;
        }
        const ackedDir = this.ackedDir(key);
        await fs.mkdir(ackedDir, { recursive: true });
        const idSuffixes = new Set(messageIds.map(id => `-${id}.json`));
        const receiptTargets: { fromKey: string; messageId: string }[] = [];
        for (const file of files) {
            if (!idSuffixes.has(file.slice(file.indexOf('-')))) continue;
            const source = path.join(leasedDir, file);
            const target = path.join(ackedDir, file);
            await fs.rename(source, target).catch(() => {});
            // Read receipt: parse the acked message for sender + type
            try {
                const parsed = JSON.parse(await fs.readFile(target, 'utf8')) as unknown;
                if (isValidMessage(parsed) && parsed.type !== 'control' && parsed.fromKey) {
                    receiptTargets.push({ fromKey: parsed.fromKey, messageId: parsed.id });
                }
            } catch {
                // Malformed: no receipt possible
            }
        }
        for (const { fromKey, messageId } of receiptTargets) {
            await this.send(fromKey, {
                from: key,
                type: 'control',
                replyTo: messageId,
                body: 'acked',
            }).catch(() => {});
        }
    }

    /** Move expired leases back to `inbox/` for redelivery (crashed consumer) */
    private async reclaimExpiredLeases(key: string): Promise<void> {
        const leasedDir = this.leasedDir(key);
        let files: string[];
        try {
            files = await fs.readdir(leasedDir);
        } catch {
            return;
        }
        const ttlMs = this.options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
        const nowMs = Date.now();
        for (const file of files) {
            if (!file.endsWith('.json')) continue;
            try {
                const stat = await fs.stat(path.join(leasedDir, file));
                if (nowMs - stat.mtimeMs > ttlMs) {
                    await fs
                        .rename(path.join(leasedDir, file), path.join(this.inboxDir(key), file))
                        .catch(() => {});
                }
            } catch {
                // Raced with ack or another drain
            }
        }
    }

    /** Number of pending (undrained) messages */
    async pendingCount(key: string): Promise<number> {
        try {
            const files = await fs.readdir(this.inboxDir(key));
            return files.filter(f => f.endsWith('.json')).length;
        } catch {
            return 0;
        }
    }

    /** Remove an agent's entire inbox state (pending + leased + acked + counter) */
    async purge(key: string): Promise<void> {
        await fs.rm(this.agentDir(key), { recursive: true, force: true });
    }

    /** Delete abandoned claims (older than 60s) so they cannot block seq forever */
    private async gcStaleClaims(inboxDir: string): Promise<void> {
        let entries: string[];
        try {
            entries = (await fs.readdir(inboxDir)).filter(f => f.startsWith('claim-'));
        } catch {
            return;
        }
        const nowMs = Date.now();
        for (const name of entries) {
            try {
                const stat = await fs.stat(path.join(inboxDir, name));
                if (nowMs - stat.mtimeMs > 60_000) {
                    await fs.rm(path.join(inboxDir, name), { force: true });
                }
            } catch {
                // Claim released or removed concurrently
            }
        }
    }

    /** Enforce acked retention: drop stale files, then oldest beyond the cap */
    private async gcAcked(key: string): Promise<void> {
        const dir = this.ackedDir(key);
        const ttlMs = this.options.ackedTtlMs ?? DEFAULT_ACKED_TTL_MS;
        const maxFiles = this.options.ackedMaxFiles ?? DEFAULT_ACKED_MAX_FILES;
        let entries: string[];
        try {
            entries = await fs.readdir(dir);
        } catch {
            return;
        }
        const nowMs = Date.now();
        const stats = await Promise.all(
            entries.map(async name => {
                try {
                    return { name, mtimeMs: (await fs.stat(path.join(dir, name))).mtimeMs };
                } catch {
                    return { name, mtimeMs: nowMs };
                }
            })
        );
        const stale = stats.filter(s => nowMs - s.mtimeMs > ttlMs).map(s => s.name);
        const overflow = stats
            .filter(s => nowMs - s.mtimeMs <= ttlMs)
            .sort((a, b) => a.mtimeMs - b.mtimeMs)
            .slice(0, Math.max(0, stats.length - stale.length - maxFiles))
            .map(s => s.name);
        for (const name of [...stale, ...overflow]) {
            await fs.rm(path.join(dir, name), { force: true }).catch(() => {});
        }
    }
}

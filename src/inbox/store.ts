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
const META_FILE = 'meta.json';

export interface InboxStoreOptions {
    /** Acked retention window in ms (default 24h) */
    ackedTtlMs?: number;
    /** Max acked files retained per agent (default 200) */
    ackedMaxFiles?: number;
    /** Lease expiry for drained-but-unacked messages (default ~10 min, must
     * exceed normal turn duration). Expired leases redeliver on the next drain. */
    leaseTtlMs?: number;
    /** Age past which undrained inbox mail is quarantined to `stale/` (default 30d) */
    inboxTtlMs?: number;
    /** Age past which quarantined mail is deleted (default 90d) */
    staleTtlMs?: number;
    /** Minimum interval between retention sweeps per agent (default 1h; 0 = every drain) */
    gcSweepIntervalMs?: number;
}

/** Undrained inbox mail is quarantined to `stale/` past this age */
const DEFAULT_INBOX_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Minimum interval between retention sweeps for one agent */
const GC_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
/** Marker holding the last sweep time */
const GC_STAMP_FILE = '.gc-stale';
/** Quarantined mail is deleted past this age */
const DEFAULT_STALE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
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
        private readonly rootPath: string,
        private readonly options: InboxStoreOptions = {}
    ) {}

    /** Absolute state root this store writes under (forward to children, tests) */
    get rootDir(): string {
        return this.rootPath;
    }

    private agentDir(key: string): string {
        return path.join(this.rootPath, sanitizeInboxKey(key));
    }

    /** Absolute path of an agent's inbox directory (for watchers) */
    inboxDirFor(key: string): string {
        return this.inboxDir(key);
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

    private staleDir(key: string): string {
        return path.join(this.agentDir(key), 'stale');
    }

    private claimsDir(key: string): string {
        return path.join(this.agentDir(key), 'claims');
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
        await fs.mkdir(this.claimsDir(key), { recursive: true });
        await fs.mkdir(this.staleDir(key), { recursive: true });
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
            entries = await fs.readdir(this.rootPath);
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

    /**
     * Next sequence candidate: one past the highest retained claim. Claim files
     * are the sequence ledger — never released, so an earlier sender can never
     * hand a lower number back to a later one. Claims are GC'd only once their
     * message is acked (see gcAcked), so numbers are never reused while their
     * message still exists.
     */
    private async nextSeq(key: string): Promise<number> {
        let entries: string[];
        try {
            entries = await fs.readdir(this.claimsDir(key));
        } catch {
            return 1;
        }
        let highest = 0;
        for (const entry of entries) {
            const match = /^claim-(\d+)$/.exec(entry);
            if (match) highest = Math.max(highest, Number.parseInt(match[1]!, 10));
        }
        return highest + 1;
    }

    /**
     * Append a message to an agent's inbox. Seq numbers come from retained
     * claim files (`claim-<n>`, O_EXCL): concurrent senders race on the claim
     * and colliders retry with the next number. Claims are kept as the sequence
     * ledger (released claims would let a stale hint reissue a used number),
     * and are GC'd only after their message is acked. A crash between claim and
     * write can only strand a claim, never lose mail.
     */
    async send(to: string, partial: OutgoingInboxMessage): Promise<InboxMessage> {
        // Sanitise once, so the recorded `to` matches the directory the message
        // is written to (a raw key that sanitises differently would otherwise
        // disagree with its own mailbox).
        const toKey = sanitizeInboxKey(to);
        await this.ensureInbox(toKey);
        const message: InboxMessage = {
            id: randomUUID(),
            seq: 0,
            to: toKey,
            at: new Date().toISOString(),
            ...partial,
        };
        const inboxDir = this.inboxDir(toKey);
        let seq = await this.nextSeq(toKey);
        for (;;) {
            message.seq = seq;
            const claimPath = path.join(this.claimsDir(toKey), `claim-${seq}`);
            try {
                await fs.writeFile(claimPath, '', { flag: 'wx' });
            } catch (error: unknown) {
                if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
                    seq += 1;
                    continue;
                }
                throw error;
            }
            // The claim stays: it is this message's sequence reservation.
            const file = path.join(inboxDir, this.messageFileName(message));
            await fs.writeFile(file, JSON.stringify(message, null, 2), 'utf8');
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
        await this.gcStaleInbox(key);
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
            // Never resurrect a purged mailbox: a receipt is advisory, and
            // recreating a closed agent's directory (plus a claim) leaves
            // residue that undoes the close purge. A live participant has an
            // inbox (ensureCoAgentInbox / spawn), so this only drops receipts
            // for senders that are no longer participants.
            if (!(await this.hasInbox(fromKey))) continue;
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

    /**
     * Move all undrained mail aside as stale, retaining it for inspection.
     * Used when the user explicitly starts a fresh session: mail queued for a
     * previous task should neither be injected nor silently deleted.
     * Returns the number of messages quarantined.
     */
    async quarantineInbox(key: string): Promise<number> {
        const inboxDir = this.inboxDir(key);
        let entries: string[];
        try {
            entries = await fs.readdir(inboxDir);
        } catch {
            return 0;
        }
        const staleDir = this.staleDir(key);
        await fs.mkdir(staleDir, { recursive: true });
        let moved = 0;
        for (const entry of entries) {
            if (!entry.endsWith('.json')) continue;
            try {
                await fs.rename(path.join(inboxDir, entry), path.join(staleDir, entry));
                moved += 1;
            } catch {
                // Raced with a drain
            }
        }
        return moved;
    }

    /**
     * Bounded retention for mail nobody drained: inbox mail past inboxTtlMs is
     * moved to `stale/`, and stale mail past staleTtlMs is deleted. Leased mail
     * is never touched here — it belongs to an in-flight delivery.
     */
    private async gcStaleInbox(key: string): Promise<void> {
        const nowMs = Date.now();
        // Sweeping stats every retained file, so run it rarely rather than on
        // every drain: one marker file per agent holds the last sweep time.
        const sweepIntervalMs = this.options.gcSweepIntervalMs ?? GC_SWEEP_INTERVAL_MS;
        const stampPath = path.join(this.agentDir(key), GC_STAMP_FILE);
        try {
            const stamp = Number.parseInt(await fs.readFile(stampPath, 'utf8'), 10);
            if (Number.isFinite(stamp) && nowMs - stamp < sweepIntervalMs) return;
        } catch {
            // No stamp yet: sweep
        }
        await fs.writeFile(stampPath, String(nowMs), 'utf8').catch(() => {});
        const inboxTtlMs = this.options.inboxTtlMs ?? DEFAULT_INBOX_TTL_MS;
        const staleTtlMs = this.options.staleTtlMs ?? DEFAULT_STALE_TTL_MS;
        const inboxDir = this.inboxDir(key);
        const staleDir = this.staleDir(key);
        let inboxEntries: string[];
        try {
            inboxEntries = await fs.readdir(inboxDir);
        } catch {
            return;
        }
        for (const entry of inboxEntries) {
            if (!entry.endsWith('.json')) continue;
            const source = path.join(inboxDir, entry);
            try {
                const stat = await fs.stat(source);
                if (nowMs - stat.mtimeMs <= inboxTtlMs) continue;
                await fs.mkdir(staleDir, { recursive: true });
                await fs.rename(source, path.join(staleDir, entry));
            } catch {
                // Raced with a drain or another GC
            }
        }
        let staleEntries: string[];
        try {
            staleEntries = await fs.readdir(staleDir);
        } catch {
            return;
        }
        for (const entry of staleEntries) {
            if (!entry.endsWith('.json')) continue;
            const target = path.join(staleDir, entry);
            try {
                const stat = await fs.stat(target);
                if (nowMs - stat.mtimeMs > staleTtlMs) await fs.rm(target, { force: true });
            } catch {
                // Raced with another GC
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
        await this.gcClaims(key, ttlMs);
    }

    /**
     * Release sequence reservations whose message no longer exists anywhere.
     * Live claims (message still in inbox/leased/acked) are never touched, so
     * numbers cannot be reissued while their message is still around.
     */
    private async gcClaims(key: string, ttlMs: number): Promise<void> {
        const liveSeqs = new Set<number>();
        for (const dir of [this.inboxDir(key), this.leasedDir(key), this.ackedDir(key)]) {
            let entries: string[];
            try {
                entries = await fs.readdir(dir);
            } catch {
                continue;
            }
            for (const entry of entries) {
                const match = /^(\d+)-.*\.json$/.exec(entry);
                if (match) liveSeqs.add(Number.parseInt(match[1]!, 10));
            }
        }
        const claimsDir = this.claimsDir(key);
        let claims: string[];
        try {
            claims = await fs.readdir(claimsDir);
        } catch {
            return;
        }
        const nowMs = Date.now();
        for (const entry of claims) {
            const match = /^claim-(\d+)$/.exec(entry);
            if (!match) continue;
            const seq = Number.parseInt(match[1]!, 10);
            if (liveSeqs.has(seq)) continue;
            const claimPath = path.join(claimsDir, entry);
            try {
                const stat = await fs.stat(claimPath);
                // Grace period: a claim is briefly message-less during send()
                if (nowMs - stat.mtimeMs <= ttlMs) continue;
                await fs.rm(claimPath, { force: true });
            } catch {
                // Raced with another GC
            }
        }
    }
}

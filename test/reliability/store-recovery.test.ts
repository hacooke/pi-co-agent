/**
 * Reliability: inbox recovery after crashes, duplicate acks, poison files and
 * purges. Leases are expired by backdating file mtimes, so nothing here waits
 * on wall-clock time.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { InboxStore } from 'pi-co-agent/inbox/index.js';

const TARGET = 'co-agent-target';
const LEASE_TTL_MS = 30;

/** Backdate every file in `dir` well beyond the lease TTL */
async function expireFiles(dir: string): Promise<void> {
    const expiredAt = new Date(Date.now() - 60 * 60 * 1000);
    for (const file of await fs.readdir(dir)) {
        await fs.utimes(path.join(dir, file), expiredAt, expiredAt);
    }
}

describe('crash recovery of leased messages', () => {
    let rootDir: string;
    let store: InboxStore;

    beforeEach(async () => {
        rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reliability-crash-'));
        store = new InboxStore(rootDir, { leaseTtlMs: LEASE_TTL_MS });
    });

    afterEach(async () => {
        await fs.rm(rootDir, { recursive: true, force: true });
    });

    it('redelivers an expired lease exactly once to a restarted store', async () => {
        await store.send(TARGET, { from: 'parent', type: 'task', body: 'first' });
        await store.send(TARGET, { from: 'parent', type: 'task', body: 'second' });
        const consumerBatch = await store.drain(TARGET);
        expect(consumerBatch.map(m => m.body)).toEqual(['first', 'second']);

        // Process restart: a new store on the same root sees the leases as taken.
        const restarted = new InboxStore(rootDir, { leaseTtlMs: LEASE_TTL_MS });
        expect(await restarted.drain(TARGET)).toEqual([]);

        // The crashed consumer never acked: the leases age out and come back.
        await expireFiles(path.join(rootDir, TARGET, 'leased'));
        const redelivered = await restarted.drain(TARGET);
        expect(redelivered.map(m => m.body).sort()).toEqual(['first', 'second']);
        expect(new Set(redelivered.map(m => m.id)).size).toBe(2);

        // The reclaim starts a fresh lease: no immediate second redelivery.
        expect(await restarted.drain(TARGET)).toEqual([]);
    });

    it('does not reclaim a lease whose message waited longer than the lease TTL', async () => {
        await store.send(TARGET, { from: 'parent', type: 'task', body: 'waited' });
        // The message sat undelivered in inbox/ far longer than the lease TTL.
        await expireFiles(path.join(rootDir, TARGET, 'inbox'));

        const first = await store.drain(TARGET);
        expect(first.map(m => m.body)).toEqual(['waited']);
        // Lease expiry is measured from the lease, not from the sender's write.
        expect(await store.drain(TARGET)).toEqual([]);
        expect(await fs.readdir(path.join(rootDir, TARGET, 'leased'))).toHaveLength(1);
    });
});

describe('ack idempotency', () => {
    let rootDir: string;
    let store: InboxStore;

    beforeEach(async () => {
        rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reliability-ack-'));
        store = new InboxStore(rootDir);
    });

    afterEach(async () => {
        await fs.rm(rootDir, { recursive: true, force: true });
    });

    it('acks the same ids twice without throwing, redelivering or duplicating receipts', async () => {
        await store.ensureInbox('inbox-t-parent');
        const sent = await store.send(TARGET, {
            from: 't-parent',
            fromKey: 'inbox-t-parent',
            type: 'task',
            body: 'do the work',
        });
        const batch = await store.drain(TARGET);
        const ids = batch.map(m => m.id);

        await store.ack(TARGET, ids);
        await expect(store.ack(TARGET, ids)).resolves.toBeUndefined();
        // Unknown ids are ignored as well.
        await expect(store.ack(TARGET, ['no-such-message'])).resolves.toBeUndefined();

        expect(await store.drain(TARGET)).toEqual([]);
        expect(await fs.readdir(path.join(rootDir, TARGET, 'acked'))).toHaveLength(1);

        const receipts = await store.drain('inbox-t-parent');
        expect(receipts).toHaveLength(1);
        expect(receipts[0]!.type).toBe('control');
        expect(receipts[0]!.replyTo).toBe(sent.id);
        expect(receipts[0]!.body).toBe('acked');
    });
});

describe('malformed messages', () => {
    let rootDir: string;
    let store: InboxStore;

    beforeEach(async () => {
        rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reliability-poison-'));
        store = new InboxStore(rootDir, { leaseTtlMs: LEASE_TTL_MS });
    });

    afterEach(async () => {
        await fs.rm(rootDir, { recursive: true, force: true });
    });

    it('skips unparseable and structurally invalid files while still delivering the valid batch', async () => {
        await store.send(TARGET, { from: 'parent', type: 'steer', body: 'one' });
        await store.send(TARGET, { from: 'parent', type: 'steer', body: 'two' });
        await store.send(TARGET, { from: 'parent', type: 'steer', body: 'three' });
        const inboxDir = path.join(rootDir, TARGET, 'inbox');
        await fs.writeFile(path.join(inboxDir, '000000000098-unparseable.json'), '{not json');
        // Parses as JSON but fails the message shape check.
        await fs.writeFile(
            path.join(inboxDir, '000000000099-incomplete.json'),
            JSON.stringify({ id: 7, body: 'no envelope' })
        );

        const drained = await store.drain(TARGET);
        expect(drained.map(m => m.body)).toEqual(['one', 'two', 'three']);
        expect(drained.map(m => m.seq)).toEqual([1, 2, 3]);

        // Poison is parked in leased/, never handed to a consumer.
        const leased = await fs.readdir(path.join(rootDir, TARGET, 'leased'));
        expect(leased).toContain('000000000098-unparseable.json');
        expect(leased).toContain('000000000099-incomplete.json');

        // Expiring the lease re-reads every leased file; the valid ones come
        // back, the poison is still withheld.
        await expireFiles(path.join(rootDir, TARGET, 'leased'));
        const redelivered = await store.drain(TARGET);
        expect(redelivered.map(m => m.body)).toEqual(['one', 'two', 'three']);
        expect(await fs.readdir(path.join(rootDir, TARGET, 'leased'))).toEqual(
            expect.arrayContaining([
                '000000000098-unparseable.json',
                '000000000099-incomplete.json',
            ])
        );
    });
});

describe('purge then reuse', () => {
    let rootDir: string;
    let store: InboxStore;

    beforeEach(async () => {
        rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reliability-purge-'));
        store = new InboxStore(rootDir);
    });

    afterEach(async () => {
        await fs.rm(rootDir, { recursive: true, force: true });
    });

    it('recreates a working inbox with no residue from the purged state', async () => {
        await store.send(TARGET, { from: 'parent', type: 'steer', body: 'before purge' });
        const consumed = await store.drain(TARGET);
        await store.ack(
            TARGET,
            consumed.map(m => m.id)
        );
        await store.purge(TARGET);
        expect(await store.hasInbox(TARGET)).toBe(false);

        // Sending to a purged key recreates the inbox (send ensures it).
        const afterPurge = await store.send(TARGET, {
            from: 'parent',
            type: 'steer',
            body: 'after purge',
        });
        expect(await store.hasInbox(TARGET)).toBe(true);
        // The sequence counter lived in the purged directory, so numbering restarts.
        expect(afterPurge.seq).toBe(1);

        const drained = await store.drain(TARGET);
        expect(drained.map(m => m.body)).toEqual(['after purge']);
        await store.ack(
            TARGET,
            drained.map(m => m.id)
        );

        // State stays coherent: the recreated inbox keeps working with no
        // residue from the purged messages.
        const next = await store.send(TARGET, { from: 'parent', type: 'steer', body: 'next' });
        expect(next.seq).toBe(2);
        expect((await store.drain(TARGET)).map(m => m.body)).toEqual(['next']);
        // Only the post-purge messages were ever acked; the purged ones are gone.
        expect(await fs.readdir(path.join(rootDir, TARGET, 'acked'))).toHaveLength(1);
    });
});

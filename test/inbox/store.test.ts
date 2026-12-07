/**
 * Tests for the durable inbox store: sequencing, atomic consume-on-drain,
 * concurrency safety, retention, and purge.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { InboxStore, sanitizeInboxKey, formatInboxMessages } from 'pi-co-agent/inbox/index.js';

describe('InboxStore', () => {
    let rootDir: string;
    let store: InboxStore;

    beforeEach(async () => {
        rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'co-agent-inbox-'));
        store = new InboxStore(rootDir);
    });

    function send(to: string, body: string, from = 'parent-addr') {
        return store.send(to, { from, type: 'steer', body });
    }

    it('send creates inbox dirs, writes one file per message, assigns increasing seq', async () => {
        const first = await send('agent-a', 'one');
        const second = await send('agent-a', 'two');

        expect(first.seq).toBe(1);
        expect(second.seq).toBe(2);
        expect(second.to).toBe('agent-a');
        expect(second.id).not.toBe(first.id);

        const files = await fs.readdir(path.join(rootDir, 'agent-a', 'inbox'));
        expect(files).toHaveLength(2);
        expect(files.sort()).toEqual(
            [
                `${String(1).padStart(12, '0')}-${first.id}.json`,
                `${String(2).padStart(12, '0')}-${second.id}.json`,
            ].sort()
        );
    });

    it('hasInbox is false before registration and true after', async () => {
        expect(await store.hasInbox('agent-b')).toBe(false);
        await store.ensureInbox('agent-b');
        expect(await store.hasInbox('agent-b')).toBe(true);
    });

    it('drain leases messages; ack moves them to acked; unacked leases redeliver', async () => {
        await send('agent-c', 'first');
        await send('agent-c', 'second');
        await send('agent-c', 'third');

        const drained = await store.drain('agent-c');
        expect(drained.map(m => m.body)).toEqual(['first', 'second', 'third']);
        expect(drained.map(m => m.seq)).toEqual([1, 2, 3]);

        // Leased, not acked: still pending until ack
        expect(await store.pendingCount('agent-c')).toBe(0);
        const leased = await fs.readdir(path.join(rootDir, 'agent-c', 'leased'));
        expect(leased).toHaveLength(3);

        // Ack one: only that one moves to acked
        await store.ack('agent-c', [drained[0]!.id]);
        expect((await fs.readdir(path.join(rootDir, 'agent-c', 'acked'))).length).toBe(1);
        expect((await fs.readdir(path.join(rootDir, 'agent-c', 'leased'))).length).toBe(2);

        // Unacked leases redeliver on the next drain (TTL backdated via utimes)
        const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
        for (const file of await fs.readdir(path.join(rootDir, 'agent-c', 'leased'))) {
            await fs.utimes(path.join(rootDir, 'agent-c', 'leased', file), old, old);
        }
        const redelivered = await store.drain('agent-c');
        expect(redelivered.map(m => m.body).sort()).toEqual(['second', 'third']);

        // Ack everything: drained batch is fully consumed
        await store.ack(
            'agent-c',
            redelivered.map(m => m.id)
        );
        expect(await store.drain('agent-c')).toEqual([]);
        expect((await fs.readdir(path.join(rootDir, 'agent-c', 'acked'))).length).toBe(3);
    });

    it('concurrent sends never collide on seq (O_EXCL retry)', async () => {
        await Promise.all(Array.from({ length: 20 }, (_, i) => send('agent-d', `msg-${i}`)));
        const drained = await store.drain('agent-d');
        const seqs = drained.map(m => m.seq).sort((a, b) => a - b);
        expect(seqs).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
        expect(new Set(drained.map(m => m.body)).size).toBe(20);
    });

    it('concurrent drains never double-take', async () => {
        await send('agent-e', 'only');
        const [first, second] = await Promise.all([store.drain('agent-e'), store.drain('agent-e')]);
        const delivered = [...first, ...second];
        expect(delivered.map(m => m.body)).toEqual(['only']);
    });

    it('malformed files are moved aside and skipped', async () => {
        await send('agent-f', 'valid');
        await fs.writeFile(
            path.join(rootDir, 'agent-f', 'inbox', 'broken.json'),
            'not json at all'
        );
        const drained = await store.drain('agent-f');
        expect(drained.map(m => m.body)).toEqual(['valid']);
        const leased = await fs.readdir(path.join(rootDir, 'agent-f', 'leased'));
        expect(leased).toContain('broken.json');
    });

    it('purge removes all inbox state for an agent', async () => {
        await send('agent-g', 'pending');
        const batch = await store.drain('agent-g');
        await store.ack(
            'agent-g',
            batch.map(m => m.id)
        );
        await store.purge('agent-g');
        expect(await store.hasInbox('agent-g')).toBe(false);
        try {
            await fs.access(path.join(rootDir, 'agent-g'));
            throw new Error('agent dir should be gone');
        } catch (error: unknown) {
            expect((error as NodeJS.ErrnoException).code).toBe('ENOENT');
        }
    });

    it('acked GC drops stale files beyond the TTL', async () => {
        const ttlStore = new InboxStore(rootDir, { ackedTtlMs: 60_000, ackedMaxFiles: 100 });
        await ttlStore.send('agent-h', { from: 'p', type: 'steer', body: 'one' });
        const batch1 = await ttlStore.drain('agent-h');
        await ttlStore.ack(
            'agent-h',
            batch1.map(m => m.id)
        );
        // Backdate the acked file so it is stale on the next GC
        const ackedDir = path.join(rootDir, 'agent-h', 'acked');
        const ackedFiles = await fs.readdir(ackedDir);
        expect(ackedFiles).toHaveLength(1);
        const old = new Date(Date.now() - 24 * 60 * 60 * 1000);
        await fs.utimes(path.join(ackedDir, ackedFiles[0]!), old, old);

        await ttlStore.send('agent-h', { from: 'p', type: 'steer', body: 'two' });
        const batch2 = await ttlStore.drain('agent-h');
        await ttlStore.ack(
            'agent-h',
            batch2.map(m => m.id)
        );
        const acked = await fs.readdir(ackedDir);
        expect(acked).toHaveLength(1); // stale 'one' gone, fresh 'two' kept
    });

    it("acked messages generate read receipts to the sender's fromKey", async () => {
        // A receipt target must be a registered participant (no resurrection)
        await store.ensureInbox('inbox-parent');
        const sent = await store.send('agent-i', {
            from: 'parent-addr',
            fromKey: 'inbox-parent',
            type: 'task',
            body: 'do the thing',
        });
        const batch = await store.drain('agent-i');
        expect(batch).toHaveLength(1);

        // Before ack: no receipt
        expect(await store.drain('inbox-parent')).toEqual([]);

        await store.ack(
            'agent-i',
            batch.map(m => m.id)
        );

        // Receipt landed in the sender's inbox, control-type, replyTo set
        const receipts = await store.drain('inbox-parent');
        expect(receipts).toHaveLength(1);
        expect(receipts[0]!.type).toBe('control');
        expect(receipts[0]!.replyTo).toBe(sent.id);
        expect(receipts[0]!.from).toBe('agent-i');
        expect(receipts[0]!.body).toBe('acked');
    });

    it('control messages and fromKey-less messages never generate receipts', async () => {
        const control = await store.send('agent-j', {
            from: 'somewhere',
            fromKey: 'inbox-somewhere',
            type: 'control',
            body: 'acked',
        });
        const noKey = await store.send('agent-j', {
            from: 'external',
            type: 'task',
            body: 'no receipt target',
        });
        const batch = await store.drain('agent-j');
        await store.ack(
            'agent-j',
            batch.map(m => m.id)
        );

        expect(await store.drain('inbox-somewhere')).toEqual([]);
        expect(control.type).toBe('control');
        expect(noKey.fromKey).toBeUndefined();
    });

    it('sanitizeInboxKey rejects empty/path-like keys and strips unsafe chars', () => {
        expect(sanitizeInboxKey('co-agent-dev')).toBe('co-agent-dev');
        expect(sanitizeInboxKey('weird name/..')).toBe('weird-name-..');
        expect(() => sanitizeInboxKey('')).toThrow();
        expect(() => sanitizeInboxKey('.')).toThrow();
        expect(() => sanitizeInboxKey('..')).toThrow();
    });

    it('formatInboxMessages renders one header per message', () => {
        const sentAt = '2026-01-01T00:00:00Z';
        const nowMs = Date.parse(sentAt) + 1000;
        const text = formatInboxMessages(
            [
                {
                    id: 'id-1',
                    seq: 3,
                    from: 'parent',
                    to: 'me',
                    at: sentAt,
                    type: 'report',
                    taskId: 't-9',
                    body: 'Done.',
                },
            ],
            { nowMs }
        );
        expect(text).toContain('[co-agent-mail #3 report from=parent task=t-9]');
        expect(text).toContain('Done.');
    });

    it('formatInboxMessages marks mail queued before the session and stale mail age', () => {
        const sentAt = '2026-01-01T00:00:00Z';
        const nowMs = Date.parse(sentAt) + 3 * 24 * 60 * 60 * 1000; // 3 days later
        const base = {
            id: 'id-1',
            seq: 1,
            from: 'parent',
            to: 'me',
            at: sentAt,
            type: 'steer' as const,
            body: 'Old news.',
        };

        const predates = formatInboxMessages([base], { nowMs, sessionStartedAt: nowMs - 1000 });
        expect(predates).toContain('queued=3d before this session');

        const sameSession = formatInboxMessages([base], {
            nowMs,
            sessionStartedAt: Date.parse(sentAt) - 1000,
        });
        expect(sameSession).toContain('queued=3d');
        expect(sameSession).not.toContain('before this session');

        const fresh = formatInboxMessages([base], { nowMs: Date.parse(sentAt) + 60_000 });
        expect(fresh).not.toContain('queued=');
    });
});

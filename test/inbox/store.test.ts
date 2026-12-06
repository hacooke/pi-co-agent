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

    it('drain returns messages in seq order and consumes them', async () => {
        await send('agent-c', 'first');
        await send('agent-c', 'second');
        await send('agent-c', 'third');

        const drained = await store.drain('agent-c');
        expect(drained.map(m => m.body)).toEqual(['first', 'second', 'third']);
        expect(drained.map(m => m.seq)).toEqual([1, 2, 3]);

        expect(await store.pendingCount('agent-c')).toBe(0);
        const acked = await fs.readdir(path.join(rootDir, 'agent-c', 'acked'));
        expect(acked).toHaveLength(3);
        expect(await store.drain('agent-c')).toEqual([]);
    });

    it('concurrent sends never collide on seq (O_EXCL retry)', async () => {
        await Promise.all(Array.from({ length: 20 }, (_, i) => send('agent-d', `msg-${i}`)));
        const drained = await store.drain('agent-d');
        const seqs = drained.map(m => m.seq).sort((a, b) => a - b);
        expect(seqs).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
        expect(new Set(drained.map(m => m.body)).size).toBe(20);
    });

    it('concurrent drains never double-deliver', async () => {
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
        const acked = await fs.readdir(path.join(rootDir, 'agent-f', 'acked'));
        expect(acked).toContain('broken.json');
    });

    it('purge removes all inbox state for an agent', async () => {
        await send('agent-g', 'pending');
        await store.drain('agent-g');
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
        await ttlStore.drain('agent-h');
        // Backdate the acked file so it is stale on the next GC
        const ackedDir = path.join(rootDir, 'agent-h', 'acked');
        const ackedFiles = await fs.readdir(ackedDir);
        expect(ackedFiles).toHaveLength(1);
        const old = new Date(Date.now() - 24 * 60 * 60 * 1000);
        await fs.utimes(path.join(ackedDir, ackedFiles[0]!), old, old);

        await ttlStore.send('agent-h', { from: 'p', type: 'steer', body: 'two' });
        await ttlStore.drain('agent-h');
        const acked = await fs.readdir(ackedDir);
        expect(acked).toHaveLength(1); // stale 'one' gone, fresh 'two' kept
    });

    it('sanitizeInboxKey rejects empty/path-like keys and strips unsafe chars', () => {
        expect(sanitizeInboxKey('co-agent-dev')).toBe('co-agent-dev');
        expect(sanitizeInboxKey('weird name/..')).toBe('weird-name-..');
        expect(() => sanitizeInboxKey('')).toThrow();
        expect(() => sanitizeInboxKey('.')).toThrow();
        expect(() => sanitizeInboxKey('..')).toThrow();
    });

    it('formatInboxMessages renders one header per message', () => {
        const text = formatInboxMessages([
            {
                id: 'id-1',
                seq: 3,
                from: 'parent',
                to: 'me',
                at: '2026-01-01T00:00:00Z',
                type: 'report',
                taskId: 't-9',
                body: 'Done.',
            },
        ]);
        expect(text).toContain('[co-agent-mail #3 report from=parent task=t-9]');
        expect(text).toContain('Done.');
    });
});

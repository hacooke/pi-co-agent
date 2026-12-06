import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { InboxStore } from 'pi-co-agent/inbox/store.js';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('inbox retention and quarantine', () => {
    let rootDir: string;

    beforeEach(async () => {
        rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reliability-retention-'));
    });

    afterEach(async () => {
        await fs.rm(rootDir, { recursive: true, force: true });
    });

    it('quarantineInbox moves undrained mail to stale/ and keeps it readable', async () => {
        const store = new InboxStore(rootDir);
        await store.send('agent-a', { from: 'parent', type: 'steer', body: 'old task' });
        await store.send('agent-a', { from: 'parent', type: 'report', body: 'old report' });

        expect(await store.quarantineInbox('agent-a')).toBe(2);

        // Nothing left to deliver
        expect(await store.drain('agent-a')).toEqual([]);
        expect(await store.pendingCount('agent-a')).toBe(0);

        // Retained for inspection
        const stale = await fs.readdir(path.join(rootDir, 'agent-a', 'stale'));
        expect(stale.filter(name => name.endsWith('.json'))).toHaveLength(2);
    });

    it('new mail after quarantine is delivered normally', async () => {
        const store = new InboxStore(rootDir);
        await store.send('agent-a', { from: 'parent', type: 'steer', body: 'old' });
        await store.quarantineInbox('agent-a');
        await store.send('agent-a', { from: 'parent', type: 'steer', body: 'new' });

        const delivered = await store.drain('agent-a');
        expect(delivered.map(message => message.body)).toEqual(['new']);
    });

    it('undrained mail older than the inbox TTL is quarantined, not delivered', async () => {
        const store = new InboxStore(rootDir, { inboxTtlMs: 30 * DAY_MS });
        const sent = await store.send('agent-a', {
            from: 'parent',
            type: 'steer',
            body: 'ancient',
        });
        const inboxFile = path.join(
            rootDir,
            'agent-a',
            'inbox',
            `${String(sent.seq).padStart(12, '0')}-${sent.id}.json`
        );
        const old = new Date(Date.now() - 31 * DAY_MS);
        await fs.utimes(inboxFile, old, old);

        expect(await store.drain('agent-a')).toEqual([]);
        const stale = await fs.readdir(path.join(rootDir, 'agent-a', 'stale'));
        expect(stale.filter(name => name.endsWith('.json'))).toHaveLength(1);
    });

    it('recent undrained mail is delivered', async () => {
        const store = new InboxStore(rootDir, { inboxTtlMs: 30 * DAY_MS });
        await store.send('agent-a', { from: 'parent', type: 'steer', body: 'fresh' });

        const delivered = await store.drain('agent-a');
        expect(delivered.map(message => message.body)).toEqual(['fresh']);
    });

    it('quarantined mail older than the stale TTL is deleted', async () => {
        const store = new InboxStore(rootDir, {
            inboxTtlMs: 30 * DAY_MS,
            staleTtlMs: 90 * DAY_MS,
            gcSweepIntervalMs: 0,
        });
        const sent = await store.send('agent-a', {
            from: 'parent',
            type: 'steer',
            body: 'ancient',
        });
        const inboxFile = path.join(
            rootDir,
            'agent-a',
            'inbox',
            `${String(sent.seq).padStart(12, '0')}-${sent.id}.json`
        );
        const veryOld = new Date(Date.now() - 31 * DAY_MS);
        await fs.utimes(inboxFile, veryOld, veryOld);

        expect(await store.drain('agent-a')).toEqual([]);

        // Age it past the stale TTL, then trigger GC with another drain
        const staleDir = path.join(rootDir, 'agent-a', 'stale');
        for (const name of await fs.readdir(staleDir)) {
            const target = path.join(staleDir, name);
            const ancient = new Date(Date.now() - 91 * DAY_MS);
            await fs.utimes(target, ancient, ancient);
        }
        await store.drain('agent-a');
        expect(await fs.readdir(staleDir)).toEqual([]);
    });
});

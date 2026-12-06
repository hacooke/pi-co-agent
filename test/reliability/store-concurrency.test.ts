/**
 * Reliability: concurrent producers and consumers on the durable inbox plane.
 *
 * Every test drives real filesystem state under a temp root and asserts
 * delivery invariants only: nothing lost, nothing delivered twice, identities
 * never reused, per-sender order kept. No backend process, no timers, no
 * network.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { InboxStore } from 'pi-co-agent/inbox/index.js';
import {
    ackCoAgentMail,
    collectMailForInjection,
    initCoAgentApi,
    type ApiOpts,
} from 'pi-co-agent/api.js';
import { HerdrBackend } from 'pi-co-agent/backends/herdr/index.js';
import type { CommandExecutor } from 'pi-co-agent/backends/command-executor.js';

const SENDERS = 5;
const MESSAGES_PER_SENDER = 10;
const TARGET = 'co-agent-target';

interface SentMessage {
    from: string;
    body: string;
    id: string;
    seq: number;
}

/** Each sender awaits its sends in order; the senders overlap each other */
async function sendFromSenders(
    store: InboxStore,
    to: string,
    senders: number,
    perSender: number
): Promise<SentMessage[]> {
    const sent: SentMessage[] = [];
    await Promise.all(
        Array.from({ length: senders }, async (_unused, senderIndex) => {
            const from = `sender-${senderIndex}`;
            for (let index = 0; index < perSender; index++) {
                const message = await store.send(to, {
                    from,
                    type: 'steer',
                    body: `${from}-${index}`,
                });
                sent.push({ from, body: message.body, id: message.id, seq: message.seq });
            }
        })
    );
    return sent;
}

/** Violations of the `seq` contract: unique across the store, increasing per sender */
function sequenceProblems(sent: SentMessage[]): string[] {
    const problems: string[] = [];
    const seqs = sent.map(message => message.seq);
    const distinct = new Set(seqs);
    if (distinct.size !== seqs.length) {
        problems.push(`reissued ${seqs.length - distinct.size} of ${seqs.length} sequence numbers`);
    }
    const bySender = new Map<string, number[]>();
    for (const message of sent) {
        bySender.set(message.from, [...(bySender.get(message.from) ?? []), message.seq]);
    }
    for (const [from, senderSeqs] of bySender) {
        for (let index = 1; index < senderSeqs.length; index++) {
            if (senderSeqs[index]! <= senderSeqs[index - 1]!) {
                problems.push(
                    `${from}: seq ${senderSeqs[index]} issued after seq ${senderSeqs[index - 1]}`
                );
                break;
            }
        }
    }
    return problems;
}

describe('concurrent sends by multiple senders', () => {
    let rootDir: string;
    let store: InboxStore;

    beforeEach(async () => {
        rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reliability-sends-'));
        store = new InboxStore(rootDir);
    });

    afterEach(async () => {
        await fs.rm(rootDir, { recursive: true, force: true });
    });

    it('delivers 50 concurrently sent messages exactly once with unique ids', async () => {
        const sent = await sendFromSenders(store, TARGET, SENDERS, MESSAGES_PER_SENDER);

        const drained = await store.drain(TARGET);

        expect(sent).toHaveLength(SENDERS * MESSAGES_PER_SENDER);
        expect(drained).toHaveLength(sent.length);
        expect(drained.map(m => m.body).sort()).toEqual(sent.map(m => m.body).sort());
        expect(new Set(drained.map(m => m.id)).size).toBe(sent.length);
        expect(new Set(drained.map(m => m.id))).toEqual(new Set(sent.map(m => m.id)));
    });

    // KNOWN BUG: `send` writes the `.seq` hint with its own sequence after
    // releasing the claim, so a sender that started earlier can overwrite a
    // higher hint with a lower one. The next sender reads that low hint and
    // re-issues a sequence whose claim is already free, leaving two messages
    // with the same `seq` and later messages ordered before earlier ones from
    // the same sender. Claims are retained as the sequence ledger, so a
    // released claim can never hand a used number to a later sender.
    it('assigns unique sequence numbers that follow per-sender send order', async () => {
        const rounds = 20;
        const problems: string[] = [];
        for (let round = 0; round < rounds; round++) {
            const roundRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'reliability-seq-'));
            try {
                const roundStore = new InboxStore(roundRoot);
                const sent = await sendFromSenders(
                    roundStore,
                    TARGET,
                    SENDERS,
                    MESSAGES_PER_SENDER
                );
                problems.push(
                    ...sequenceProblems(sent).map(problem => `round ${round}: ${problem}`)
                );
            } finally {
                await fs.rm(roundRoot, { recursive: true, force: true });
            }
        }
        expect(problems).toEqual([]);
    });
});

describe('concurrent drains of one inbox', () => {
    let rootDir: string;
    let store: InboxStore;

    beforeEach(async () => {
        rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reliability-drains-'));
        store = new InboxStore(rootDir);
    });

    afterEach(async () => {
        await fs.rm(rootDir, { recursive: true, force: true });
    });

    it('splits one batch between two racing drains without loss or double delivery', async () => {
        const sent = await Promise.all(
            Array.from({ length: 20 }, (_unused, index) =>
                store.send(TARGET, {
                    from: `sender-${index % 4}`,
                    type: 'steer',
                    body: `message-${index}`,
                })
            )
        );

        const [first, second] = await Promise.all([store.drain(TARGET), store.drain(TARGET)]);

        const delivered = [...first, ...second];
        expect(new Set(delivered.map(m => m.id)).size).toBe(delivered.length);
        expect(delivered).toHaveLength(sent.length);
        expect(new Set(delivered.map(m => m.id))).toEqual(new Set(sent.map(m => m.id)));
        expect(await store.pendingCount(TARGET)).toBe(0);
    });

    it('delivers every message exactly once when three drainers race 30 sends', async () => {
        const drainedIds: string[] = [];
        let sendsDone = false;

        // Each drainer polls until the sends are finished and the inbox is quiet.
        const drainUntilQuiet = async () => {
            for (;;) {
                const batch = await store.drain(TARGET);
                drainedIds.push(...batch.map(m => m.id));
                if (sendsDone && batch.length === 0) return;
            }
        };
        const drainers = Array.from({ length: 3 }, () => drainUntilQuiet());

        const sent: string[] = [];
        for (let index = 0; index < 30; index++) {
            const message = await store.send(TARGET, {
                from: `sender-${index % 5}`,
                type: 'steer',
                body: `message-${index}`,
            });
            sent.push(message.id);
        }
        sendsDone = true;
        await Promise.all(drainers);

        expect(new Set(drainedIds).size).toBe(drainedIds.length);
        expect(drainedIds).toHaveLength(sent.length);
        expect(new Set(drainedIds)).toEqual(new Set(sent));
    });
});

describe('concurrent mail injection hooks', () => {
    const originalEnv = { ...process.env };
    let stateDir: string;
    let store: InboxStore;
    let captured: string[][];

    /** Terminal lookups answer by address so self and peer keys stay distinct */
    function hookExecutor(): CommandExecutor {
        return async args => {
            captured.push(args);
            if ((args[1] ?? '') === 'get') {
                return {
                    stdout: JSON.stringify({
                        address: args[2],
                        name: args[2] === 't-peer' ? 'co-agent-peer' : '',
                        state: 'live',
                    }),
                    stderr: '',
                    exitCode: 0,
                };
            }
            return { stdout: '', stderr: '', exitCode: 0 };
        };
    }

    beforeEach(async () => {
        for (const key of Object.keys(originalEnv)) {
            if (key.startsWith('PI_CO_AGENT_') || key === 'HC_TERMINAL_ID') {
                delete process.env[key];
            }
        }
        stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reliability-hooks-'));
        process.env.PI_CO_AGENT_STATE_DIR = stateDir;
        process.env.HC_TERMINAL_ID = 't-self';
        captured = [];
        store = new InboxStore(stateDir);
        initCoAgentApi({ backend: 'herdr' });
    });

    afterEach(async () => {
        process.env = originalEnv;
        await fs.rm(stateDir, { recursive: true, force: true });
    });

    it('splits substantive mail between two racing hooks and never injects a receipt', async () => {
        const opts: ApiOpts = {
            backend: new HerdrBackend({ executor: hookExecutor() }),
            inboxStore: store,
        };
        await store.ensureInbox('inbox-t-self');
        const substantive: string[] = [];
        for (const body of ['alpha', 'beta', 'gamma']) {
            const message = await store.send('inbox-t-self', {
                from: 't-peer',
                type: 'steer',
                body,
            });
            substantive.push(message.id);
        }
        // Genuine read receipt: posted back to us when the peer acks our message.
        await store.send('co-agent-peer', {
            from: 't-self',
            fromKey: 'inbox-t-self',
            type: 'task',
            body: 'peer work',
        });
        const peerBatch = await store.drain('co-agent-peer');
        await store.ack(
            'co-agent-peer',
            peerBatch.map(m => m.id)
        );
        expect(await store.pendingCount('inbox-t-self')).toBe(4);

        // The doorbell hook and the settle hook racing in one process.
        const [first, second] = await Promise.all([
            collectMailForInjection(opts),
            collectMailForInjection(opts),
        ]);

        const injectedIds = [...(first?.messageIds ?? []), ...(second?.messageIds ?? [])];
        const injectedMail = `${first?.mail ?? ''}\n${second?.mail ?? ''}`;
        expect(new Set(injectedIds).size).toBe(injectedIds.length);
        expect(new Set(injectedIds)).toEqual(new Set(substantive));
        expect(injectedMail).not.toContain('acked');
        for (const body of ['alpha', 'beta', 'gamma']) expect(injectedMail).toContain(body);

        // Acking the injected batch retires all mail: the hooks saw a split, not a loss.
        await ackCoAgentMail(injectedIds, opts);
        expect(await collectMailForInjection(opts)).toBeUndefined();
        expect(await store.pendingCount('inbox-t-self')).toBe(0);
    });
});

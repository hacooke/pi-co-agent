/**
 * Tests for the external-participant API: durable mailboxes for processes that
 * are not backend terminals (workflow runners, services), and the child reply
 * path that routes to such a parent through its spawn record.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    initCoAgentApi,
    ensureCoAgentInbox,
    receiveCoAgentMessages,
    ackCoAgentMessages,
    sendCoAgentMessage,
    messageCoAgentParent,
    messageCoAgentTask,
    spawnCoAgentTask,
    type ApiOpts,
} from 'pi-co-agent/api.js';
import { InboxStore } from 'pi-co-agent/inbox/index.js';
import { HerdrBackend } from 'pi-co-agent/backends/herdr/index.js';
import type { CommandExecutor } from 'pi-co-agent/backends/command-executor.js';
import type { CoAgentBackend, CoAgentHandle } from 'pi-co-agent/types.js';

/** Store that hides its spawn record for the first N reads (spawn-write race) */
class LaggingMetaStore extends InboxStore {
    reads = 0;

    constructor(
        root: string,
        private readonly hideFor: number
    ) {
        super(root);
    }

    override async getMeta(key: string) {
        this.reads += 1;
        if (this.reads <= this.hideFor) return undefined;
        return super.getMeta(key);
    }
}

describe('api participants', () => {
    const originalEnv = { ...process.env };
    let stateDir: string;
    let captured: string[][];
    let store: InboxStore;
    let opts: ApiOpts;

    /** Backend with no terminal identity: an external participant process */
    function externalBackend(): CoAgentBackend {
        return {
            kind: 'external',
            getSelfTerminalId: () => undefined,
            spawn: async () => ({ ok: false, error: 'not supported' }),
            sendPrompt: async () => {
                captured.push(['sendPrompt']);
                return { ok: true, value: undefined };
            },
            read: async () => ({ ok: true, value: '' }),
            getIdentity: async (handle: CoAgentHandle) => ({ ok: true, value: handle }),
            getTerminal: async () => ({ ok: false, error: 'no terminal identity' }),
            waitFor: async () => ({ outcome: 'completed' }),
            interrupt: async () => ({ ok: true, value: undefined }),
            kill: async () => ({ ok: true, value: undefined }),
            listTerminals: async () => ({ ok: true, value: [] }),
        };
    }

    /** Herdr executor where terminals are named by address */
    function herdrExecutor(nameFor: (address: string) => string): CommandExecutor {
        return async args => {
            captured.push(args);
            const cmd = args[1] ?? '';
            if (cmd === 'get') {
                return {
                    stdout: JSON.stringify({
                        address: args[2],
                        name: nameFor(String(args[2])),
                        state: 'live',
                    }),
                    stderr: '',
                    exitCode: 0,
                };
            }
            if (cmd === 'ls') {
                return { stdout: JSON.stringify({ terminals: [] }), stderr: '', exitCode: 0 };
            }
            if (cmd === 'run') {
                return {
                    stdout: JSON.stringify({ address: 't-child-r1', agent: 'w-1' }),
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
        stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'co-agent-participants-'));
        process.env.PI_CO_AGENT_STATE_DIR = stateDir;
        captured = [];
        store = new InboxStore(stateDir);
        opts = { backend: externalBackend(), inboxStore: store };
        initCoAgentApi({ backend: 'herdr' });
    });

    afterEach(async () => {
        process.env = { ...originalEnv };
        await fs.rm(stateDir, { recursive: true, force: true });
    });

    it('ensureCoAgentInbox creates the mailbox and writes the spawn record', async () => {
        const ensured = await ensureCoAgentInbox('pi-workflows-run-r1', { spawnedAt: 123 }, opts);

        expect(ensured).toEqual({ ok: true, value: { key: 'pi-workflows-run-r1' } });
        expect(await store.hasInbox('pi-workflows-run-r1')).toBe(true);
        expect(await store.getMeta('pi-workflows-run-r1')).toEqual({ spawnedAt: 123 });
    });

    it('ensureCoAgentInbox sanitizes keys and needs no terminal identity', async () => {
        const ensured = await ensureCoAgentInbox('run/with spaces', undefined, opts);

        expect(ensured).toEqual({ ok: true, value: { key: 'run-with-spaces' } });
        expect(await store.hasInbox('run-with-spaces')).toBe(true);
    });

    it('send → receive → ack round-trips for a non-terminal participant', async () => {
        await ensureCoAgentInbox('orchestrator-r1', undefined, opts);

        const sent = await sendCoAgentMessage(
            {
                toKey: 'orchestrator-r1',
                from: 'external-runner',
                type: 'task',
                body: 'hello',
                taskId: 'child-1',
            },
            opts
        );
        expect(sent).toEqual({ ok: true, value: 'inbox' });

        const received = await receiveCoAgentMessages('orchestrator-r1', opts);
        expect(received.ok).toBe(true);
        if (!received.ok) return;
        expect(received.value).toHaveLength(1);
        expect(received.value[0]!.body).toBe('hello');
        expect(received.value[0]!.from).toBe('external-runner');
        expect(received.value[0]!.type).toBe('task');
        expect(received.value[0]!.taskId).toBe('child-1');
        // External sender has no inbox: no receipt key is attached
        expect(received.value[0]!.fromKey).toBeUndefined();

        // Leased, not consumed: a second receive sees nothing until ack/expiry
        const again = await receiveCoAgentMessages('orchestrator-r1', opts);
        expect(again.ok && again.value).toHaveLength(0);

        await ackCoAgentMessages(
            'orchestrator-r1',
            received.value.map(m => m.id),
            opts
        );
        expect(await store.pendingCount('orchestrator-r1')).toBe(0);
        const acked = await fs.readdir(path.join(stateDir, 'orchestrator-r1', 'acked'));
        expect(acked).toHaveLength(1);
    });

    it('sendCoAgentMessage always uses the inbox: no direct terminal fallback', async () => {
        // No spawn, no inbox, no terminal: send must still not type anywhere
        const sent = await sendCoAgentMessage(
            { toKey: 'fresh-mailbox', from: 'runner', type: 'steer', body: 'hi' },
            opts
        );

        expect(sent).toEqual({ ok: true, value: 'inbox' });
        expect(await store.pendingCount('fresh-mailbox')).toBe(1);
        expect(captured.filter(c => c[1] === 'send')).toHaveLength(0);
        expect(captured.filter(c => c[1] === 'sendPrompt')).toHaveLength(0);
    });

    it('sendCoAgentMessage attaches fromKey so ack posts a read receipt', async () => {
        await ensureCoAgentInbox('child-key', undefined, opts);
        // The sender must be a registered participant: receipts never create
        // a mailbox for an unknown/deleted key.
        await ensureCoAgentInbox('orchestrator-r1', undefined, opts);

        await sendCoAgentMessage(
            {
                toKey: 'child-key',
                from: 'runner',
                fromKey: 'orchestrator-r1',
                type: 'task',
                body: 'go',
            },
            opts
        );
        const childMail = await receiveCoAgentMessages('child-key', opts);
        expect(childMail.ok && childMail.value[0]!.fromKey).toBe('orchestrator-r1');

        await ackCoAgentMessages(
            'child-key',
            childMail.ok ? childMail.value.map(m => m.id) : [],
            opts
        );
        const receipts = await receiveCoAgentMessages('orchestrator-r1', opts);
        expect(receipts.ok && receipts.value).toHaveLength(1);
        if (receipts.ok) {
            expect(receipts.value[0]!.type).toBe('control');
            expect(receipts.value[0]!.replyTo).toBe(
                childMail.ok ? childMail.value[0]!.id : undefined
            );
        }
    });

    it('receive of a mailbox that was never created is empty, ack is a no-op', async () => {
        const received = await receiveCoAgentMessages('nobody-r1', opts);
        expect(received).toEqual({ ok: true, value: [] });
        await expect(ackCoAgentMessages('nobody-r1', [], opts)).resolves.toEqual({
            ok: true,
            value: undefined,
        });
    });

    it('child spawned by an external parent reports to the parentKey inbox', async () => {
        const parentKey = 'pi-workflows-run-r1';
        const spawnOpts: ApiOpts = {
            backend: new HerdrBackend({
                executor: herdrExecutor(addr => (addr === 't-child-r1' ? 'co-agent-dev-r1' : '')),
            }),
            inboxStore: store,
        };

        // Parent: a plain process, no terminal identity at all
        const spawned = await spawnCoAgentTask(
            { name: 'dev-r1', prompt: 'Do the task', directory: '/tmp', parentKey },
            spawnOpts
        );
        expect(spawned.ok).toBe(true);
        if (!spawned.ok) return;
        expect(spawned.value.terminalName).toBe('co-agent-dev-r1');
        expect(spawned.value.inboxKey).toBe('co-agent-dev-r1');
        expect(await store.getMeta('co-agent-dev-r1')).toMatchObject({ parentKey });
        expect(await store.getMeta('co-agent-dev-r1')).not.toHaveProperty('parent');
        expect(await store.hasInbox(parentKey)).toBe(true);

        // Child: same state root, its own terminal identity
        process.env.HC_TERMINAL_ID = 't-child-r1';
        const childOpts: ApiOpts = {
            backend: new HerdrBackend({
                executor: herdrExecutor(addr => (addr === 't-child-r1' ? 'co-agent-dev-r1' : '')),
            }),
            inboxStore: store,
        };
        captured = [];
        const reply = await messageCoAgentParent({ prompt: 'all done', type: 'report' }, childOpts);

        expect(reply).toEqual({ ok: true, value: 'inbox' });
        const mail = await receiveCoAgentMessages(parentKey, childOpts);
        expect(mail.ok).toBe(true);
        if (!mail.ok) return;
        expect(mail.value).toHaveLength(1);
        expect(mail.value[0]!.type).toBe('report');
        expect(mail.value[0]!.body).toBe('all done');
        expect(mail.value[0]!.from).toBe('t-child-r1');
        expect(mail.value[0]!.taskId).toBe('co-agent-dev-r1');
        expect(mail.value[0]!.fromKey).toBe('co-agent-dev-r1');
        // The external parent has no terminal: nothing was typed anywhere
        expect(captured.filter(c => c[1] === 'send')).toHaveLength(0);
    });

    it('child of a terminal parent still replies to the terminal (no parentKey)', async () => {
        const spawnOpts: ApiOpts = {
            backend: new HerdrBackend({
                executor: herdrExecutor(addr =>
                    addr === 't-child-terminal' ? 'co-agent-dev-t' : 'co-agent-parent-t'
                ),
            }),
            inboxStore: store,
        };
        process.env.HC_TERMINAL_ID = 't-parent-t';
        const spawned = await spawnCoAgentTask(
            { name: 'dev-t', prompt: 'Do the task', directory: '/tmp' },
            spawnOpts
        );
        expect(spawned.ok).toBe(true);
        expect(await store.getMeta('co-agent-dev-t')).toMatchObject({ parent: 't-parent-t' });
        expect(await store.getMeta('co-agent-dev-t')).not.toHaveProperty('parentKey');
        // Parent inbox created at spawn; the child's reply lands there
        expect(await store.hasInbox('co-agent-parent-t')).toBe(true);

        process.env.HC_TERMINAL_ID = 't-child-terminal';
        const childOpts: ApiOpts = {
            backend: new HerdrBackend({
                executor: herdrExecutor(addr =>
                    addr === 't-child-terminal' ? 'co-agent-dev-t' : 'co-agent-parent-t'
                ),
            }),
            inboxStore: store,
        };
        const reply = await messageCoAgentParent({ prompt: 'status?', type: 'steer' }, childOpts);

        expect(reply).toEqual({ ok: true, value: 'inbox' });
        const parentMail = await receiveCoAgentMessages('co-agent-parent-t', childOpts);
        expect(parentMail.ok && parentMail.value).toHaveLength(1);
        if (parentMail.ok) {
            expect(parentMail.value[0]!.from).toBe('t-child-terminal');
            expect(parentMail.value[0]!.body).toBe('status?');
            expect(parentMail.value[0]!.type).toBe('steer');
        }
    });

    it('messageCoAgentParent retries the spawn-record lookup before giving up', async () => {
        // Record exists on disk but reads are hidden for the first two attempts
        const laggingStore = new LaggingMetaStore(stateDir, 2);
        await laggingStore.setMeta('co-agent-late-r1', { parentKey: 'orchestrator-late' });
        const childOpts: ApiOpts = {
            backend: new HerdrBackend({
                executor: herdrExecutor(addr =>
                    addr === 't-child-late' ? 'co-agent-late-r1' : ''
                ),
            }),
            inboxStore: laggingStore,
        };
        process.env.HC_TERMINAL_ID = 't-child-late';

        const reply = await messageCoAgentParent(
            { prompt: 'ready', type: 'report' },
            { ...childOpts, spawnRecordRetry: { attempts: 5, delayMs: 1 } }
        );

        expect(reply).toEqual({ ok: true, value: 'inbox' });
        expect(laggingStore.reads).toBeGreaterThanOrEqual(3);
        const mail = await receiveCoAgentMessages('orchestrator-late', childOpts);
        expect(mail.ok && mail.value[0]!.body).toBe('ready');
    });

    it('messageCoAgentParent fails clearly when there is no spawn record', async () => {
        const childOpts: ApiOpts = {
            backend: new HerdrBackend({
                executor: herdrExecutor(addr =>
                    addr === 't-child-orphan' ? 'co-agent-orphan' : ''
                ),
            }),
            inboxStore: store,
        };
        process.env.HC_TERMINAL_ID = 't-child-orphan';

        const reply = await messageCoAgentParent(
            { prompt: 'hello' },
            { ...childOpts, spawnRecordRetry: { attempts: 2, delayMs: 0 } }
        );

        expect(reply.ok).toBe(false);
        if (!reply.ok) expect(reply.error).toContain('Parent unknown');
        expect(await store.pendingCount('co-agent-orphan')).toBe(0);
    });

    it('messageCoAgentParent fails clearly when the record names no parent', async () => {
        await store.setMeta('co-agent-parentless', { spawnedAt: 1 });
        const childOpts: ApiOpts = {
            backend: new HerdrBackend({
                executor: herdrExecutor(addr =>
                    addr === 't-child-parentless' ? 'co-agent-parentless' : ''
                ),
            }),
            inboxStore: store,
        };
        process.env.HC_TERMINAL_ID = 't-child-parentless';

        const reply = await messageCoAgentParent(
            { prompt: 'hello' },
            { ...childOpts, spawnRecordRetry: { attempts: 1, delayMs: 0 } }
        );

        expect(reply.ok).toBe(false);
        if (!reply.ok) expect(reply.error).toContain('names no parent');
    });

    it('messageCoAgentTask still resolves terminal names for terminal targets', async () => {
        const spawnOpts: ApiOpts = {
            backend: new HerdrBackend({ executor: herdrExecutor(addr => `co-agent-${addr}`) }),
            inboxStore: store,
        };
        await ensureCoAgentInbox('co-agent-t-target', undefined, spawnOpts);

        const sent = await messageCoAgentTask({ backendId: 't-target', prompt: 'hi' }, spawnOpts);

        expect(sent).toEqual({ ok: true, value: 'inbox' });
        expect(await store.pendingCount('co-agent-t-target')).toBe(1);
    });
});

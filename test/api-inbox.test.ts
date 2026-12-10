/**
 * Tests for inbox-plane message delivery: durable send + doorbell, fallback to
 * direct injection, registration, drain, and close-time purge.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    initCoAgentApi,
    messageCoAgentTask,
    registerCoAgentSelf,
    drainCoAgentInbox,
    collectMailForInjection,
    ackCoAgentMail,
    spawnCoAgentTask,
    closeCoAgentTask,
    waitForCoAgent,
    pauseActiveWaits,
    type ApiOpts,
} from 'pi-co-agent/api.js';
import { InboxStore } from 'pi-co-agent/inbox/index.js';
import { HerdrBackend } from 'pi-co-agent/backends/herdr/index.js';
import type { CommandExecutor } from 'pi-co-agent/backends/command-executor.js';

describe('api inbox delivery', () => {
    const originalEnv = { ...process.env };
    let stateDir: string;
    let captured: string[][];
    let opts: ApiOpts;
    let store: InboxStore;

    /** Terminal with a name and optional labels; answers get/kill/wait/send */
    function herdrExecutor(terminal: {
        name: string;
        labels?: Record<string, string>;
    }): CommandExecutor {
        return async args => {
            captured.push(args);
            const cmd = args[1] ?? '';
            if (cmd === 'get') {
                return {
                    stdout: JSON.stringify({
                        address: args[2],
                        name: terminal.name,
                        state: 'live',
                        labels: terminal.labels ?? {},
                    }),
                    stderr: '',
                    exitCode: 0,
                };
            }
            if (cmd === 'ls') {
                return { stdout: JSON.stringify({ terminals: [] }), stderr: '', exitCode: 0 };
            }
            if (cmd === 'run') {
                const nameIdx = args.indexOf('--name');
                return {
                    stdout: JSON.stringify({
                        address: 't-addr',
                        agent: 'w-1',
                        ...(nameIdx !== -1 ? { name: args[nameIdx + 1] } : {}),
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
        stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'co-agent-api-inbox-'));
        process.env.PI_CO_AGENT_STATE_DIR = stateDir;
        captured = [];
        store = new InboxStore(stateDir);
        opts = {
            backend: new HerdrBackend({ executor: herdrExecutor({ name: 'co-agent-dev' }) }),
            inboxStore: store,
        };
        initCoAgentApi({ backend: 'herdr' });
    });

    afterEach(async () => {
        process.env = originalEnv;
        await fs.rm(stateDir, { recursive: true, force: true });
    });

    it('registered target: message goes to the inbox with nothing typed into the terminal', async () => {
        await store.ensureInbox('co-agent-dev');

        const result = await messageCoAgentTask({ backendId: 't-addr', prompt: 'hello' }, opts);

        expect(result.ok).toBe(true);
        if (result.ok) expect(result.value).toBe('inbox');

        const pending = await store.drain('co-agent-dev');
        expect(pending).toHaveLength(1);
        expect(pending[0]!.body).toBe('hello');
        expect(pending[0]!.from).toBe('external');
        expect(pending[0]!.type).toBe('steer');

        // Delivery is store-only: the receiver watches its own inbox, so no
        // typed wake-up reaches its terminal (or the user's input box).
        expect(captured.filter(c => c[1] === 'send')).toHaveLength(0);
    });

    it('report messages carry type + taskId as data', async () => {
        await store.ensureInbox('co-agent-dev');

        await messageCoAgentTask(
            {
                backendId: 't-addr',
                prompt: 'task done, summary here',
                type: 'report',
                taskId: 'co-agent-dev',
            },
            opts
        );

        const pending = await store.drain('co-agent-dev');
        expect(pending).toHaveLength(1);
        expect(pending[0]!.type).toBe('report');
        expect(pending[0]!.taskId).toBe('co-agent-dev');
    });

    it('spawn stamps the protocol preamble only for extension-loaded children with parents', async () => {
        process.env.HC_TERMINAL_ID = 't-parent';
        const spawned = await spawnCoAgentTask(
            { name: 'dev', prompt: 'Do the task', directory: '/tmp' },
            opts
        );
        expect(spawned.ok).toBe(true);

        const runCmd = captured.find(c => c[1] === 'run');
        const promptArg = runCmd!.at(-1)!;
        expect(promptArg).toContain('You are a co-agent.');
        expect(promptArg).toContain("type 'report'");
        expect(promptArg.endsWith('Do the task')).toBe(true);
        expect((await store.getMeta('co-agent-dev'))?.parent).toBe('t-parent');

        // No task label minted: correlation id = terminal name
        expect(runCmd!.some(a => a.startsWith('co-agent.task='))).toBe(false);
    });

    it('bare or parentless spawns get no protocol preamble', async () => {
        const bare = await spawnCoAgentTask(
            { name: 'dev', prompt: 'Do the task', directory: '/tmp', bareHarness: true },
            opts
        );
        expect(bare.ok).toBe(true);
        let runCmd = captured.find(c => c[1] === 'run');
        expect(runCmd!.at(-1)).toBe('Do the task');

        delete process.env.HC_TERMINAL_ID;
        captured = [];
        const parentless = await spawnCoAgentTask(
            { name: 'dev', prompt: 'Do the task', directory: '/tmp' },
            opts
        );
        expect(parentless.ok).toBe(true);
        runCmd = captured.find(c => c[1] === 'run');
        expect(runCmd!.at(-1)).toBe('Do the task');
    });

    it('bare target (per spawn record): falls back to direct injection', async () => {
        opts = {
            ...opts,
            backend: new HerdrBackend({
                executor: herdrExecutor({ name: 'co-agent-dev' }),
            }),
        };
        // Bare branch requires the target to HAVE an inbox but carry a bare
        // spawn record — otherwise it is just the no-inbox fallback.
        await store.ensureInbox('co-agent-dev');
        await store.setMeta('co-agent-dev', { bare: true });

        const result = await messageCoAgentTask({ backendId: 't-addr', prompt: 'hello' }, opts);

        expect(result.ok).toBe(true);
        if (result.ok) expect(result.value).toBe('direct');
        expect(await store.pendingCount('co-agent-dev')).toBe(0);
        const sends = captured.filter(c => c[1] === 'send');
        expect(sends).toHaveLength(1);
        expect(sends[0]![3]).toBe('hello');
    });

    it('unregistered target: falls back to direct injection', async () => {
        const result = await messageCoAgentTask({ backendId: 't-addr', prompt: 'hello' }, opts);
        expect(result.ok).toBe(true);
        if (result.ok) expect(result.value).toBe('direct');
        expect(await store.pendingCount('co-agent-dev')).toBe(0);
    });

    it('register + drain round-trips through the API', async () => {
        process.env.HC_TERMINAL_ID = 'self-addr';
        opts = {
            backend: new HerdrBackend({ executor: herdrExecutor({ name: 'co-agent-me' }) }),
            inboxStore: store,
        };

        const registration = await registerCoAgentSelf(opts);
        expect(registration.ok).toBe(true);
        expect(await store.hasInbox('co-agent-me')).toBe(true);

        await store.send('co-agent-me', { from: 'p', type: 'report', body: 'done', taskId: 't1' });
        const drained = await drainCoAgentInbox(opts);
        expect(drained.ok).toBe(true);
        if (drained.ok) {
            expect(drained.value).toHaveLength(1);
            expect(await collectMailForInjection(opts)).toBeUndefined(); // already consumed
        }
        expect(await store.pendingCount('co-agent-me')).toBe(0);
    });

    it('unnamed terminals register under a deterministic address-derived key', async () => {
        process.env.HC_TERMINAL_ID = 't76';
        opts = {
            backend: new HerdrBackend({ executor: herdrExecutor({ name: '' }) }),
            inboxStore: store,
        };

        const registration = await registerCoAgentSelf(opts);
        expect(registration.ok).toBe(true);
        if (registration.ok) expect(registration.value.key).toBe('inbox-t76');
        expect(await store.hasInbox('inbox-t76')).toBe(true);

        // No label written: key is derivable by any sender from getTerminal
        expect(captured.filter(c => c[1] === 'label')).toHaveLength(0);

        // A sender resolves the same target key without any metadata
        const sent = await messageCoAgentTask({ backendId: 't76', prompt: 'hi parent' }, opts);
        expect(sent.ok).toBe(true);
        if (sent.ok) expect(sent.value).toBe('inbox');
        expect(await store.pendingCount('inbox-t76')).toBe(1);
    });

    it('closeCoAgentTask purges the closed agent inbox', async () => {
        await store.ensureInbox('co-agent-dev');
        await store.send('co-agent-dev', { from: 'p', type: 'task', body: 'work' });

        await closeCoAgentTask({ backendId: 't-addr' }, opts);

        expect(await store.hasInbox('co-agent-dev')).toBe(false);
    });

    it('remote targets (machine/t7) skip the inbox plane and inject directly', async () => {
        await store.ensureInbox('co-agent-dev');

        const result = await messageCoAgentTask(
            { backendId: 'machine/t-remote', prompt: 'hello remote' },
            opts
        );

        expect(result.ok).toBe(true);
        if (result.ok) expect(result.value).toBe('direct');
        const sends = captured.filter(c => c[1] === 'send');
        expect(sends).toHaveLength(1);
        expect(sends[0]![2]).toBe('machine/t-remote');
    });

    it('collectMailForInjection: none without inbox, lease + ack lifecycle', async () => {
        process.env.HC_TERMINAL_ID = 'self-addr';
        opts = {
            backend: new HerdrBackend({ executor: herdrExecutor({ name: 'co-agent-me' }) }),
            inboxStore: store,
        };

        // No inbox yet: nothing to inject (opt-in gate)
        expect(await collectMailForInjection(opts)).toBeUndefined();

        await store.ensureInbox('co-agent-me');
        expect(await collectMailForInjection(opts)).toBeUndefined(); // registered but empty

        await store.send('co-agent-me', { from: 'p', type: 'report', body: 'all done' });
        const collected = await collectMailForInjection(opts);
        expect(collected?.mail).toContain('[co-agent-mail #1 report from=p]');
        expect(collected?.mail).toContain('all done');
        expect(collected?.messageIds).toHaveLength(1);

        // Leased in flight: re-collect sees nothing until the lease expires
        expect(await collectMailForInjection(opts)).toBeUndefined();

        // Expire the lease (crashed consumer) → next collection redelivers
        const leasedDir = path.join(stateDir, 'co-agent-me', 'leased');
        const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
        for (const file of await fs.readdir(leasedDir)) {
            await fs.utimes(path.join(leasedDir, file), old, old);
        }
        const redelivered = await collectMailForInjection(opts);
        expect(redelivered?.mail).toContain('all done');

        // Ack (as the extension does after injection commits) → consumed
        await ackCoAgentMail(redelivered!.messageIds, opts);
        expect(await collectMailForInjection(opts)).toBeUndefined();
    });

    it('injection marks mail queued before this session', async () => {
        process.env.HC_TERMINAL_ID = 't-me';
        const backend = new HerdrBackend({ executor: herdrExecutor({ name: 'co-agent-me' }) });
        await store.send('co-agent-me', {
            from: 'parent',
            type: 'steer',
            body: 'old task mail',
        });

        const collected = await collectMailForInjection({
            backend,
            inboxStore: store,
            sessionStartedAt: Date.now() + 60_000,
        });
        expect(collected?.mail).toContain('before this session');
        expect(collected?.mail).toContain('old task mail');
    });

    it('wait returns a state snapshot on success, timeout and backend fault', async () => {
        // Success path: wait ok, snapshot from hc get (status is { app, state })
        const okResult = await waitForCoAgent('t-addr', opts);
        expect(okResult.ok).toBe(true);
        if (okResult.ok) {
            expect(okResult.value.kind).toBe('success');
            expect(okResult.value.timedOut).toBe(false);
            expect(okResult.value.interruptedByUser).toBe(false);
            expect(okResult.value.state).toBe('live');
        }

        // Timeout path: herdr spends its requested budget and exits non-zero.
        const timeoutBackend = new HerdrBackend({
            executor: async args => {
                captured.push(args);
                if ((args[1] ?? '') === 'wait') {
                    await new Promise(resolve => setTimeout(resolve, 30));
                    return { stdout: '', stderr: 'deadline exceeded', exitCode: 1 };
                }
                return {
                    stdout: JSON.stringify({
                        address: 't-addr',
                        name: 'co-agent-dev',
                        state: 'live',
                        status: { app: 'pi', state: 'working' },
                        turn: 7,
                    }),
                    stderr: '',
                    exitCode: 0,
                };
            },
        });
        const timeoutResult = await waitForCoAgent('t-addr', {
            backend: timeoutBackend,
            timeoutMs: 20,
        });
        expect(timeoutResult.ok).toBe(true);
        if (timeoutResult.ok) {
            expect(timeoutResult.value.kind).toBe('timeout');
            expect(timeoutResult.value.timedOut).toBe(true);
            expect(timeoutResult.value.agentStatus).toBe('working');
            expect(timeoutResult.value.turn).toBe(7);
            expect(timeoutResult.value.error).toContain('timed out');
        }

        // Fault path: herdr fails immediately with transport text. The typed
        // outcome, not the word "timed out", decides the snapshot kind.
        const faultBackend = new HerdrBackend({
            executor: async args => {
                captured.push(args);
                if ((args[1] ?? '') === 'wait') {
                    return { stdout: '', stderr: 'connection reset by peer', exitCode: 1 };
                }
                return {
                    stdout: JSON.stringify({ address: 't-addr', state: 'live' }),
                    stderr: '',
                    exitCode: 0,
                };
            },
        });
        const faultResult = await waitForCoAgent('t-addr', { backend: faultBackend });
        expect(faultResult.ok).toBe(true);
        if (faultResult.ok) {
            expect(faultResult.value.kind).toBe('fault');
            expect(faultResult.value.timedOut).toBe(true);
            expect(faultResult.value.error).toBe('hc wait failed: connection reset by peer');
        }
    });

    it('user input pauses an in-flight wait (steering pause)', async () => {
        // hc wait that only returns when aborted (simulates a long wait)
        const abortableBackend = new HerdrBackend({
            executor: async (args, _env, _timeoutMs, signal) => {
                captured.push(args);
                if ((args[1] ?? '') === 'wait') {
                    return new Promise(resolve => {
                        if (signal?.aborted) {
                            resolve({
                                stdout: '',
                                stderr: 'aborted',
                                exitCode: 130,
                                aborted: true,
                            });
                            return;
                        }
                        signal?.addEventListener('abort', () =>
                            resolve({ stdout: '', stderr: 'aborted', exitCode: 130, aborted: true })
                        );
                    });
                }
                return {
                    stdout: JSON.stringify({
                        address: 't-addr',
                        name: 'co-agent-dev',
                        state: 'live',
                        status: 'working',
                        turn: 3,
                    }),
                    stderr: '',
                    exitCode: 0,
                };
            },
        });

        const waitPromise = waitForCoAgent('t-addr', { backend: abortableBackend });

        // Simulate the user typing while the wait is in flight
        const aborted = pauseActiveWaits();
        expect(aborted).toBe(1);

        const result = await waitPromise;
        expect(result.ok).toBe(true);
        if (result.ok) {
            expect(result.value.interruptedByUser).toBe(true);
            expect(result.value.timedOut).toBe(false);
            expect(result.value.turn).toBe(3);
            expect(result.value.error).toBe('wait aborted by user input');
        }
    });

    it('read receipts: ack posts a control receipt to the sender inbox; injection skips control', async () => {
        // Sender = registered (unnamed) parent, receiver = named child
        process.env.HC_TERMINAL_ID = 't-parent';
        const parentOpts: ApiOpts = {
            backend: new HerdrBackend({
                executor: async args => {
                    captured.push(args);
                    const cmd = args[1] ?? '';
                    if (cmd === 'get') {
                        return {
                            stdout: JSON.stringify({
                                address: args[2],
                                name: args[2] === 't-addr' ? 'co-agent-dev' : '',
                                state: 'live',
                            }),
                            stderr: '',
                            exitCode: 0,
                        };
                    }
                    return { stdout: '', stderr: '', exitCode: 0 };
                },
            }),
            inboxStore: store,
        };
        await store.ensureInbox('inbox-t-parent');
        await store.ensureInbox('co-agent-dev'); // child inbox (spawn would pre-create it)

        // Parent → child (registered target), sender key attached
        await messageCoAgentTask({ backendId: 't-addr', prompt: 'do work' }, parentOpts);

        // Child side: drain + ack (as the extension would)
        const childBatch = await store.drain('co-agent-dev');
        expect(childBatch).toHaveLength(1);
        expect(childBatch[0]!.fromKey).toBe('inbox-t-parent');
        await store.ack(
            'co-agent-dev',
            childBatch.map(m => m.id)
        );

        // Receipt posted back to the parent's inbox
        const parentMail = await store.drain('inbox-t-parent');
        expect(parentMail).toHaveLength(1);
        expect(parentMail[0]!.type).toBe('control');
        expect(parentMail[0]!.replyTo).toBe(childBatch[0]!.id);
        expect(parentMail[0]!.from).toBe('co-agent-dev');

        // Injection skips control-only batches (no wasted continuation turn)
        const injectable = await collectMailForInjection(parentOpts);
        expect(injectable).toBeUndefined();
        expect(await store.pendingCount('inbox-t-parent')).toBe(0);
    });

    it('spawnCoAgentTask pre-creates the child inbox and the parent inbox', async () => {
        process.env.HC_TERMINAL_ID = 't76';
        opts = {
            backend: new HerdrBackend({
                executor: async args => {
                    captured.push(args);
                    const cmd = args[1] ?? '';
                    if (cmd === 'run') {
                        return {
                            stdout: JSON.stringify({ address: 't-child', agent: 'w-1' }),
                            stderr: '',
                            exitCode: 0,
                        };
                    }
                    if (cmd === 'ls') {
                        return {
                            stdout: JSON.stringify({ terminals: [], machines: [] }),
                            stderr: '',
                            exitCode: 0,
                        };
                    }
                    if (cmd === 'get') {
                        return {
                            stdout: JSON.stringify({
                                address: args[2],
                                name: args[2] === 't-child' ? 'co-agent-dev' : '',
                                state: 'live',
                            }),
                            stderr: '',
                            exitCode: 0,
                        };
                    }
                    return { stdout: '', stderr: '', exitCode: 0 };
                },
            }),
            inboxStore: store,
        };

        const spawned = await spawnCoAgentTask(
            { name: 'dev', prompt: 'Do the task', directory: '/tmp' },
            opts
        );
        expect(spawned.ok).toBe(true);

        // Child inbox pre-created (key from spawn-time terminal name),
        // parent inbox too (self registration is implicit on first spawn)
        expect(await store.hasInbox('co-agent-dev')).toBe(true);
        expect(await store.hasInbox('inbox-t76')).toBe(true);
    });
});

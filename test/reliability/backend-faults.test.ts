/**
 * Reliability: how the API behaves when the backend CLI or the state root
 * fails. Failures must surface as errors or as an honest fallback to direct
 * injection — never as a success that implies inbox delivery.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    initCoAgentApi,
    messageCoAgentTask,
    spawnCoAgentTask,
    type ApiOpts,
} from 'pi-co-agent/api.js';
import { InboxStore } from 'pi-co-agent/inbox/index.js';
import { HerdrBackend } from 'pi-co-agent/backends/herdr/index.js';
import type { CommandExecutor } from 'pi-co-agent/backends/command-executor.js';

const TARGET_NAME = 'co-agent-dev';
const TARGET_ADDRESS = 't-addr';

interface ExecutorFaults {
    /** Exit code for `hc get` */
    get?: number;
    /** Exit code for `hc send` (doorbell or direct injection) */
    send?: number;
    /** Exit code for `hc run` (spawn) */
    run?: number;
}

/** Fake herdr CLI: answers every command, failing the ones named in `faults` */
function faultyExecutor(captured: string[][], faults: ExecutorFaults = {}): CommandExecutor {
    return async args => {
        captured.push(args);
        const command = args[1] ?? '';
        if (command === 'get') {
            if (faults.get !== undefined) {
                return { stdout: '', stderr: 'terminal not found', exitCode: faults.get };
            }
            return {
                stdout: JSON.stringify({
                    address: args[2],
                    name: args[2] === TARGET_ADDRESS ? TARGET_NAME : '',
                    state: 'live',
                }),
                stderr: '',
                exitCode: 0,
            };
        }
        if (command === 'send') {
            if (faults.send !== undefined) {
                return { stdout: '', stderr: 'terminal is gone', exitCode: faults.send };
            }
            return { stdout: '', stderr: '', exitCode: 0 };
        }
        if (command === 'ls') {
            return { stdout: JSON.stringify({ terminals: [] }), stderr: '', exitCode: 0 };
        }
        if (command === 'run') {
            if (faults.run !== undefined) {
                return { stdout: '', stderr: 'spawn refused', exitCode: faults.run };
            }
            return {
                stdout: JSON.stringify({ address: TARGET_ADDRESS, agent: 'w-1' }),
                stderr: '',
                exitCode: 0,
            };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
    };
}

describe('backend command failures', () => {
    const originalEnv = { ...process.env };
    let stateDir: string;
    let store: InboxStore;
    let captured: string[][];

    function optsWith(faults: ExecutorFaults): ApiOpts {
        return {
            backend: new HerdrBackend({ executor: faultyExecutor(captured, faults) }),
            inboxStore: store,
        };
    }

    beforeEach(async () => {
        for (const key of Object.keys(originalEnv)) {
            if (key.startsWith('PI_CO_AGENT_') || key === 'HC_TERMINAL_ID') {
                delete process.env[key];
            }
        }
        stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reliability-faults-'));
        process.env.PI_CO_AGENT_STATE_DIR = stateDir;
        captured = [];
        store = new InboxStore(stateDir);
        initCoAgentApi({ backend: 'herdr' });
    });

    afterEach(async () => {
        process.env = originalEnv;
        await fs.rm(stateDir, { recursive: true, force: true });
    });

    it('surfaces a failed doorbell even though the message was stored', async () => {
        process.env.HC_TERMINAL_ID = 't-doorbell';
        await store.ensureInbox(TARGET_NAME);

        const result = await messageCoAgentTask(
            { backendId: TARGET_ADDRESS, prompt: 'hello' },
            optsWith({ send: 3 })
        );

        expect(result.ok).toBe(false);
        if (!result.ok) {
            expect(result.error).toContain('doorbell failed');
            expect(result.error).toContain('terminal is gone');
        }
        // The durable half succeeded: the mail is in the inbox and addressed to
        // the sender, but the doorbell was attempted once and not retried via
        // direct injection.
        const pending = await store.drain(TARGET_NAME);
        expect(pending).toHaveLength(1);
        expect(pending[0]!.body).toBe('hello');
        expect(pending[0]!.from).toBe('t-doorbell');
        expect(pending[0]!.fromKey).toBe('inbox-t-doorbell');
        const sends = captured.filter(call => call[1] === 'send');
        expect(sends).toHaveLength(1);
    });

    it('falls back to direct injection when the terminal lookup fails', async () => {
        process.env.HC_TERMINAL_ID = 't-lookup';
        await store.ensureInbox(TARGET_NAME);

        const result = await messageCoAgentTask(
            { backendId: TARGET_ADDRESS, prompt: 'hello' },
            optsWith({ get: 2 })
        );

        expect(result.ok).toBe(true);
        if (result.ok) expect(result.value).toBe('direct');
        // Unknown target identity: nothing may be written to the inbox, and the
        // prompt must arrive through the direct plane with a sender envelope.
        expect(await store.pendingCount(TARGET_NAME)).toBe(0);
        const sends = captured.filter(call => call[1] === 'send');
        expect(sends).toHaveLength(1);
        expect(sends[0]![2]).toBe(TARGET_ADDRESS);
        expect(sends[0]![3]).toContain('hello');
        expect(sends[0]![3]).toContain('from=t-lookup');
    });

    it('reports a failed spawn and leaves no inbox state for the missing terminal', async () => {
        process.env.HC_TERMINAL_ID = 't-spawn';

        const result = await spawnCoAgentTask(
            {
                name: 'dev',
                prompt: 'do the work',
                directory: '/tmp',
                backendOptions: { herdr: { space: 'sp-test' } },
            },
            optsWith({ run: 1 })
        );

        expect(result.ok).toBe(false);
        if (!result.ok) {
            expect(result.error).toContain('hc run failed');
            expect(result.error).toContain('spawn refused');
        }
        // No terminal exists, so no inbox, spawn record or agent entry may exist.
        expect(await store.hasInbox(TARGET_NAME)).toBe(false);
        expect(await store.getMeta(TARGET_NAME)).toBeUndefined();
        expect(await store.listAgents()).toEqual([]);
        expect(await store.hasInbox('inbox-t-spawn')).toBe(false);
        expect(await fs.readdir(stateDir)).toEqual([]);
    });
});

describe('unusable state root', () => {
    const originalEnv = { ...process.env };
    let stateDir: string;
    let captured: string[][];

    beforeEach(async () => {
        for (const key of Object.keys(originalEnv)) {
            if (key.startsWith('PI_CO_AGENT_') || key === 'HC_TERMINAL_ID') {
                delete process.env[key];
            }
        }
        stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reliability-state-'));
        captured = [];
        initCoAgentApi({ backend: 'herdr' });
    });

    afterEach(async () => {
        process.env = originalEnv;
        await fs.rm(stateDir, { recursive: true, force: true });
    });

    it('rejects a send when the state root cannot hold a directory', async () => {
        const fileRoot = path.join(stateDir, 'state-root-is-a-file');
        await fs.writeFile(fileRoot, 'not a directory');
        const brokenStore = new InboxStore(fileRoot);

        await expect(
            brokenStore.send(TARGET_NAME, { from: 'parent', type: 'steer', body: 'hello' })
        ).rejects.toThrow(/ENOTDIR/);
        // A corrupt root is surfaced, not reported as an empty inbox.
        await expect(brokenStore.drain(TARGET_NAME)).rejects.toThrow(/ENOTDIR/);
        expect(await brokenStore.hasInbox(TARGET_NAME)).toBe(false);
    });

    it('never claims inbox delivery when the state root is unusable', async () => {
        process.env.HC_TERMINAL_ID = 't-broken-root';
        const fileRoot = path.join(stateDir, 'state-root-is-a-file');
        await fs.writeFile(fileRoot, 'not a directory');

        const result = await messageCoAgentTask(
            { backendId: TARGET_ADDRESS, prompt: 'deliver me' },
            {
                backend: new HerdrBackend({ executor: faultyExecutor(captured) }),
                inboxStore: new InboxStore(fileRoot),
            }
        );

        // The inbox plane is unavailable, so the message must travel the direct
        // plane and the result must say so — not silently report 'inbox'.
        expect(result.ok).toBe(true);
        if (result.ok) expect(result.value).toBe('direct');
        const sends = captured.filter(call => call[1] === 'send');
        expect(sends).toHaveLength(1);
        expect(sends[0]![3]).toContain('deliver me');
    });

    it('rejects instead of reporting inbox delivery when the inbox path is blocked', async () => {
        process.env.HC_TERMINAL_ID = 't-blocked-inbox';
        const blockedStore = new InboxStore(stateDir);
        // A file where the inbox directory belongs: the inbox "exists" by path
        // but cannot be written.
        await fs.mkdir(path.join(stateDir, TARGET_NAME), { recursive: true });
        await fs.writeFile(path.join(stateDir, TARGET_NAME, 'inbox'), 'blocked');
        expect(await blockedStore.hasInbox(TARGET_NAME)).toBe(true);

        await expect(
            messageCoAgentTask(
                { backendId: TARGET_ADDRESS, prompt: 'hello' },
                {
                    backend: new HerdrBackend({ executor: faultyExecutor(captured) }),
                    inboxStore: blockedStore,
                }
            )
        ).rejects.toThrow(/EEXIST|ENOTDIR/);

        // Nothing was stored and no doorbell was rung for an undelivered message.
        expect(captured.filter(call => call[1] === 'send')).toHaveLength(0);
    });
});

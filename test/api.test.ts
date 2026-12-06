/**
 * Tests for the high-level API, exercised end-to-end against a real HerdrBackend
 * with a fake command executor (and a fake backend for the DI path).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
    initCoAgentApi,
    getCoAgentBackend,
    getResolvedCoAgentConfig,
    spawnCoAgentTask,
    messageCoAgentTask,
    closeCoAgentTask,
    listCoAgentTerminals,
    type ApiOpts,
    type SpawnCoAgentParams,
} from 'pi-co-agent/api.js';
import { HerdrBackend } from 'pi-co-agent/backends/herdr/index.js';
import type { CoAgentBackend, CoAgentHandle } from 'pi-co-agent/types.js';
import type { CommandExecutor } from 'pi-co-agent/backends/command-executor.js';

const ENV_KEYS = [
    'PI_CO_AGENT_BACKEND',
    'PI_CO_AGENT_TIMEOUT_MS',
    'PI_CO_AGENT_CWD',
    'PI_CO_AGENT_DEFAULT_ENV',
    'PI_CO_AGENT_BACKEND_OPTIONS',
] as const;

describe('api', () => {
    const originalEnv = { ...process.env };

    let captured: string[][];
    let testExecutor: CommandExecutor;
    let opts: ApiOpts;

    /** Executor routing 'hc <cmd>' calls to canned responses */
    function herdrExecutor(
        overrides?: Partial<Record<string, { stdout: string; exitCode: number }>>
    ): CommandExecutor {
        return async args => {
            captured.push(args);
            const cmd = args[1] ?? '';
            const override = overrides?.[cmd];
            if (override)
                return { stdout: override.stdout, stderr: '', exitCode: override.exitCode };
            if (cmd === 'ls') {
                return { stdout: JSON.stringify({ terminals: [] }), stderr: '', exitCode: 0 };
            }
            if (cmd === 'run') {
                return {
                    stdout: JSON.stringify({ address: 't-addr', agent: 'w-1' }),
                    stderr: '',
                    exitCode: 0,
                };
            }
            return { stdout: '', stderr: '', exitCode: 0 };
        };
    }

    function herdrOpts(executor: CommandExecutor): ApiOpts {
        return {
            backend: new HerdrBackend({
                executor,
                defaultTimeoutMs: 300000,
                defaultEnv: {},
                defaultCwd: process.cwd(),
            }),
        };
    }

    beforeEach(() => {
        for (const key of ENV_KEYS) delete process.env[key];
        captured = [];
        testExecutor = herdrExecutor();
        opts = herdrOpts(testExecutor);
    });

    afterEach(() => {
        process.env = { ...originalEnv };
    });

    const baseParams: SpawnCoAgentParams = {
        name: 'dev',
        skills: ['my-skill'],
        prompt: 'Do the task',
        directory: '/home/user/project',
    };

    it('getCoAgentBackend and getResolvedCoAgentConfig throw before init', () => {
        expect(() => getCoAgentBackend()).toThrow(/initCoAgentApi/);
        expect(() => getResolvedCoAgentConfig()).toThrow(/initCoAgentApi/);
    });

    it('initCoAgentApi honors explicit config', () => {
        initCoAgentApi({ backend: 'herdr', defaultTimeoutMs: 1234 });
        expect(getResolvedCoAgentConfig().backend).toBe('herdr');
        expect(getResolvedCoAgentConfig().defaultTimeoutMs).toBe(1234);
        expect(getCoAgentBackend().kind).toBe('herdr');
    });

    it('spawnCoAgentTask dispatches hc run with the pi harness command', async () => {
        const result = await spawnCoAgentTask(baseParams, opts);

        expect(result.ok).toBe(true);
        if (result.ok) {
            expect(result.value.backendId).toBe('t-addr');
            expect(result.value.workerId).toBe('w-1');
        }

        const runCmd = captured.find(c => c[1] === 'run');
        expect(runCmd).toBeDefined();
        expect(runCmd).toContain('--name');
        expect(runCmd).toContain('--label');

        // Harness command passed through after the separator -- (first exact '--' element;
        // the harness args contain their own inner '--' later)
        const harness = runCmd!.slice(runCmd!.indexOf('--') + 1);
        expect(harness[0]).toBe('pi');
        expect(harness).toContain('my-skill');
        expect(harness.at(-1)).toBe('Do the task');
    });

    it('spawnCoAgentTask returns error when hc run fails', async () => {
        const result = await spawnCoAgentTask(
            baseParams,
            herdrOpts(herdrExecutor({ run: { stdout: '', exitCode: 127 } }))
        );
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error).toContain('hc run failed');
    });

    it('spawnCoAgentTask returns error when hc run emits invalid JSON', async () => {
        const result = await spawnCoAgentTask(
            baseParams,
            herdrOpts(herdrExecutor({ run: { stdout: 'garbage', exitCode: 0 } }))
        );
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error).toContain('not valid JSON');
    });

    it('spawnCoAgentTask passes the directory to hc run as --cwd', async () => {
        const result = await spawnCoAgentTask(
            { ...baseParams, directory: '/home/user/project' },
            opts
        );

        expect(result.ok).toBe(true);
        const runCmd = captured.find(c => c[1] === 'run');
        expect(runCmd).toBeDefined();
        const cwdFlag = runCmd!.indexOf('--cwd');
        expect(cwdFlag).toBeGreaterThan(-1);
        expect(runCmd![cwdFlag + 1]).toBe('/home/user/project');
    });

    it('messageCoAgentTask sends the prompt to the backend id', async () => {
        const result = await messageCoAgentTask({ backendId: 't-addr', prompt: 'hello' }, opts);

        expect(result.ok).toBe(true);
        expect(captured.find(c => c[1] === 'send')).toEqual(['hc', 'send', 't-addr', 'hello']);
    });

    it('closeCoAgentTask cancels, resolves identity, and reads content when asked', async () => {
        const result = await closeCoAgentTask(
            { backendId: 't-addr', readContent: true },
            herdrOpts(
                herdrExecutor({
                    read: { stdout: 'final output', exitCode: 0 },
                    ls: {
                        stdout: JSON.stringify({
                            terminals: [{ address: 't-addr', state: 'finished', reason: 'killed' }],
                        }),
                        exitCode: 0,
                    },
                })
            )
        );

        expect(result.ok).toBe(true);
        if (result.ok) {
            expect(result.value.identity.status).toBe('killed');
            expect(result.value.content).toBe('final output');
        }
        expect(captured.some(c => c[1] === 'kill')).toBe(true);
        expect(captured.some(c => c[1] === 'read')).toBe(true);
    });

    it('closeCoAgentTask skips read when readContent is false', async () => {
        const result = await closeCoAgentTask({ backendId: 't-addr' }, opts);

        expect(result.ok).toBe(true);
        if (result.ok) expect(result.value.content).toBeUndefined();
        expect(captured.some(c => c[1] === 'read')).toBe(false);
    });

    it('closeCoAgentTask short-circuits when cancel fails', async () => {
        captured = [];
        const result = await closeCoAgentTask(
            { backendId: 't-addr' },
            herdrOpts(herdrExecutor({ kill: { stdout: '', exitCode: 1 } }))
        );

        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error).toContain('hc kill failed');
        expect(captured.some(c => c[1] === 'ls')).toBe(false);
    });

    it('listCoAgentTerminals maps hc ls output', async () => {
        captured = [];
        const executor: CommandExecutor = async args => {
            captured.push(args);
            return {
                stdout: JSON.stringify({
                    terminals: [
                        { address: 'a1', name: 'co-agent-x', state: 'live', agent: 'w1' },
                        { address: 'a2', name: 'co-agent-y', state: 'finished', reason: 'killed' },
                    ],
                }),
                stderr: '',
                exitCode: 0,
            };
        };

        const result = await listCoAgentTerminals(herdrOpts(executor));
        expect(result.ok).toBe(true);
        if (result.ok) {
            expect(result.value).toHaveLength(2);
            expect(result.value[0]).toEqual({
                address: 'a1',
                name: 'co-agent-x',
                state: 'live',
                agent: 'w1',
                reason: undefined,
            });
            expect(result.value[1]?.reason).toBe('killed');
        }
    });

    it('task functions accept an injected fake backend without init', async () => {
        const calls: string[] = [];
        const fakeBackend: CoAgentBackend = {
            kind: 'fake',
            spawn: async () => {
                calls.push('spawn');
                return { ok: true, value: { backendId: 'x', status: 'running' } };
            },
            sendPrompt: async () => {
                calls.push('sendPrompt');
                return { ok: true, value: undefined };
            },
            read: async () => ({ ok: true, value: '' }),
            getIdentity: async (handle: CoAgentHandle) => ({ ok: true, value: handle }),
            cancel: async () => {
                calls.push('cancel');
                return { ok: true, value: undefined };
            },
            listTerminals: async () => ({ ok: true, value: [] }),
        };
        const fakeOpts: ApiOpts = { backend: fakeBackend };

        await spawnCoAgentTask(baseParams, fakeOpts);
        await messageCoAgentTask({ backendId: 'x', prompt: 'p' }, fakeOpts);
        await closeCoAgentTask({ backendId: 'x' }, fakeOpts);
        await listCoAgentTerminals(fakeOpts);

        expect(calls).toEqual(['spawn', 'sendPrompt', 'cancel']);
    });
});

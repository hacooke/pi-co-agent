import { describe, it, expect, beforeEach } from 'vitest';
import { createBackend, listBackendKinds } from 'pi-co-agent/backends/index.js';
import { HerdrBackend } from 'pi-co-agent/backends/herdr/index.js';
import { buildHarnessCommand, type SpawnCoAgentParams } from 'pi-co-agent/protocol/index.js';
import type { CommandExecutor } from 'pi-co-agent/backends/command-executor.js';
import type { SpawnParams } from 'pi-co-agent/types.js';
import { isOk } from 'pi-co-agent/result.js';

describe('herdr backend - index', () => {
    it('createBackend returns HerdrBackend instance', () => {
        const testExecutor: CommandExecutor = async () => ({
            stdout: '{}',
            stderr: '',
            exitCode: 0,
        });
        const context = {
            executor: testExecutor,
            defaultTimeoutMs: 300000,
            defaultEnv: {},
            defaultCwd: process.cwd(),
        };
        const backend = createBackend('herdr', context);
        expect(backend.kind).toBe('herdr');
        expect(typeof backend.spawn).toBe('function');
        expect(typeof backend.sendPrompt).toBe('function');
        expect(typeof backend.read).toBe('function');
        expect(typeof backend.getIdentity).toBe('function');
        expect(typeof backend.cancel).toBe('function');
    });

    it('listBackendKinds includes herdr', () => {
        expect(listBackendKinds()).toContain('herdr');
    });
});

describe('herdr backend - spawn command generation', () => {
    let captured: string[][];
    let testExecutor: CommandExecutor;

    function createDefaultContext() {
        return {
            executor: testExecutor,
            defaultTimeoutMs: 300000,
            defaultEnv: {},
            defaultCwd: process.cwd(),
        };
    }

    beforeEach(() => {
        captured = [];
        testExecutor = async (args: string[]) => {
            captured.push(args);
            const cmd = args[1]; // args[0] is 'hc'
            if (cmd === 'ls') {
                return { stdout: JSON.stringify({ terminals: [] }), stderr: '', exitCode: 0 };
            }
            if (cmd === 'run') {
                return {
                    stdout: JSON.stringify({
                        address: 'test-terminal-address',
                        agent: 'test-pi-session',
                    }),
                    stderr: '',
                    exitCode: 0,
                };
            }
            if (cmd === 'send') {
                return { stdout: '', stderr: '', exitCode: 0 };
            }
            if (cmd === 'read') {
                return { stdout: 'test output', stderr: '', exitCode: 0 };
            }
            if (cmd === 'kill') {
                return { stdout: '', stderr: '', exitCode: 0 };
            }
            return { stdout: '{}', stderr: '', exitCode: 0 };
        };
    });

    const baseParams: SpawnCoAgentParams = {
        name: 'dev',
        skills: ['my-skill'],
        prompt: 'Do the task',
        directory: '/home/user/project',
        allowedTools: ['read', 'write'],
        piArgs: ['--no-extensions'],
        backendOptions: {
            herdr: { space: 'sp123' },
        },
    };

    it('buildHarnessCommand generates correct pi CLI args', () => {
        const harnessCmd = buildHarnessCommand(baseParams);
        expect(harnessCmd).toEqual([
            'pi',
            '--skill',
            'my-skill',
            '--tools',
            'read,write',
            '--no-extensions',
            '--',
            'Do the task',
        ]);
    });

    it('spawn generates correct hc run command with space label', async () => {
        const backend = new HerdrBackend(createDefaultContext());

        const spawnParams: SpawnParams = {
            name: 'dev',
            directory: '/home/user/project',
            backendOptions: { herdr: { space: 'sp123' } },
        };

        const harnessCmd = buildHarnessCommand(baseParams);
        const result = await backend.spawn(spawnParams, harnessCmd);

        expect(result.ok).toBe(true);
        if (isOk(result)) {
            expect(result.value.backendId).toBe('test-terminal-address');
            expect(result.value.workerId).toBe('test-pi-session');
        }

        // Verify the exact hc run command structure (second call)
        const runCmd = captured.find(c => c[1] === 'run')!;
        expect(runCmd).toBeDefined();

        expect(runCmd[0]).toBe('hc');
        expect(runCmd[1]).toBe('run');
        expect(runCmd[2]).toBe('--bg');
        expect(runCmd[3]).toBe('--json');
        expect(runCmd[4]).toBe('--keep');
        expect(runCmd[5]).toBe('--name');
        expect(runCmd[6]).toMatch(/^"co-agent-dev/);
        expect(runCmd).toContain('--label');
        expect(runCmd).toContain('herdr.space=sp123');
        expect(runCmd).toContain('--no-parent');
        expect(runCmd).toContain('--no-notify');
        expect(runCmd).toContain('--');

        // Verify harnessCmd is passed through
        const dashDashIndex = runCmd.indexOf('--');
        const harnessPart = runCmd.slice(dashDashIndex + 1);
        expect(harnessPart).toContain('--skill');
        expect(harnessPart).toContain('my-skill');
        expect(harnessPart).toContain('--tools');
        expect(harnessPart).toContain('read,write');
        expect(harnessPart).toContain('--no-extensions');
        expect(harnessPart).toContain('Do the task');
    });

    it('spawn respects noParent and noNotify options', async () => {
        const backend = new HerdrBackend(createDefaultContext());

        const spawnParams: SpawnParams = {
            name: 'dev',
            directory: '/home/user/project',
            backendOptions: { herdr: { space: 'sp123', noParent: false, noNotify: false } },
        };

        const harnessCmd = buildHarnessCommand(baseParams);
        await backend.spawn(spawnParams, harnessCmd);

        const runCmd = captured.find(c => c[1] === 'run')!;
        expect(runCmd).not.toContain('--no-parent');
        expect(runCmd).not.toContain('--no-notify');
    });

    it('spawn returns error when hc run fails', async () => {
        const failingExecutor: CommandExecutor = async (args: string[]) => {
            captured.push(args);
            if (args[1] === 'ls') {
                return { stdout: JSON.stringify({ terminals: [] }), stderr: '', exitCode: 0 };
            }
            if (args[1] === 'run') {
                return { stdout: '', stderr: 'hc not found', exitCode: 127 };
            }
            return { stdout: '{}', stderr: '', exitCode: 0 };
        };
        const failingContext = { ...createDefaultContext(), executor: failingExecutor };
        const backend = new HerdrBackend(failingContext);

        const spawnParams: SpawnParams = {
            name: 'dev',
            directory: '/home/user/project',
        };

        const harnessCmd = buildHarnessCommand(baseParams);
        const result = await backend.spawn(spawnParams, harnessCmd);

        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error).toContain('hc run failed');
    });
});

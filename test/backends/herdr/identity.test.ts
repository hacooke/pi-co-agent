import { describe, it, expect, beforeEach } from 'vitest';
import { HerdrBackend } from 'pi-co-agent/backends/herdr/index.js';
import type { CommandExecutor } from 'pi-co-agent/backends/command-executor.js';
import type { CoAgentHandle } from 'pi-co-agent/types.js';
import { isOk } from 'pi-co-agent/result.js';

describe('herdr backend - getIdentity', () => {
    let captured: string[][];
    let testExecutor: CommandExecutor;
    let backend: HerdrBackend;

    function createContext(overrides?: Partial<CommandExecutor>) {
        return {
            executor: testExecutor,
            defaultTimeoutMs: 300000,
            defaultEnv: {},
            defaultCwd: process.cwd(),
            ...overrides,
        };
    }

    beforeEach(() => {
        captured = [];
        testExecutor = async (args: string[]) => {
            captured.push(args);
            return { stdout: JSON.stringify({ terminals: [] }), stderr: '', exitCode: 0 };
        };
        backend = new HerdrBackend(createContext());
    });

    it('generates hc ls --all --json command', async () => {
        const handle: CoAgentHandle = { backendId: 'test-address', status: 'running' };

        const result = await backend.getIdentity(handle);

        expect(captured).toHaveLength(1);
        expect(captured[0]).toEqual(['hc', 'ls', '--all', '--json']);
        expect(result.ok).toBe(true);
        if (isOk(result)) {
            expect(result.value.backendId).toBe('test-address');
            expect(result.value.status).toBe('not_found');
        }
    });

    it('returns running status for live terminal', async () => {
        testExecutor = async () => {
            captured.push(['hc', 'ls', '--all', '--json']);
            return {
                stdout: JSON.stringify({
                    terminals: [{ address: 'test-address', state: 'live', agent: 'session-123' }],
                }),
                stderr: '',
                exitCode: 0,
            };
        };
        backend = new HerdrBackend(createContext());

        const handle: CoAgentHandle = { backendId: 'test-address', status: 'running' };
        const result = await backend.getIdentity(handle);

        expect(result.ok).toBe(true);
        if (isOk(result)) {
            expect(result.value.status).toBe('running');
            expect(result.value.workerId).toBe('session-123');
        }
    });

    it('returns finished status for finished terminal', async () => {
        testExecutor = async () => {
            captured.push(['hc', 'ls', '--all', '--json']);
            return {
                stdout: JSON.stringify({
                    terminals: [
                        {
                            address: 'test-address',
                            state: 'finished',
                            reason: 'exited',
                            agent: 'session-123',
                        },
                    ],
                }),
                stderr: '',
                exitCode: 0,
            };
        };
        backend = new HerdrBackend(createContext());

        const handle: CoAgentHandle = { backendId: 'test-address', status: 'running' };
        const result = await backend.getIdentity(handle);

        expect(result.ok).toBe(true);
        if (isOk(result)) {
            expect(result.value.status).toBe('finished');
        }
    });

    it('returns killed status for killed terminal', async () => {
        testExecutor = async () => {
            captured.push(['hc', 'ls', '--all', '--json']);
            return {
                stdout: JSON.stringify({
                    terminals: [
                        {
                            address: 'test-address',
                            state: 'finished',
                            reason: 'killed',
                            agent: 'session-123',
                        },
                    ],
                }),
                stderr: '',
                exitCode: 0,
            };
        };
        backend = new HerdrBackend(createContext());

        const handle: CoAgentHandle = { backendId: 'test-address', status: 'running' };
        const result = await backend.getIdentity(handle);

        expect(result.ok).toBe(true);
        if (isOk(result)) {
            expect(result.value.status).toBe('killed');
        }
    });

    it('returns not_found when terminal not found', async () => {
        testExecutor = async () => {
            captured.push(['hc', 'ls', '--all', '--json']);
            return { stdout: JSON.stringify({ terminals: [] }), stderr: '', exitCode: 0 };
        };
        backend = new HerdrBackend(createContext());

        const handle: CoAgentHandle = { backendId: 'non-existent', status: 'running' };
        const result = await backend.getIdentity(handle);

        expect(result.ok).toBe(true);
        if (isOk(result)) {
            expect(result.value.status).toBe('not_found');
            expect(result.value.workerId).toBeUndefined();
        }
    });

    it('returns error when hc ls fails', async () => {
        const failingExecutor: CommandExecutor = async () => {
            captured.push(['hc', 'ls', '--all', '--json']);
            return { stdout: '', stderr: 'hc ls failed', exitCode: 1 };
        };
        const failingBackend = new HerdrBackend(createContext({ executor: failingExecutor }));

        const handle: CoAgentHandle = { backendId: 'test-address', status: 'running' };
        const result = await failingBackend.getIdentity(handle);

        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error).toContain('hc ls failed');
    });
});

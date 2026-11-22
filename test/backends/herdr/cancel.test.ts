import { describe, it, expect, beforeEach } from 'vitest';
import { HerdrBackend } from 'pi-co-agent/backends/herdr/index.js';
import type { CommandExecutor } from 'pi-co-agent/backends/command-executor.js';
import type { CoAgentHandle } from 'pi-co-agent/types.js';

describe('herdr backend - cancel', () => {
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
            return { stdout: '', stderr: '', exitCode: 0 };
        };
        backend = new HerdrBackend(createContext());
    });

    it('generates hc kill command with terminal address', async () => {
        const handle: CoAgentHandle = {
            backendId: 'test-terminal-address',
            status: 'running',
        };

        const result = await backend.cancel(handle);

        expect(result.ok).toBe(true);
        expect(captured).toHaveLength(1);
        expect(captured[0]).toEqual(['hc', 'kill', 'test-terminal-address']);
    });

    it('returns error when hc kill fails', async () => {
        const failingExecutor: CommandExecutor = async () => {
            captured.push(['hc', 'kill', 'test-address']);
            return { stdout: '', stderr: 'process not found', exitCode: 1 };
        };
        const failingBackend = new HerdrBackend(createContext({ executor: failingExecutor }));

        const handle: CoAgentHandle = { backendId: 'test-address', status: 'running' };
        const result = await failingBackend.cancel(handle);

        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error).toContain('hc kill failed');
    });
});

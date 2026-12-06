/**
 * Tests for the backend registry.
 */

import { describe, it, expect } from 'vitest';
import { createBackend, listBackendKinds } from 'pi-co-agent/backends/index.js';
import { HerdrBackend } from 'pi-co-agent/backends/herdr/index.js';
import type { CommandExecutor } from 'pi-co-agent/backends/command-executor.js';

const executor: CommandExecutor = async () => ({ stdout: '', stderr: '', exitCode: 0 });
const context = {
    executor,
    defaultTimeoutMs: 300000,
    defaultEnv: {},
    defaultCwd: process.cwd(),
};

describe('backend registry', () => {
    it('createBackend returns a HerdrBackend for the herdr kind', () => {
        const backend = createBackend('herdr', context);
        expect(backend).toBeInstanceOf(HerdrBackend);
        expect(backend.kind).toBe('herdr');
    });

    it('createBackend throws for unknown kinds, listing available kinds', () => {
        expect(() => createBackend('bogus', context)).toThrow(/bogus/);
        expect(() => createBackend('bogus', context)).toThrow(
            new RegExp(Array.from(listBackendKinds()).join(', '))
        );
    });
});

describe('HerdrBackend.spawn tab rename off critical path', () => {
    it('resolves without waiting for tab discovery/rename polling', async () => {
        const slowTabPollExecutor: CommandExecutor = async args => {
            const cmd = args[0];
            if (cmd === 'herdr-app') {
                // Tab discovery polls this; never resolving proves spawn does
                // not await it (a hanging promise would block ~5s otherwise).
                return new Promise(() => {});
            }
            if (args[0] === 'hc') {
                const sub = args[1] ?? '';
                if (sub === 'run') {
                    return {
                        stdout: JSON.stringify({ address: 't-1', agent: 'w-1' }),
                        stderr: '',
                        exitCode: 0,
                    };
                }
                if (sub === 'ls') {
                    return { stdout: JSON.stringify({ terminals: [] }), stderr: '', exitCode: 0 };
                }
            }
            return { stdout: '', stderr: '', exitCode: 0 };
        };
        const backend = new HerdrBackend({
            executor: slowTabPollExecutor,
            defaultTimeoutMs: 300000,
            defaultEnv: {},
            defaultCwd: process.cwd(),
        });

        const startedMs = Date.now();
        const result = await backend.spawn(
            { name: 'dev', directory: '/tmp', backendOptions: { herdr: { space: 'sp123' } } },
            ['pi', '--', 'hi']
        );
        const elapsedMs = Date.now() - startedMs;

        expect(result.ok).toBe(true);
        expect(elapsedMs).toBeLessThan(1500); // hanging tab poll must not block
    });
});

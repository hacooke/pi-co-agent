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

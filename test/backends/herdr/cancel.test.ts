/**
 * Tests for herdr backend cancel - verify hc kill command.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { createHerdrBackend } from '../../../src/backends/herdr/index.js';
import type { CommandExecutor } from '../../../src/backends/herdr/command-executor.js';

describe('herdr backend - cancel', () => {
    let captured: string[][];
    let testExecutor: CommandExecutor;
    let backend: ReturnType<typeof createHerdrBackend>;

    beforeEach(() => {
        captured = [];
        testExecutor = {
            async execute(args) {
                captured.push(args);
                return { stdout: '', stderr: '', exitCode: 0 };
            },
        };
        backend = createHerdrBackend(testExecutor);
    });

    it('generates hc kill command with terminal address', async () => {
        const result = await backend.cancel('co-agent-run-123-node-1-attempt-1');

        expect(result.success).toBe(true);
        expect(captured).toHaveLength(1);
        expect(captured[0]).toEqual(['kill', 'co-agent-run-123-node-1-attempt-1']);
    });

    it('returns error when hc kill fails', async () => {
        let throwError = true;
        const failingExecutor: CommandExecutor = {
            async execute(args) {
                captured.push(args);
                if (throwError) {
                    throw new Error('hc kill failed: process not found');
                }
                return { stdout: '', stderr: '', exitCode: 0 };
            },
        };
        const failingBackend = createHerdrBackend(failingExecutor);

        const result = await failingBackend.cancel('test-address');

        expect(result.success).toBe(false);
        expect(result.error).toContain('hc kill failed');
    });
});

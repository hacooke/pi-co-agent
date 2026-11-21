/**
 * Tests for herdr backend getIdentity - verify hc ls command.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { createHerdrBackend } from '../../../src/backends/herdr/index.js';
import type { CommandExecutor } from '../../../src/backends/herdr/command-executor.js';

describe('herdr backend - getIdentity', () => {
    let captured: string[][];
    let testExecutor: CommandExecutor;
    let backend: ReturnType<typeof createHerdrBackend>;

    beforeEach(() => {
        captured = [];
        testExecutor = {
            async execute(args) {
                captured.push(args);
                return { stdout: JSON.stringify({ terminals: [] }), stderr: '', exitCode: 0 };
            },
        };
        backend = createHerdrBackend(testExecutor);
    });

    it('generates hc ls --all --json command', async () => {
        const result = await backend.getIdentity('test-address');

        expect(captured).toHaveLength(1);
        expect(captured[0]).toEqual(['ls', '--all', '--json']);
        expect(result.backendId).toBe('test-address');
        expect(result.status).toBe('unknown');
    });

    it('returns running status for live terminal', async () => {
        testExecutor = {
            async execute() {
                captured.push(['ls', '--all', '--json']);
                return {
                    stdout: JSON.stringify({
                        terminals: [
                            { address: 'test-address', state: 'running', agent: 'session-123' },
                        ],
                    }),
                    stderr: '',
                    exitCode: 0,
                };
            },
        };
        backend = createHerdrBackend(testExecutor);

        const result = await backend.getIdentity('test-address');

        expect(result.status).toBe('running');
        expect(result.workerId).toBe('session-123');
    });

    it('returns finished status for finished terminal', async () => {
        testExecutor = {
            async execute() {
                captured.push(['ls', '--all', '--json']);
                return {
                    stdout: JSON.stringify({
                        terminals: [
                            { address: 'test-address', state: 'finished', agent: 'session-123' },
                        ],
                    }),
                    stderr: '',
                    exitCode: 0,
                };
            },
        };
        backend = createHerdrBackend(testExecutor);

        const result = await backend.getIdentity('test-address');

        expect(result.status).toBe('finished');
    });

    it('returns killed status for killed terminal', async () => {
        testExecutor = {
            async execute() {
                captured.push(['ls', '--all', '--json']);
                return {
                    stdout: JSON.stringify({
                        terminals: [
                            { address: 'test-address', state: 'killed', agent: 'session-123' },
                        ],
                    }),
                    stderr: '',
                    exitCode: 0,
                };
            },
        };
        backend = createHerdrBackend(testExecutor);

        const result = await backend.getIdentity('test-address');

        expect(result.status).toBe('killed');
    });

    it('returns unknown when terminal not found', async () => {
        testExecutor = {
            async execute() {
                captured.push(['ls', '--all', '--json']);
                return { stdout: JSON.stringify({ terminals: [] }), stderr: '', exitCode: 0 };
            },
        };
        backend = createHerdrBackend(testExecutor);

        const result = await backend.getIdentity('non-existent');

        expect(result.status).toBe('unknown');
        expect(result.workerId).toBeUndefined();
    });

    it('returns unknown when hc ls fails', async () => {
        const failingExecutor: CommandExecutor = {
            async execute() {
                captured.push(['ls', '--all', '--json']);
                throw new Error('hc ls failed');
            },
        };
        const failingBackend = createHerdrBackend(failingExecutor);

        const result = await failingBackend.getIdentity('test-address');

        expect(result.status).toBe('unknown');
    });
});

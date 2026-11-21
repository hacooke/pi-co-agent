/**
 * Tests for herdr backend index exports.
 */

import { describe, it, expect } from 'vitest';
import { herdrBackend, createHerdrBackend } from '../../../src/backends/herdr/index.js';
import type { CommandExecutor } from '../../../src/backends/herdr/command-executor.js';

describe('herdr backend - index', () => {
    it('exports herdrBackend', () => {
        expect(herdrBackend).toBeDefined();
        expect(herdrBackend.name).toBe('herdr');
        expect(typeof herdrBackend.launch).toBe('function');
        expect(typeof herdrBackend.wait).toBe('function');
        expect(typeof herdrBackend.cancel).toBe('function');
        expect(typeof herdrBackend.getIdentity).toBe('function');
        expect(typeof herdrBackend.reconcile).toBe('function');
    });

    it('createHerdrBackend returns backend with custom executor', () => {
        const captured: string[][] = [];
        const testExecutor: CommandExecutor = {
            async execute(args) {
                captured.push(args);
                return {
                    stdout: '{"address": "test", "agent": "session"}',
                    stderr: '',
                    exitCode: 0,
                };
            },
        };

        const backend = createHerdrBackend(testExecutor);
        expect(backend.name).toBe('herdr');
        expect(typeof backend.launch).toBe('function');
        expect(typeof backend.wait).toBe('function');
        expect(typeof backend.cancel).toBe('function');
        expect(typeof backend.getIdentity).toBe('function');
        expect(typeof backend.reconcile).toBe('function');
    });

    it('createHerdrBackend accepts optional bridgePath', () => {
        const testExecutor: CommandExecutor = {
            async execute() {
                return { stdout: '{}', stderr: '', exitCode: 0 };
            },
        };

        const backend = createHerdrBackend(testExecutor, '/custom/bridge.js');
        expect(backend).toBeDefined();
    });

    it('createHerdrBackend stores runId/nodeId/attemptId from launch config for wait', async () => {
        const captured: string[][] = [];
        const testExecutor: CommandExecutor = {
            async execute(args) {
                captured.push(args);
                if (args[0] === 'run') {
                    return {
                        stdout: '{"address": "test-addr", "agent": "test-session"}',
                        stderr: '',
                        exitCode: 0,
                    };
                }
                if (args[0] === 'ls') {
                    return { stdout: '{"terminals": []}', stderr: '', exitCode: 0 };
                }
                return { stdout: '{}', stderr: '', exitCode: 0 };
            },
        };

        const backend = createHerdrBackend(testExecutor, '/mock/bridge.js');

        const config = {
            role: 'dev',
            skillPath: 'my-skill',
            prompt: 'Do the task',
            projectCwd: '/home/user/project',
            allowedTools: ['read', 'write'],
            timeoutMs: 300000,
            paneRetention: 'on-success' as const,
            blockedRecovery: 'manual' as const,
            backendOptions: {
                runId: 'run-456',
                nodeId: 'node-2',
                attemptId: 'attempt-3',
            },
            piArgs: ['--no-extensions'],
            env: {},
        };

        const result = await backend.launch(config);

        expect(result.success).toBe(true);
        expect(result.backendId).toBe('test-addr');

        // Call wait with terminalStates and short timeout to test it uses stored IDs
        const terminalStates = new Set(['completed', 'failed', 'cancelled', 'aborted']);
        const waitResult = await backend.wait(
            'test-addr',
            100, // short timeout to trigger timeout path
            undefined,
            undefined, // should use stored runId
            undefined, // should use stored nodeId
            undefined, // should use stored attemptId
            terminalStates
        );

        // Should timeout but not error - the stored IDs should be used
        expect(waitResult.success).toBe(false);
        expect(waitResult.status).toBe('timeout');
        // Verify the ls command was called (proves wait was invoked)
        const lsCalls = captured.filter(c => c[0] === 'ls');
        expect(lsCalls.length).toBeGreaterThan(0);
    });
});

describe('herdr backend - default herdrBackend (integration style)', () => {
    it('has all required methods', () => {
        expect(herdrBackend.launch).toBeDefined();
        expect(herdrBackend.wait).toBeDefined();
        expect(herdrBackend.cancel).toBeDefined();
        expect(herdrBackend.getIdentity).toBeDefined();
        expect(herdrBackend.reconcile).toBeDefined();
    });

    it('can be imported and used as CoAgentBackend', () => {
        // This tests that the default export works as a CoAgentBackend
        expect(herdrBackend.name).toBe('herdr');
    });
});

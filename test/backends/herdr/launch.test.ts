/**
 * Tests for herdr backend launch - verify command generation.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { createHerdrBackend } from '../../../src/backends/herdr/index.js';
import type { CommandExecutor } from '../../../src/backends/herdr/command-executor.js';
import type { CoAgentConfig } from '../../../src/types.js';

describe('herdr backend - launch', () => {
    let captured: string[][];
    let testExecutor: CommandExecutor;
    let backend: ReturnType<typeof createHerdrBackend>;

    beforeEach(() => {
        captured = [];
        testExecutor = {
            async execute(args) {
                captured.push(args);
                return {
                    stdout: JSON.stringify({
                        address: 'test-terminal-address',
                        agent: 'test-pi-session',
                    }),
                    stderr: '',
                    exitCode: 0,
                };
            },
        };
        // Pass a mock bridge path for testing
        backend = createHerdrBackend(testExecutor, '/mock/bridge/path.js');
    });

    const baseConfig: CoAgentConfig = {
        name: 'dev',
        skillPath: 'my-skill',
        prompt: 'Do the task',
        projectCwd: '/home/user/project',
        allowedTools: ['read', 'write'],
        timeoutMs: 300000,
        paneRetention: 'on-success',
        blockedRecovery: 'manual',
        backendOptions: {
            runId: 'run-123',
            nodeId: 'node-1',
            attemptId: 'attempt-1',
        },
        // Generic pi args - no hardcoded workflow_status or bridge
        piArgs: ['--no-extensions'],
        env: {},
    };

    it('generates correct hc run command with all parameters', async () => {
        const result = await backend.launch(baseConfig);

        expect(result.success).toBe(true);
        expect(result.backendId).toBe('test-terminal-address');
        expect(result.workerId).toBe('test-pi-session');
        expect(result.statusFile).toContain('pi-workflows-co-agent-');

        // Verify the exact command structure
        expect(captured).toHaveLength(1);
        const cmd = captured[0]!;

        expect(cmd[0]).toBe('run');
        expect(cmd[1]).toBe('--json');
        expect(cmd[2]).toBe('--name');
        expect(cmd[3]).toMatch(/^co-agent-run-123-node-1-attempt-$/);
        expect(cmd[4]).toBe('--');
        expect(cmd[5]).toMatch(/pi-workflows-co-agent-wrapper-.*\.sh$/);
        expect(cmd[6]).toBe('--no-extensions');
        expect(cmd[7]).toBe('--skill');
        expect(cmd[8]).toBe('my-skill');
        expect(cmd[9]).toBe('--tools');
        expect(cmd[10]).toBe('read,write');
        expect(cmd[11]).toBe('-e');
        expect(cmd[12]).toBe('/mock/bridge/path.js');
        expect(cmd[13]).toBe('--');
        expect(cmd[14]).toBe('Do the task');
    });

    it('includes allowedTools in command', async () => {
        const configWithTools = { ...baseConfig, allowedTools: ['read', 'write', 'bash'] };
        await backend.launch(configWithTools);

        const cmd = captured[0]!;
        const toolsIndex = cmd.indexOf('--tools');
        expect(cmd[toolsIndex + 1]).toBe('read,write,bash');
    });

    it('uses piArgs from config', async () => {
        const configWithPiArgs = {
            ...baseConfig,
            piArgs: ['--no-extensions', '-e', '/custom/ext.js'],
        };
        await backend.launch(configWithPiArgs);

        const cmd = captured[0]!;
        expect(cmd).toContain('--no-extensions');
        expect(cmd).toContain('-e');
        expect(cmd).toContain('/custom/ext.js');
    });

    it('uses env from config in wrapper script', async () => {
        const configWithEnv = { ...baseConfig, env: { CUSTOM_VAR: 'test-value' } };
        await backend.launch(configWithEnv);

        // The wrapper script should have the env var
        const cmd = captured[0];
        if (!cmd) throw new Error('No command captured');
        const wrapperPath = cmd[5] as string;
        const fs = await import('node:fs');
        const content = fs.readFileSync(wrapperPath, 'utf8');
        expect(content).toContain('export CUSTOM_VAR="test-value"');
    });

    it('uses custom statusFile from config', async () => {
        const customStatusFile = '/tmp/custom-status.json';
        const configWithStatusFile = { ...baseConfig, statusFile: customStatusFile };
        const result = await backend.launch(configWithStatusFile);

        expect(result.statusFile).toBe(customStatusFile);
    });

    it('returns error when no extension provided and default not found', async () => {
        const failingBackend = createHerdrBackend(testExecutor); // no bridge path
        const configNoExt = { ...baseConfig, piArgs: [] }; // no -e flag

        const result = await failingBackend.launch(configNoExt);

        expect(result.success).toBe(false);
        expect(result.error).toContain('No Pi extension provided');
    });

    it('returns error when hc run fails', async () => {
        const failingExecutor: CommandExecutor = {
            async execute() {
                captured.push(['run', '--json', '--name', 'test']);
                return { stdout: '', stderr: 'hc not found', exitCode: 127 };
            },
        };
        const failingBackend = createHerdrBackend(failingExecutor, '/mock/bridge/path.js');

        const result = await failingBackend.launch(baseConfig);

        expect(result.success).toBe(false);
        expect(result.error).toContain('hc run failed');
    });

    it('returns error when hc run output is not valid JSON', async () => {
        const badJsonExecutor: CommandExecutor = {
            async execute() {
                captured.push(['run', '--json', '--name', 'test']);
                return { stdout: 'not json', stderr: '', exitCode: 0 };
            },
        };
        const badJsonBackend = createHerdrBackend(badJsonExecutor, '/mock/bridge/path.js');

        const result = await badJsonBackend.launch(baseConfig);

        expect(result.success).toBe(false);
        expect(result.error).toContain('not valid JSON');
    });

    it('returns error when no terminal address in output', async () => {
        const noAddressExecutor: CommandExecutor = {
            async execute() {
                captured.push(['run', '--json', '--name', 'test']);
                return { stdout: JSON.stringify({}), stderr: '', exitCode: 0 };
            },
        };
        const noAddressBackend = createHerdrBackend(noAddressExecutor, '/mock/bridge/path.js');

        const result = await noAddressBackend.launch(baseConfig);

        expect(result.success).toBe(false);
        expect(result.error).toContain('No terminal address');
    });
});

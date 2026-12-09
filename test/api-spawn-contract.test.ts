/**
 * Tests for the spawn contract: harness command construction (pi binary, env,
 * extension loading) and backend-option merging from resolved config.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    initCoAgentApi,
    buildHarnessCommand,
    spawnCoAgentTask,
    resolveCoAgentStateRoot,
    type ApiOpts,
} from 'pi-co-agent/api.js';
import type { HerdrSpawnResult } from 'pi-co-agent/types.js';
import { InboxStore } from 'pi-co-agent/inbox/index.js';
import { HerdrBackend } from 'pi-co-agent/backends/herdr/index.js';
import type { CommandExecutor } from 'pi-co-agent/backends/command-executor.js';

/** Store whose spawn-record write fails (disk full / permissions) */
class ThrowingMetaStore extends InboxStore {
    override async setMeta(): Promise<void> {
        throw new Error('meta write failed: EACCES');
    }
}

describe('spawn contract', () => {
    const originalEnv = { ...process.env };
    let stateDir: string;
    let captured: string[][];
    let store: InboxStore;
    let opts: ApiOpts;

    function herdrExecutor(): CommandExecutor {
        return async args => {
            captured.push(args);
            const cmd = args[1] ?? '';
            if (cmd === 'ls') {
                return { stdout: JSON.stringify({ terminals: [] }), stderr: '', exitCode: 0 };
            }
            if (cmd === 'run') {
                return {
                    stdout: JSON.stringify({ address: 't-spawn', agent: 'w-1' }),
                    stderr: '',
                    exitCode: 0,
                };
            }
            if (cmd === 'get') {
                return {
                    stdout: JSON.stringify({ address: args[2], name: '', state: 'live' }),
                    stderr: '',
                    exitCode: 0,
                };
            }
            return { stdout: '', stderr: '', exitCode: 0 };
        };
    }

    beforeEach(async () => {
        for (const key of Object.keys(originalEnv)) {
            if (key.startsWith('PI_CO_AGENT_') || key === 'HC_TERMINAL_ID') {
                delete process.env[key];
            }
        }
        stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'co-agent-spawn-'));
        process.env.PI_CO_AGENT_STATE_DIR = stateDir;
        captured = [];
        store = new InboxStore(stateDir);
        opts = { backend: new HerdrBackend({ executor: herdrExecutor() }), inboxStore: store };
        initCoAgentApi({ backend: 'herdr' });
    });

    afterEach(async () => {
        process.env = { ...originalEnv };
        await fs.rm(stateDir, { recursive: true, force: true });
    });

    it('buildHarnessCommand: piBinary, env prefix, --no-extensions, extensions', () => {
        const argv = buildHarnessCommand({
            name: 'dev',
            prompt: 'Do the task',
            skills: ['my-skill'],
            extensions: ['/ext/bridge.js'],
            env: {
                PI_CO_AGENT_STATE_DIR: '/tmp/state-root',
                PI_CO_AGENT_BACKEND: 'herdr',
            },
            piBinary: '/opt/pi/bin/pi',
            noDefaultExtensions: true,
        });

        expect(argv.slice(0, 5)).toEqual([
            'env',
            'PI_CO_AGENT_STATE_DIR=/tmp/state-root',
            'PI_CO_AGENT_BACKEND=herdr',
            '/opt/pi/bin/pi',
            '--no-extensions',
        ]);
        // Explicit extensions still load, plus the pi-co-agent extension
        expect(argv).toContain('-e');
        expect(argv[argv.indexOf('-e') + 1]).toBe('/ext/bridge.js');
        expect(argv.filter(a => a === '-e')).toHaveLength(2);
        expect(argv[argv.indexOf('--skill') + 1]).toBe('my-skill');
        expect(argv.at(-2)).toBe('--');
        expect(argv.at(-1)).toBe('Do the task');
    });

    it('buildHarnessCommand: defaults to pi with no env, and bareHarness drops the extension', () => {
        const plain = buildHarnessCommand({ name: 'dev', prompt: 'p' });
        expect(plain[0]).toBe('pi');
        expect(plain).toContain('-e'); // pi-co-agent extension auto-loaded
        expect(plain).not.toContain('--no-extensions');
        expect(plain).not.toContain('env');

        const bare = buildHarnessCommand({ name: 'dev', prompt: 'p', bareHarness: true });
        expect(bare[0]).toBe('pi');
        expect(bare).not.toContain('-e');
    });

    it('spawn returns inboxKey derived from the returned terminal name', async () => {
        const result = await spawnCoAgentTask(
            { name: 'dev', prompt: 'Do the task', directory: '/tmp' },
            opts
        );

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.value.terminalName).toBe('co-agent-dev');
        expect(result.value.inboxKey).toBe('co-agent-dev');
        // The key written at spawn is the one the child will drain
        expect(await store.hasInbox('co-agent-dev')).toBe(true);
    });

    it('spawn with parentKey records the logical parent and skips terminal detection', async () => {
        process.env.HC_TERMINAL_ID = 't-parent-spawn';

        const result = await spawnCoAgentTask(
            {
                name: 'dev',
                prompt: 'Do the task',
                directory: '/tmp',
                parentKey: 'pi-workflows-run-42',
            },
            opts
        );

        expect(result.ok).toBe(true);
        const meta = await store.getMeta('co-agent-dev');
        expect(meta?.parentKey).toBe('pi-workflows-run-42');
        // parentKey wins: this process's terminal identity is not consulted
        expect(meta?.parent).toBeUndefined();
        // Parent inbox is ready before the child can report
        expect(await store.hasInbox('pi-workflows-run-42')).toBe(true);
        // Protocol preamble is included for a logical parent too
        const runCmd = captured.find(c => c[1] === 'run');
        expect(runCmd!.at(-1)).toContain('You are a co-agent.');
    });

    it('spawn without parentKey detects the terminal parent as before', async () => {
        process.env.HC_TERMINAL_ID = 't-parent-plain';

        await spawnCoAgentTask({ name: 'dev', prompt: 'Do the task', directory: '/tmp' }, opts);

        const meta = await store.getMeta('co-agent-dev');
        expect(meta?.parent).toBe('t-parent-plain');
        expect(meta?.parentKey).toBeUndefined();
    });

    it('spawn merges resolved backendOptions with per-spawn backendOptions', async () => {
        initCoAgentApi({
            backend: 'herdr',
            backendOptions: { herdr: { space: 'sp-config', noNotify: false } },
        });

        const result = await spawnCoAgentTask(
            {
                name: 'dev',
                prompt: 'Do the task',
                directory: '/tmp',
                backendOptions: { herdr: { noParent: false } },
            },
            opts
        );
        expect(result.ok).toBe(true);

        const runCmd = captured.find(c => c[1] === 'run')!;
        // Configured values survive, per-spawn values are layered on top
        expect(runCmd).toContain('--label');
        expect(runCmd[runCmd.indexOf('--label') + 1]).toBe('herdr.space=sp-config');
        expect(runCmd).not.toContain('--no-notify');
        expect(runCmd).not.toContain('--no-parent');
    });

    it('per-spawn backendOptions override the same configured key', async () => {
        initCoAgentApi({
            backend: 'herdr',
            backendOptions: { herdr: { space: 'sp-config', noNotify: false } },
        });

        await spawnCoAgentTask(
            {
                name: 'dev',
                prompt: 'Do the task',
                directory: '/tmp',
                backendOptions: { herdr: { space: 'sp-spawn' } },
            },
            opts
        );

        const runCmd = captured.find(c => c[1] === 'run')!;
        // Same-key override wins; the unmentioned configured key survives.
        expect(runCmd[runCmd.indexOf('--label') + 1]).toBe('herdr.space=sp-spawn');
        expect(runCmd).not.toContain('--no-notify');
    });

    it('spawn without per-spawn backendOptions still uses resolved config', async () => {
        initCoAgentApi({
            backend: 'herdr',
            backendOptions: { herdr: { space: 'sp-only-config' } },
        });

        await spawnCoAgentTask({ name: 'dev', prompt: 'Do the task', directory: '/tmp' }, opts);

        const runCmd = captured.find(c => c[1] === 'run')!;
        expect(runCmd[runCmd.indexOf('--label') + 1]).toBe('herdr.space=sp-only-config');
    });

    it('spawn forwards env, piBinary and noDefaultExtensions into the harness', async () => {
        await spawnCoAgentTask(
            {
                name: 'dev',
                prompt: 'Do the task',
                directory: '/tmp',
                piBinary: '/opt/pi/bin/pi',
                env: { PI_CO_AGENT_STATE_DIR: '/tmp/shared-root' },
                noDefaultExtensions: true,
                extensions: ['/ext/bridge.js'],
            },
            opts
        );

        const runCmd = captured.find(c => c[1] === 'run')!;
        const harness = runCmd.slice(runCmd.indexOf('--') + 1);
        expect(harness[0]).toBe('env');
        expect(harness[1]).toBe('PI_CO_AGENT_STATE_DIR=/tmp/shared-root');
        expect(harness[2]).toBe('PI_CO_AGENT_BACKEND=herdr');
        expect(harness[harness.indexOf('/opt/pi/bin/pi')]).toBe('/opt/pi/bin/pi');
        expect(harness).toContain('--no-extensions');
        expect(harness[harness.indexOf('-e') + 1]).toBe('/ext/bridge.js');
        // Explicit extension + the pi-co-agent extension (still loaded)
        expect(harness.filter(a => a === '-e')).toHaveLength(2);
    });

    it('config stateDir reaches the child as the actual inbox root', async () => {
        const configured = await fs.mkdtemp(path.join(os.tmpdir(), 'co-agent-root-'));
        try {
            initCoAgentApi({ backend: 'herdr', stateDir: configured });
            const configuredStore = new InboxStore(configured);
            const configuredOpts: ApiOpts = {
                backend: new HerdrBackend({ executor: herdrExecutor() }),
                inboxStore: configuredStore,
            };

            await spawnCoAgentTask(
                { name: 'dev', prompt: 'Do the task', directory: '/tmp' },
                configuredOpts
            );

            const runCmd = captured.find(c => c[1] === 'run')!;
            const harness = runCmd.slice(runCmd.indexOf('--') + 1);
            // Forwarded automatically so parent and child cannot disagree.
            expect(harness[0]).toBe('env');
            expect(harness[1]).toBe(`PI_CO_AGENT_STATE_DIR=${configured}`);
            expect(harness[2]).toBe('PI_CO_AGENT_BACKEND=herdr');
            expect(await resolveCoAgentStateRoot()).toBe(configured);
            expect(configuredStore.rootDir).toBe(configured);
        } finally {
            await fs.rm(configured, { recursive: true, force: true });
        }
    });

    it('does not override caller-supplied state root or backend kind env values', async () => {
        await spawnCoAgentTask(
            {
                name: 'dev',
                prompt: 'Do the task',
                directory: '/tmp',
                env: {
                    PI_CO_AGENT_STATE_DIR: '/tmp/caller-chosen-root',
                    PI_CO_AGENT_BACKEND: 'my-backend',
                    PI_CO_AGENT_REPORT_TOOLS: 'caller_report_tool',
                },
            },
            opts
        );

        const runCmd = captured.find(c => c[1] === 'run')!;
        const harness = runCmd.slice(runCmd.indexOf('--') + 1);
        expect(harness[0]).toBe('env');
        expect(harness[1]).toBe('PI_CO_AGENT_STATE_DIR=/tmp/caller-chosen-root');
        expect(harness[2]).toBe('PI_CO_AGENT_BACKEND=my-backend');
        expect(harness.filter(a => a.startsWith('PI_CO_AGENT_STATE_DIR='))).toHaveLength(1);
        expect(harness.filter(a => a.startsWith('PI_CO_AGENT_BACKEND='))).toHaveLength(1);
        expect(harness.filter(a => a.startsWith('PI_CO_AGENT_REPORT_TOOLS='))).toEqual([
            'PI_CO_AGENT_REPORT_TOOLS=caller_report_tool',
        ]);
    });

    it('forwards the resolved report tool names to the child', async () => {
        initCoAgentApi({
            backend: 'herdr',
            reportToolNames: ['workflow_status', 'message_co_agent_parent'],
        });

        await spawnCoAgentTask({ name: 'dev', prompt: 'Do the task', directory: '/tmp' }, opts);

        const runCmd = captured.find(c => c[1] === 'run')!;
        const harness = runCmd.slice(runCmd.indexOf('--') + 1);
        expect(harness).toContain(
            'PI_CO_AGENT_REPORT_TOOLS=["workflow_status","message_co_agent_parent"]'
        );
    });

    it('forwards the default report tool names when config sets none', async () => {
        await spawnCoAgentTask({ name: 'dev', prompt: 'Do the task', directory: '/tmp' }, opts);

        const runCmd = captured.find(c => c[1] === 'run')!;
        const harness = runCmd.slice(runCmd.indexOf('--') + 1);
        expect(harness).toContain(
            'PI_CO_AGENT_REPORT_TOOLS=["message_co_agent_parent","message_co_agent"]'
        );
    });

    it('params.reportToolNames wins over the resolved config list', async () => {
        initCoAgentApi({
            backend: 'herdr',
            reportToolNames: ['config_tool', 'message_co_agent_parent'],
        });

        await spawnCoAgentTask(
            {
                name: 'dev',
                prompt: 'Do the task',
                directory: '/tmp',
                reportToolNames: ['workflow_status', 'message_co_agent_parent'],
            },
            opts
        );

        const runCmd = captured.find(c => c[1] === 'run')!;
        const harness = runCmd.slice(runCmd.indexOf('--') + 1);
        const forwarded = harness.filter(a => a.startsWith('PI_CO_AGENT_REPORT_TOOLS='));
        expect(forwarded).toEqual([
            'PI_CO_AGENT_REPORT_TOOLS=["workflow_status","message_co_agent_parent"]',
        ]);
    });

    it('rejects an invalid parentKey before spawning anything', async () => {
        const result = await spawnCoAgentTask(
            { name: 'dev', prompt: 'Do the task', directory: '/tmp', parentKey: '..' },
            opts
        );

        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error).toContain('invalid parentKey');
        expect(captured.filter(c => c[1] === 'run')).toHaveLength(0);
    });

    it('kills the launched terminal when a parentKey spawn has no terminalName', async () => {
        const kills: string[] = [];
        const result = await spawnCoAgentTask(
            { name: 'dev', prompt: 'Do the task', directory: '/tmp', parentKey: 'runner-r1' },
            {
                backend: {
                    kind: 'no-name',
                    getSelfTerminalId: () => undefined,
                    spawn: async () => ({
                        ok: true,
                        value: { backendId: 't-noname', status: 'running' as const },
                    }),
                    sendPrompt: async () => ({ ok: true, value: undefined }),
                    read: async () => ({ ok: true, value: '' }),
                    getIdentity: async handle => ({ ok: true, value: handle }),
                    getTerminal: async () => ({ ok: false, error: 'not found' }),
                    waitFor: async () => ({ outcome: 'completed' }),
                    interrupt: async () => ({ ok: true, value: undefined }),
                    kill: async handle => {
                        kills.push(handle.backendId);
                        return { ok: true, value: undefined };
                    },
                    listTerminals: async () => ({ ok: true, value: [] }),
                },
                inboxStore: store,
            }
        );

        expect(result.ok).toBe(false);
        if (!result.ok) {
            expect(result.error).toContain('no terminalName');
            expect(result.error).toContain('runner-r1');
            expect(result.error).toContain('terminal was killed');
        }
        expect(kills).toEqual(['t-noname']);
    });

    it('fails the spawn when the parentKey reply path cannot be written', async () => {
        const throwingStore = new ThrowingMetaStore(stateDir);
        const result = await spawnCoAgentTask(
            {
                name: 'dev',
                prompt: 'Do the task',
                directory: '/tmp',
                parentKey: 'runner-r1',
            },
            { backend: new HerdrBackend({ executor: herdrExecutor() }), inboxStore: throwingStore }
        );

        // The child launched, but it can never report: surface that instead of
        // returning a handle the orchestrator would wait on forever.
        expect(result.ok).toBe(false);
        if (!result.ok) {
            expect(result.error).toContain('could not create its reply path');
            expect(result.error).toContain('runner-r1');
            expect(result.error).toContain('t-spawn');
            expect(result.error).toContain('terminal was killed');
        }
        // The launched worker must not be left running with no reply path.
        const killCmd = captured.find(c => c[1] === 'kill');
        expect(killCmd).toEqual(['hc', 'kill', 't-spawn']);
    });

    describe('space resolution integration (exact match only)', () => {
        it('spawn reuses existing space ID when exact directory match exists', async () => {
            const projectDir = '/home/user/project';
            const existingSpaceId = 'sp-existing-123';
            let capturedRunCmd: string[] | undefined;
            let capturedAppLsCalls = 0;

            const executor: CommandExecutor = async args => {
                captured.push(args);
                const cmd = args[0];
                if (cmd === 'herdr-app' && args[1] === 'ls') {
                    capturedAppLsCalls++;
                    return {
                        stdout: JSON.stringify({
                            spaces: [{ id: existingSpaceId, folder: projectDir }],
                        }),
                        stderr: '',
                        exitCode: 0,
                    };
                }
                if (args[0] === 'hc' && args[1] === 'run') {
                    capturedRunCmd = args;
                    return {
                        stdout: JSON.stringify({ address: 't-1', agent: 'w-1' }),
                        stderr: '',
                        exitCode: 0,
                    };
                }
                if (args[0] === 'hc' && args[1] === 'ls') {
                    return { stdout: JSON.stringify({ terminals: [] }), stderr: '', exitCode: 0 };
                }
                return { stdout: '', stderr: '', exitCode: 0 };
            };

            const backend = new HerdrBackend({
                executor,
                defaultTimeoutMs: 300000,
                defaultEnv: {},
                defaultCwd: process.cwd(),
            });

            const result = await backend.spawn(
                { name: 'dev', directory: projectDir, backendOptions: { herdr: {} } },
                ['pi', '--', 'task']
            );

            expect(result.ok).toBe(true);
            expect(capturedRunCmd).toBeDefined();
            const runCmd = capturedRunCmd!;
            // Assert --cwd matches target directory
            const cwdIdx = runCmd.indexOf('--cwd');
            expect(cwdIdx).toBeGreaterThan(0);
            expect(runCmd[cwdIdx + 1]).toBe(projectDir);
            // Assert --label herdr.space= uses the EXISTING space id
            const labelIdx = runCmd.indexOf('--label');
            expect(labelIdx).toBeGreaterThan(0);
            expect(runCmd[labelIdx + 1]).toBe(`herdr.space=${existingSpaceId}`);
            // herdr-app ls called twice: once in deriveSpaceFromDirectory, once in findAndRenameTab (background)
            expect(capturedAppLsCalls).toBe(2);
            // Spawn result should carry the reused space id
            if (result.ok) expect((result.value as HerdrSpawnResult).space).toBe(existingSpaceId);
        });

        it('spawn creates NEW space ID when only parent directory space exists (no exact match)', async () => {
            const projectDir = '/home/user/project';
            const subDir = '/home/user/project/subdir';
            const parentSpaceId = 'sp-parent-456';
            let capturedRunCmd: string[] | undefined;
            let capturedAppLsCalls = 0;

            const executor: CommandExecutor = async args => {
                captured.push(args);
                const cmd = args[0];
                if (cmd === 'herdr-app' && args[1] === 'ls') {
                    capturedAppLsCalls++;
                    // Only parent directory has a space
                    return {
                        stdout: JSON.stringify({
                            spaces: [{ id: parentSpaceId, folder: projectDir }],
                        }),
                        stderr: '',
                        exitCode: 0,
                    };
                }
                if (args[0] === 'hc' && args[1] === 'run') {
                    capturedRunCmd = args;
                    return {
                        stdout: JSON.stringify({ address: 't-2', agent: 'w-2' }),
                        stderr: '',
                        exitCode: 0,
                    };
                }
                if (args[0] === 'hc' && args[1] === 'ls') {
                    return { stdout: JSON.stringify({ terminals: [] }), stderr: '', exitCode: 0 };
                }
                return { stdout: '', stderr: '', exitCode: 0 };
            };

            const backend = new HerdrBackend({
                executor,
                defaultTimeoutMs: 300000,
                defaultEnv: {},
                defaultCwd: process.cwd(),
            });

            const result = await backend.spawn(
                { name: 'dev', directory: subDir, backendOptions: { herdr: {} } },
                ['pi', '--', 'task']
            );

            expect(result.ok).toBe(true);
            expect(capturedRunCmd).toBeDefined();
            const runCmd = capturedRunCmd!;
            // Assert --cwd matches target directory (subDir)
            const cwdIdx = runCmd.indexOf('--cwd');
            expect(cwdIdx).toBeGreaterThan(0);
            expect(runCmd[cwdIdx + 1]).toBe(subDir);
            // Assert --label herdr.space= uses a NEWLY GENERATED space id (sp + 32 hex), NOT parentSpaceId
            const labelIdx = runCmd.indexOf('--label');
            expect(labelIdx).toBeGreaterThan(0);
            const spaceLabel = runCmd[labelIdx + 1];
            expect(spaceLabel).toMatch(/^herdr\.space=sp[0-9a-f]{32}$/);
            expect(spaceLabel).not.toBe(`herdr.space=${parentSpaceId}`);
            // herdr-app ls called twice: once in deriveSpaceFromDirectory, once in findAndRenameTab (background)
            expect(capturedAppLsCalls).toBe(2);
            // Spawn result should carry the new space id
            if (result.ok) {
                expect((result.value as HerdrSpawnResult).space).toMatch(/^sp[0-9a-f]{32}$/);
                expect((result.value as HerdrSpawnResult).space).not.toBe(parentSpaceId);
            }
        });

        it('spawn uses explicit space from backendOptions when provided', async () => {
            const explicitSpaceId = 'sp-explicit-789';
            let capturedRunCmd: string[] | undefined;

            const executor: CommandExecutor = async args => {
                captured.push(args);
                if (args[0] === 'hc' && args[1] === 'run') {
                    capturedRunCmd = args;
                    return {
                        stdout: JSON.stringify({ address: 't-3', agent: 'w-3' }),
                        stderr: '',
                        exitCode: 0,
                    };
                }
                if (args[0] === 'hc' && args[1] === 'ls') {
                    return { stdout: JSON.stringify({ terminals: [] }), stderr: '', exitCode: 0 };
                }
                if (args[0] === 'herdr-app' && args[1] === 'ls') {
                    // Should NOT be called when explicit space is provided
                    return { stdout: JSON.stringify({ spaces: [] }), stderr: '', exitCode: 0 };
                }
                return { stdout: '', stderr: '', exitCode: 0 };
            };

            const backend = new HerdrBackend({
                executor,
                defaultTimeoutMs: 300000,
                defaultEnv: {},
                defaultCwd: process.cwd(),
            });

            const result = await backend.spawn(
                {
                    name: 'dev',
                    directory: '/any/dir',
                    backendOptions: { herdr: { space: explicitSpaceId } },
                },
                ['pi', '--', 'task']
            );

            expect(result.ok).toBe(true);
            expect(capturedRunCmd).toBeDefined();
            const runCmd = capturedRunCmd!;
            const labelIdx = runCmd.indexOf('--label');
            expect(labelIdx).toBeGreaterThan(0);
            expect(runCmd[labelIdx + 1]).toBe(`herdr.space=${explicitSpaceId}`);
            if (result.ok) expect((result.value as HerdrSpawnResult).space).toBe(explicitSpaceId);
        });

        it('spawn generates fresh space ID when herdr-app ls fails (non-zero exit)', async () => {
            const subDir = '/home/user/project/subdir';
            let capturedRunCmd: string[] | undefined;
            let capturedAppLsCalls = 0;

            const executor: CommandExecutor = async args => {
                captured.push(args);
                const cmd = args[0];
                if (cmd === 'herdr-app' && args[1] === 'ls') {
                    capturedAppLsCalls++;
                    // Simulate herdr-app ls failure
                    return { stdout: '', stderr: 'herdr-app not running', exitCode: 1 };
                }
                if (args[0] === 'hc' && args[1] === 'run') {
                    capturedRunCmd = args;
                    return {
                        stdout: JSON.stringify({ address: 't-4', agent: 'w-4' }),
                        stderr: '',
                        exitCode: 0,
                    };
                }
                if (args[0] === 'hc' && args[1] === 'ls') {
                    return { stdout: JSON.stringify({ terminals: [] }), stderr: '', exitCode: 0 };
                }
                return { stdout: '', stderr: '', exitCode: 0 };
            };

            const backend = new HerdrBackend({
                executor,
                defaultTimeoutMs: 300000,
                defaultEnv: {},
                defaultCwd: process.cwd(),
            });

            const result = await backend.spawn(
                { name: 'dev', directory: subDir, backendOptions: { herdr: {} } },
                ['pi', '--', 'task']
            );

            expect(result.ok).toBe(true);
            expect(capturedRunCmd).toBeDefined();
            const runCmd = capturedRunCmd!;
            const cwdIdx = runCmd.indexOf('--cwd');
            expect(cwdIdx).toBeGreaterThan(0);
            expect(runCmd[cwdIdx + 1]).toBe(subDir);
            // Assert --label uses a NEWLY GENERATED space id
            const labelIdx = runCmd.indexOf('--label');
            expect(labelIdx).toBeGreaterThan(0);
            const spaceLabel = runCmd[labelIdx + 1];
            expect(spaceLabel).toMatch(/^herdr\.space=sp[0-9a-f]{32}$/);
            // herdr-app ls called twice: once in deriveSpaceFromDirectory, once in findAndRenameTab (background)
            expect(capturedAppLsCalls).toBe(2);
            if (result.ok) {
                expect((result.value as HerdrSpawnResult).space).toMatch(/^sp[0-9a-f]{32}$/);
            }
        });
    });

    describe('allowedTools merging with reporting tools', () => {
        it('merges report tools and drain_inbox, trimming and deduping', async () => {
            await spawnCoAgentTask(
                {
                    name: 'dev',
                    prompt: 'Do the task',
                    directory: '/tmp',
                    allowedTools: ['read', 'write', 'drain_inbox', ' read '],
                },
                opts
            );

            const runCmd = captured.find(c => c[1] === 'run')!;
            const harness = runCmd.slice(runCmd.indexOf('--') + 1);
            const toolsIndex = harness.indexOf('--tools');
            expect(harness[toolsIndex + 1]).toBe(
                'read,write,drain_inbox,message_co_agent_parent,message_co_agent'
            );
        });

        it('a custom vocabulary keeps message_co_agent_parent out', async () => {
            initCoAgentApi({ backend: 'herdr', reportToolNames: ['workflow_status'] });

            await spawnCoAgentTask(
                {
                    name: 'dev',
                    prompt: 'Do the task',
                    directory: '/tmp',
                    allowedTools: ['read', 'write'],
                },
                opts
            );

            const runCmd = captured.find(c => c[1] === 'run')!;
            const harness = runCmd.slice(runCmd.indexOf('--') + 1);
            const toolsIndex = harness.indexOf('--tools');
            expect(harness[toolsIndex + 1]).toBe('read,write,workflow_status,drain_inbox');
        });

        it('no allowedTools means no --tools flag; report tools go via env', async () => {
            await spawnCoAgentTask({ name: 'dev', prompt: 'Do the task', directory: '/tmp' }, opts);

            const runCmd = captured.find(c => c[1] === 'run')!;
            const harness = runCmd.slice(runCmd.indexOf('--') + 1);
            expect(harness).not.toContain('--tools');
            expect(harness).toContain(
                'PI_CO_AGENT_REPORT_TOOLS=["message_co_agent_parent","message_co_agent"]'
            );
        });
    });
});

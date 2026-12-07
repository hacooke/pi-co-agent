/**
 * Tests for config loading (files + env vars).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadCoAgentConfig, resolveCoAgentConfig } from 'pi-co-agent/config.js';

const ENV_KEYS = [
    'PI_CO_AGENT_BACKEND',
    'PI_CO_AGENT_TIMEOUT_MS',
    'PI_CO_AGENT_CWD',
    'PI_CO_AGENT_DEFAULT_ENV',
    'PI_CO_AGENT_BACKEND_OPTIONS',
    'PI_CO_AGENT_STATE_DIR',
    'PI_CO_AGENT_REPORT_TOOLS',
] as const;

describe('config', () => {
    const originalEnv = { ...process.env };
    const originalCwd = process.cwd();
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'co-agent-config-'));
        process.chdir(tmpDir);
        for (const key of ENV_KEYS) delete process.env[key];
    });

    afterEach(() => {
        process.chdir(originalCwd);
        process.env = { ...originalEnv };
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('loads project-local .pi/co-agent.json', () => {
        fs.mkdirSync(path.join(tmpDir, '.pi'));
        fs.writeFileSync(
            path.join(tmpDir, '.pi', 'co-agent.json'),
            JSON.stringify({ backend: 'herdr', defaultTimeoutMs: 1000 })
        );

        const config = loadCoAgentConfig();
        expect(config.backend).toBe('herdr');
        expect(config.defaultTimeoutMs).toBe(1000);
    });

    it('env vars override file values', () => {
        fs.mkdirSync(path.join(tmpDir, '.pi'));
        fs.writeFileSync(
            path.join(tmpDir, '.pi', 'co-agent.json'),
            JSON.stringify({ backend: 'herdr', defaultTimeoutMs: 1000 })
        );
        process.env.PI_CO_AGENT_TIMEOUT_MS = '5000';
        process.env.PI_CO_AGENT_CWD = '/somewhere/else';

        const config = loadCoAgentConfig();
        expect(config.backend).toBe('herdr'); // from file, not overridden
        expect(config.defaultTimeoutMs).toBe(5000); // env wins
        expect(config.defaultCwd).toBe('/somewhere/else');
    });

    it('skips malformed JSON files', () => {
        fs.mkdirSync(path.join(tmpDir, '.pi'));
        fs.writeFileSync(path.join(tmpDir, '.pi', 'co-agent.json'), 'not json{');

        expect(() => loadCoAgentConfig()).not.toThrow();
        expect(loadCoAgentConfig()).toEqual({});
    });

    it('resolveCoAgentConfig applies defaults to empty config', () => {
        const resolved = resolveCoAgentConfig({});
        expect(resolved.backend).toBe('herdr');
        expect(resolved.defaultTimeoutMs).toBe(300000);
        expect(resolved.defaultCwd).toBe(process.cwd());
        expect(resolved.defaultEnv).toEqual({});
        expect(resolved.backendOptions).toEqual({});
        expect(resolved.reportToolNames).toEqual(['message_co_agent_parent', 'message_co_agent']);
    });

    it('parses reportToolNames from a JSON array env value', () => {
        process.env.PI_CO_AGENT_REPORT_TOOLS = '["workflow_status", "message_co_agent_parent"]';
        expect(loadCoAgentConfig().reportToolNames).toEqual([
            'workflow_status',
            'message_co_agent_parent',
        ]);
    });

    it('parses reportToolNames from a comma-separated env value', () => {
        process.env.PI_CO_AGENT_REPORT_TOOLS = ' workflow_status , message_co_agent_parent , ';
        expect(loadCoAgentConfig().reportToolNames).toEqual([
            'workflow_status',
            'message_co_agent_parent',
        ]);
    });

    it('ignores malformed reportToolNames env values', () => {
        for (const raw of ['["workflow_status"', '[]', '  ,  ', '["a", 7]', '[1]']) {
            process.env.PI_CO_AGENT_REPORT_TOOLS = raw;
            expect(loadCoAgentConfig()).toEqual({});
        }
    });

    it('reportToolNames from a config file are normalized; bad shapes rejected whole', () => {
        fs.mkdirSync(path.join(tmpDir, '.pi'));
        const configPath = path.join(tmpDir, '.pi', 'co-agent.json');
        fs.writeFileSync(
            configPath,
            JSON.stringify({ reportToolNames: [' workflow_status ', '', 'story_status'] })
        );
        expect(resolveCoAgentConfig(loadCoAgentConfig()).reportToolNames).toEqual([
            'workflow_status',
            'story_status',
        ]);

        // One rule for every source: a non-string entry rejects the whole list
        // rather than half-applying it (env and file behave identically).
        for (const bad of [
            [' workflow_status ', '', 7],
            ['workflow_status', { name: 'x' }],
        ]) {
            fs.writeFileSync(configPath, JSON.stringify({ reportToolNames: bad }));
            expect(resolveCoAgentConfig(loadCoAgentConfig()).reportToolNames).toEqual([
                'message_co_agent_parent',
                'message_co_agent',
            ]);
        }

        fs.writeFileSync(configPath, JSON.stringify({ reportToolNames: 'not-a-list' }));
        expect(resolveCoAgentConfig(loadCoAgentConfig()).reportToolNames).toEqual([
            'message_co_agent_parent',
            'message_co_agent',
        ]);

        fs.writeFileSync(configPath, JSON.stringify({ reportToolNames: [] }));
        expect(resolveCoAgentConfig(loadCoAgentConfig()).reportToolNames).toEqual([
            'message_co_agent_parent',
            'message_co_agent',
        ]);
    });

    it('no file and no env yields empty config', () => {
        expect(loadCoAgentConfig()).toEqual({});
    });
});

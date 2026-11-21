/**
 * Tests for herdr backend naming conventions.
 */

import { describe, it, expect } from 'vitest';
import {
    coAgentTerminalName,
    coAgentStatusFilePath,
    coAgentWrapperScriptPath,
    coAgentStatusPointerPath,
} from '../../../src/backends/herdr/naming.js';

describe('herdr backend - naming', () => {
    it('generates valid terminal name within 32 chars', () => {
        const name = coAgentTerminalName('run-123', 'node-1', 'attempt-1');
        // 32 char limit truncates the end
        expect(name).toBe('co-agent-run-123-node-1-attempt-');
        expect(name.length).toBeLessThanOrEqual(32);
    });

    it('lowercases and sanitizes terminal name', () => {
        const name = coAgentTerminalName('RUN-123', 'NODE-1', 'ATTEMPT-1');
        expect(name).toBe('co-agent-run-123-node-1-attempt-');
    });

    it('truncates long terminal names to 32 chars', () => {
        const name = coAgentTerminalName('very-long-run-id-that-exceeds-limits', 'node', 'attempt');
        expect(name.length).toBeLessThanOrEqual(32);
        expect(name.startsWith('co-agent-')).toBe(true);
    });

    it('strips invalid characters from terminal name', () => {
        const name = coAgentTerminalName('run@123', 'node#1', 'attempt!1');
        expect(name).not.toContain('@');
        expect(name).not.toContain('#');
        expect(name).not.toContain('!');
    });

    it('generates status file path in temp dir', () => {
        const path = coAgentStatusFilePath('run-123', 'node-1', 'attempt-1');
        expect(path).toContain('pi-workflows-co-agent-');
        expect(path).toContain('run-123-node-1-attempt-1');
        expect(path.endsWith('.json')).toBe(true);
    });

    it('generates wrapper script path in temp dir', () => {
        const path = coAgentWrapperScriptPath('run-123', 'node-1', 'attempt-1');
        expect(path).toContain('pi-workflows-co-agent-wrapper-');
        expect(path).toContain('run-123-node-1-attempt-1');
        expect(path.endsWith('.sh')).toBe(true);
    });

    it('generates pointer path in home cache', () => {
        const path = coAgentStatusPointerPath();
        expect(path).toContain('.cache');
        expect(path).toContain('pi-workflows-co-agent-status-file');
    });
});

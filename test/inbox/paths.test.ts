/**
 * Tests for inbox state-root resolution: config/env precedence, single flat
 * root shared by all projects (no per-cwd scoping — see paths.ts rationale).
 */

import { describe, it, expect, afterEach } from 'vitest';
import { resolveStateRoot } from 'pi-co-agent/inbox/paths.js';

describe('inbox paths', () => {
    const originalEnv = { ...process.env };

    afterEach(() => {
        process.env = originalEnv;
    });

    it('explicit configured dir wins over env and XDG default', async () => {
        process.env.PI_CO_AGENT_STATE_DIR = '/tmp/from-env';
        expect(await resolveStateRoot('/tmp/from-config')).toBe('/tmp/from-config');
    });

    it('env override wins over XDG default', async () => {
        process.env.PI_CO_AGENT_STATE_DIR = '/tmp/from-env';
        expect(await resolveStateRoot(undefined)).toBe('/tmp/from-env');
    });

    it('XDG default is one flat root, shared regardless of cwd/project', async () => {
        delete process.env.PI_CO_AGENT_STATE_DIR;
        process.env.XDG_STATE_HOME = '/xdg-state';
        expect(await resolveStateRoot(undefined)).toBe('/xdg-state/pi-co-agent');
    });

    it('falls back to ~/.local/state when XDG_STATE_HOME is unset', async () => {
        delete process.env.PI_CO_AGENT_STATE_DIR;
        delete process.env.XDG_STATE_HOME;
        expect(await resolveStateRoot(undefined)).toBe(
            `/home/${process.env.USER ?? 'harry'}/.local/state/pi-co-agent`
        );
    });
});

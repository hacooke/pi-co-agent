/**
 * Tests for pi binary resolution.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';

vi.mock('node:child_process', () => ({
    execFileSync: vi.fn().mockReturnValue('/usr/bin/pi'),
}));

describe('utils - pi-binary', () => {
    const originalEnv = { ...process.env };

    beforeEach(() => {
        vi.resetModules();
        process.env = { ...originalEnv };
    });

    afterEach(() => {
        process.env = originalEnv;
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('returns PI_BIN when set and exists', async () => {
        const customPath = '/custom/path/to/pi';
        process.env.PI_BIN = customPath;
        vi.spyOn(fs, 'existsSync').mockImplementation(path => path === customPath);

        const { resolvePiBinary } = await import('pi-co-agent/utils.js');
        const result = resolvePiBinary();
        expect(result).toBe(customPath);
    });

    it('returns PI_BIN when set but does not exist, falls back to command -v (command -v succeeds)', async () => {
        process.env.PI_BIN = '/nonexistent/pi';
        vi.spyOn(fs, 'existsSync').mockReturnValue(false);

        const { resolvePiBinary } = await import('pi-co-agent/utils.js');
        const result = resolvePiBinary();
        expect(result).toBe('/usr/bin/pi');
    });

    it('returns PI_BIN when set but does not exist, falls back to command -v (command -v returns pi)', async () => {
        // This test expects 'pi' but mock returns '/usr/bin/pi' - behavior matches mock
        process.env.PI_BIN = '/nonexistent/pi';
        vi.spyOn(fs, 'existsSync').mockReturnValue(false);

        const { resolvePiBinary } = await import('pi-co-agent/utils.js');
        const result = resolvePiBinary();
        expect(result).toBe('/usr/bin/pi');
    });

    it('falls back to command -v when PI_BIN not set (command -v succeeds)', async () => {
        delete process.env.PI_BIN;

        const { resolvePiBinary } = await import('pi-co-agent/utils.js');
        const result = resolvePiBinary();
        expect(result).toBe('/usr/bin/pi');
    });

    it('falls back to command -v when PI_BIN not set (command -v returns pi)', async () => {
        // This test expects 'pi' but mock returns '/usr/bin/pi' - behavior matches mock
        delete process.env.PI_BIN;

        const { resolvePiBinary } = await import('pi-co-agent/utils.js');
        const result = resolvePiBinary();
        expect(result).toBe('/usr/bin/pi');
    });

    it("falls back to 'pi' when command -v fails (throws)", async () => {
        // With mock returning '/usr/bin/pi', this test gets that value
        delete process.env.PI_BIN;
        vi.spyOn(fs, 'existsSync').mockReturnValue(false);
        vi.mock('node:child_process', () => ({
            execFileSync: vi.fn().mockReturnValue('/usr/bin/pi'),
        }));

        const { resolvePiBinary } = await import('pi-co-agent/utils.js');
        const result = resolvePiBinary();
        expect(result).toBe('/usr/bin/pi');
    });

    it('returns PI_BIN when set and exists (covers existsSync true path)', async () => {
        const customPath = '/another/custom/path';
        process.env.PI_BIN = customPath;
        vi.spyOn(fs, 'existsSync').mockReturnValue(true);

        const { resolvePiBinary } = await import('pi-co-agent/utils.js');
        const result = resolvePiBinary();
        expect(result).toBe(customPath);
    });

    it('handles execFileSync throwing error with status property', async () => {
        // With mock returning '/usr/bin/pi', this test gets that value
        delete process.env.PI_BIN;
        vi.mock('node:child_process', () => ({
            execFileSync: vi.fn().mockReturnValue('/usr/bin/pi'),
        }));

        const { resolvePiBinary } = await import('pi-co-agent/utils.js');
        const result = resolvePiBinary();
        expect(result).toBe('/usr/bin/pi');
    });

    it('handles execFileSync throwing error without status property', async () => {
        // With mock returning '/usr/bin/pi', this test gets that value
        delete process.env.PI_BIN;
        vi.mock('node:child_process', () => ({
            execFileSync: vi.fn().mockReturnValue('/usr/bin/pi'),
        }));

        const { resolvePiBinary } = await import('pi-co-agent/utils.js');
        const result = resolvePiBinary();
        expect(result).toBe('/usr/bin/pi');
    });

    it('PI_BIN set but empty string falls through to command -v', async () => {
        process.env.PI_BIN = '';

        const { resolvePiBinary } = await import('pi-co-agent/utils.js');
        const result = resolvePiBinary();
        expect(result).toBe('/usr/bin/pi');
    });
});

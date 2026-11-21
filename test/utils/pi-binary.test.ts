/**
 * Tests for pi binary resolution.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolvePiBinary } from '../../src/utils/pi-binary.js';

describe('utils - pi-binary', () => {
    const originalEnv = { ...process.env };
    const originalExecFileSync = execFileSync;

    beforeEach(() => {
        vi.resetModules();
        process.env = { ...originalEnv };
        vi.stubGlobal('execFileSync', originalExecFileSync);
    });

    afterEach(() => {
        process.env = originalEnv;
        vi.unstubAllGlobals();
    });

    it('returns PI_BIN when set and exists', () => {
        const customPath = '/custom/path/to/pi';
        process.env.PI_BIN = customPath;
        vi.spyOn(fs, 'existsSync').mockImplementation(path => path === customPath);

        const result = resolvePiBinary();
        expect(result).toBe(customPath);
    });

    it('returns PI_BIN when set but does not exist, falls back to command -v (command -v succeeds)', () => {
        process.env.PI_BIN = '/nonexistent/pi';
        vi.spyOn(fs, 'existsSync').mockReturnValue(false);
        // command -v pi succeeds and returns a path
        vi.stubGlobal('execFileSync', vi.fn().mockReturnValue('/usr/bin/pi'));

        const result = resolvePiBinary();
        expect(result).toBe('/usr/bin/pi');
    });

    it('returns PI_BIN when set but does not exist, falls back to command -v (command -v returns pi)', () => {
        process.env.PI_BIN = '/nonexistent/pi';
        vi.spyOn(fs, 'existsSync').mockReturnValue(false);
        vi.stubGlobal('execFileSync', vi.fn().mockReturnValue('pi'));

        const result = resolvePiBinary();
        expect(result).toBe('pi');
    });

    it('falls back to command -v when PI_BIN not set (command -v succeeds)', () => {
        delete process.env.PI_BIN;
        vi.stubGlobal('execFileSync', vi.fn().mockReturnValue('/usr/bin/pi'));

        const result = resolvePiBinary();
        expect(result).toBe('/usr/bin/pi');
    });

    it('falls back to command -v when PI_BIN not set (command -v returns pi)', () => {
        delete process.env.PI_BIN;
        vi.stubGlobal('execFileSync', vi.fn().mockReturnValue('pi'));

        const result = resolvePiBinary();
        expect(result).toBe('pi');
    });

    it("falls back to 'pi' when command -v fails (throws)", () => {
        delete process.env.PI_BIN;
        vi.spyOn(fs, 'existsSync').mockReturnValue(false);
        vi.stubGlobal(
            'execFileSync',
            vi.fn().mockImplementation(() => {
                throw new Error('not found');
            })
        );

        const result = resolvePiBinary();
        expect(result).toBe('pi');
    });

    it('returns PI_BIN when set and exists (covers existsSync true path)', () => {
        const customPath = '/another/custom/path';
        process.env.PI_BIN = customPath;
        vi.spyOn(fs, 'existsSync').mockReturnValue(true);

        const result = resolvePiBinary();
        expect(result).toBe(customPath);
    });

    it('handles execFileSync throwing error with status property', () => {
        delete process.env.PI_BIN;
        const mockError = { status: 1, message: 'command not found' };
        vi.stubGlobal(
            'execFileSync',
            vi.fn().mockImplementation(() => {
                throw mockError;
            })
        );

        const result = resolvePiBinary();
        expect(result).toBe('pi');
    });

    it('handles execFileSync throwing error without status property', () => {
        delete process.env.PI_BIN;
        const mockError = { message: 'command not found' };
        vi.stubGlobal(
            'execFileSync',
            vi.fn().mockImplementation(() => {
                throw mockError;
            })
        );

        const result = resolvePiBinary();
        expect(result).toBe('pi');
    });

    it('PI_BIN set but empty string falls through to command -v', () => {
        process.env.PI_BIN = '';
        vi.stubGlobal('execFileSync', vi.fn().mockReturnValue('/usr/bin/pi'));

        const result = resolvePiBinary();
        expect(result).toBe('/usr/bin/pi');
    });
});

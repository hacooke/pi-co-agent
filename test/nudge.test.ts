/**
 * Tests for the quiet-run nudge decision (delivery-assurance safety net).
 */

import { describe, it, expect } from 'vitest';
import {
    CO_AGENT_NUDGE,
    MAX_QUIET_RUN_NUDGES,
    shouldNudgeQuietRun,
    type NudgeState,
} from 'pi-co-agent/api.js';

describe('shouldNudgeQuietRun', () => {
    const base: NudgeState = {
        mailInjected: false,
        coAgentToolUsedSinceLastSettle: false,
        quietRunNudgesSent: 0,
        isSpawnedCoAgent: true,
    };

    it('nudges a quiet run of a spawned co-agent', () => {
        expect(shouldNudgeQuietRun(base)).toBe(true);
    });

    it('never nudges non-spawned sessions (parents, standalone)', () => {
        expect(shouldNudgeQuietRun({ ...base, isSpawnedCoAgent: false })).toBe(false);
    });

    it('skips the nudge when mail was just injected', () => {
        expect(shouldNudgeQuietRun({ ...base, mailInjected: true })).toBe(false);
    });

    it('skips the nudge after any co-agent tool use since the last settle', () => {
        expect(shouldNudgeQuietRun({ ...base, coAgentToolUsedSinceLastSettle: true })).toBe(false);
    });

    it('is bounded: stops after MAX_QUIET_RUN_NUDGES consecutive quiet runs', () => {
        for (let sent = 0; sent < MAX_QUIET_RUN_NUDGES; sent++) {
            expect(shouldNudgeQuietRun({ ...base, quietRunNudgesSent: sent })).toBe(true);
        }
        expect(shouldNudgeQuietRun({ ...base, quietRunNudgesSent: MAX_QUIET_RUN_NUDGES })).toBe(
            false
        );
    });

    it('nudge text covers the three legitimate outcomes', () => {
        expect(CO_AGENT_NUDGE).toContain("type 'report'");
        expect(CO_AGENT_NUDGE).toContain("type 'steer'");
        expect(CO_AGENT_NUDGE).toContain('set_co_agent_status');
        expect(CO_AGENT_NUDGE).toContain('does NOT reach your parent');
    });
});

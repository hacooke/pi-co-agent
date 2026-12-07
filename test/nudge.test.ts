/**
 * Tests for the quiet-run nudge decision (delivery-assurance safety net).
 */

import { describe, it, expect } from 'vitest';
import {
    CO_AGENT_NUDGE,
    MAX_QUIET_RUN_NUDGES,
    shouldNudgeQuietRun,
    buildCoAgentNudge,
    selectNudgeReportTool,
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
        expect(CO_AGENT_NUDGE).toContain("type 'steer'");
        expect(CO_AGENT_NUDGE).toContain('does NOT reach your parent');
    });

    it('default nudge text is exactly the historical wording, naming message_co_agent_parent', () => {
        // Full literal: any wording drift in the default nudge must fail here.
        expect(buildCoAgentNudge()).toBe(
            'Reminder: text you print does NOT reach your parent - only message_co_agent_parent does. ' +
                "If the task is fully complete, send your final report via message_co_agent_parent with type 'report'. " +
                "If you need information or approval, ask via message_co_agent_parent with type 'steer' and wait for the reply. " +
                "If you are deliberately idle (e.g. waiting on something outside this task), say so via message_co_agent_parent with type 'steer' so your parent knows."
        );
        expect(CO_AGENT_NUDGE).toBe(buildCoAgentNudge());
    });

    it('nudge text names a configured report tool', () => {
        const text = buildCoAgentNudge('workflow_status');
        expect(text).toContain('only workflow_status does');
        expect(text).toContain("via workflow_status with type 'report'");
        expect(text).not.toContain('message_co_agent_parent');
    });
});

describe('selectNudgeReportTool', () => {
    it('falls back to the default wording with no configured tools', () => {
        expect(selectNudgeReportTool()).toBeUndefined();
        expect(selectNudgeReportTool([])).toBeUndefined();
    });

    it('names the first configured tool: selection is order-based', () => {
        expect(selectNudgeReportTool(['my_report_tool', 'another_tool'])).toBe('my_report_tool');
        // No built-in preference: a downstream tool only wins when the caller
        // puts it first, and it does not win when listed second.
        expect(selectNudgeReportTool(['message_co_agent', 'workflow_status'])).toBe(
            'message_co_agent'
        );
        expect(selectNudgeReportTool(['workflow_status', 'message_co_agent_parent'])).toBe(
            'workflow_status'
        );
        expect(selectNudgeReportTool(['message_co_agent_parent', 'message_co_agent'])).toBe(
            'message_co_agent_parent'
        );
    });
});

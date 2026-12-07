/**
 * Typed wait outcomes: herdr reports `status: { app, state }`, and wait
 * failures carry a structural outcome instead of relying on error prose
 * (whose prefix contains "timed out" for every failure).
 */

import { describe, it, expect } from 'vitest';
import { HerdrBackend } from 'pi-co-agent/backends/herdr/index.js';
import { formatTerminalLine } from 'pi-co-agent/tools/index.js';
import type { CommandExecutor } from 'pi-co-agent/backends/command-executor.js';
import type { BackendContext, CoAgentHandle, TerminalInfo } from 'pi-co-agent/types.js';

const handle: CoAgentHandle = { backendId: 't-1', status: 'running' };

function backendWith(executor: CommandExecutor): HerdrBackend {
    const context: BackendContext = {
        executor,
        defaultTimeoutMs: 300_000,
        defaultEnv: {},
        defaultCwd: process.cwd(),
    };
    return new HerdrBackend(context);
}

describe('herdr typed wait outcome', () => {
    it('reports completed when hc wait exits 0', async () => {
        const backend = backendWith(async () => ({
            stdout: '',
            stderr: '',
            exitCode: 0,
        }));

        await expect(backend.waitFor(handle)).resolves.toEqual({ outcome: 'completed' });
    });

    it('reports fault for an immediate transport failure despite herdr wording', async () => {
        const backend = backendWith(async () => ({
            stdout: '',
            stderr: 'connection reset by peer',
            exitCode: 1,
        }));

        const result = await backend.waitFor(handle);
        expect(result.outcome).toBe('fault');
        expect(result.error).toBe('hc wait failed: connection reset by peer');
    });

    it('reports timeout structurally when the requested budget elapsed', async () => {
        const backend = backendWith(async () => {
            await new Promise(resolve => setTimeout(resolve, 30));
            return { stdout: '', stderr: 'deadline exceeded', exitCode: 1 };
        });

        const result = await backend.waitFor(handle, { timeoutMs: 20 });
        expect(result.outcome).toBe('timeout');
        expect(result.error).toContain('hc wait timed out');
    });

    it('reports fault when the supervisor had to kill a hung hc wait', async () => {
        const backend = backendWith(async () => {
            await new Promise(resolve => setTimeout(resolve, 30));
            // `hc wait` enforces its own --timeout; being killed means it hung.
            return { stdout: '', stderr: '', exitCode: 143, killed: true, signal: 'SIGTERM' };
        });

        const result = await backend.waitFor(handle, { timeoutMs: 20 });

        expect(result.outcome).toBe('fault');
        expect(result.error).toContain('was killed (SIGTERM)');
    });

    it('reports aborted when the executor is cancelled by the signal', async () => {
        const controller = new AbortController();
        const backend = backendWith(async () => {
            controller.abort();
            return { stdout: '', stderr: 'aborted', exitCode: 130, aborted: true };
        });

        const result = await backend.waitFor(handle, { signal: controller.signal });
        expect(result.outcome).toBe('aborted');
    });
});

describe('herdr status normalization', () => {
    it('reads status.state for working, idle and done', async () => {
        for (const state of ['working', 'idle', 'done'] as const) {
            const backend = backendWith(async () => ({
                stdout: JSON.stringify({
                    address: 't-1',
                    name: 'co-agent-dev',
                    state: 'live',
                    status: { app: 'pi', state },
                    turn: 4,
                }),
                stderr: '',
                exitCode: 0,
            }));

            const result = await backend.getTerminal(handle);
            expect(result.ok).toBe(true);
            if (!result.ok) return;
            expect(result.value.agentStatus).toBe(state);
            expect(result.value.turn).toBe(4);
        }
    });

    it('keeps finished/killed reason and omits agentStatus when not live', async () => {
        const backend = backendWith(async () => ({
            stdout: JSON.stringify({
                address: 't-1',
                name: 'co-agent-dev',
                state: 'finished',
                reason: 'killed',
            }),
            stderr: '',
            exitCode: 0,
        }));

        const result = await backend.getTerminal(handle);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.value.state).toBe('finished');
        expect(result.value.reason).toBe('killed');
        expect(result.value.agentStatus).toBeUndefined();
    });

    it('maps a killed terminal to identity status killed', async () => {
        const backend = backendWith(async args => {
            if ((args[1] ?? '') === 'ls') {
                return {
                    stdout: JSON.stringify({
                        terminals: [
                            {
                                address: 't-1',
                                name: 'co-agent-dev',
                                state: 'finished',
                                reason: 'killed',
                            },
                        ],
                    }),
                    stderr: '',
                    exitCode: 0,
                };
            }
            return { stdout: '', stderr: '', exitCode: 0 };
        });

        const result = await backend.getIdentity(handle);
        expect(result.ok).toBe(true);
        if (result.ok) expect(result.value.status).toBe('killed');
    });
});

describe('list_co_agents line formatting', () => {
    const live: TerminalInfo = {
        address: 't-1',
        name: 'co-agent-dev',
        state: 'live',
        agentStatus: 'working',
        turn: 4,
    };

    it('prints state, agentStatus and turn when present', () => {
        expect(formatTerminalLine(live)).toBe(
            't-1 co-agent-dev state=live agentStatus=working turn=4'
        );
    });

    it('prints state and reason for a finished terminal', () => {
        expect(
            formatTerminalLine({
                address: 't-2',
                name: 'co-agent-done',
                state: 'finished',
                reason: 'killed',
            })
        ).toBe('t-2 co-agent-done state=finished reason=killed');
    });

    it('never renders a raw status object as [object Object]', () => {
        const line = formatTerminalLine({
            address: 't-3',
            name: 'co-agent-raw',
            state: 'live',
            // Defensive: a badly-behaved backend can still leak the object.
            agentStatus: { app: 'pi', state: 'idle' } as unknown as string,
        });
        expect(line).toContain('agentStatus=idle');
        expect(line).not.toContain('[object Object]');
    });
});

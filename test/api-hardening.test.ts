/**
 * Tests for the external-orchestrator hardening contract: cancellable waits
 * with honest snapshots, requireInbox delivery, parentKey child listing, and
 * idempotent close with inbox purge.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    initCoAgentApi,
    waitForCoAgent,
    messageCoAgentTask,
    closeCoAgentTask,
    listCoAgentChildren,
    receiveCoAgentMessages,
    ackCoAgentMessages,
    getSelfSpawnRecordWithRetry,
    type ApiOpts,
} from 'pi-co-agent/api.js';
import { InboxStore } from 'pi-co-agent/inbox/index.js';
import type { CoAgentBackend } from 'pi-co-agent/types.js';

/** Backend stub: every method succeeds trivially unless overridden. */
function makeBackend(overrides: Partial<CoAgentBackend> = {}): CoAgentBackend {
    const base: CoAgentBackend = {
        kind: 'fake',
        getSelfTerminalId: () => undefined,
        spawn: async () => ({ ok: false, error: 'not supported' }),
        sendPrompt: async () => ({ ok: true, value: undefined }),
        read: async () => ({ ok: true, value: '' }),
        getIdentity: async handle => ({ ok: true, value: handle }),
        getTerminal: async () => ({ ok: false, error: 'not found' }),
        waitFor: async () => ({ outcome: 'completed' }),
        interrupt: async () => ({ ok: true, value: undefined }),
        kill: async () => ({ ok: true, value: undefined }),
        listTerminals: async () => ({ ok: true, value: [] }),
    };
    return { ...base, ...overrides };
}

describe('api hardening', () => {
    const originalEnv = { ...process.env };
    let stateDir: string;
    let store: InboxStore;
    let opts: ApiOpts;

    beforeEach(async () => {
        for (const key of Object.keys(originalEnv)) {
            if (key.startsWith('PI_CO_AGENT_') || key === 'HC_TERMINAL_ID') {
                delete process.env[key];
            }
        }
        stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'co-agent-hardening-'));
        process.env.PI_CO_AGENT_STATE_DIR = stateDir;
        store = new InboxStore(stateDir);
        opts = { backend: makeBackend(), inboxStore: store };
        initCoAgentApi({ backend: 'herdr' });
    });

    afterEach(async () => {
        process.env = { ...originalEnv };
        await fs.rm(stateDir, { recursive: true, force: true });
    });

    describe('spawn record retry', () => {
        /** Store whose first `after` metadata reads miss (the write race). */
        class FlakyMetaStore extends InboxStore {
            calls = 0;
            constructor(
                root: string,
                private readonly after: number
            ) {
                super(root);
            }
            override async getMeta(key: string) {
                this.calls += 1;
                if (this.calls <= this.after) return undefined;
                return { parent: 't-parent' };
            }
        }

        it('retries a missing spawn record until the parent writes it', async () => {
            const flaky = new FlakyMetaStore(stateDir, 2);
            const backend = makeBackend({
                getSelfTerminalId: () => 't-child-retry',
                getTerminal: async handle => ({
                    ok: true,
                    value: { address: handle.backendId, name: 'co-agent-child', state: 'live' },
                }),
            });

            const record = await getSelfSpawnRecordWithRetry({
                backend,
                inboxStore: flaky,
                spawnRecordRetry: { attempts: 5, delayMs: 1 },
            });

            expect(record?.meta.parent).toBe('t-parent');
            expect(flaky.calls).toBe(3);
        });

        it('returns undefined when the record never appears', async () => {
            const never = new FlakyMetaStore(stateDir, 100);
            const backend = makeBackend({
                getSelfTerminalId: () => 't-child-never',
                getTerminal: async handle => ({
                    ok: true,
                    value: { address: handle.backendId, name: 'co-agent-child', state: 'live' },
                }),
            });

            const record = await getSelfSpawnRecordWithRetry({
                backend,
                inboxStore: never,
                spawnRecordRetry: { attempts: 3, delayMs: 1 },
            });

            expect(record).toBeUndefined();
            expect(never.calls).toBe(3);
        });

        it('does not retry outside a backend terminal', async () => {
            const store = new FlakyMetaStore(stateDir, 0);
            const record = await getSelfSpawnRecordWithRetry({
                backend: makeBackend({ getSelfTerminalId: () => undefined }),
                inboxStore: store,
                spawnRecordRetry: { attempts: 4, delayMs: 1 },
            });

            expect(record).toBeUndefined();
            expect(store.calls).toBe(0);
        });
    });

    describe('wait cancellation', () => {
        it('forwards the caller signal and marks the snapshot aborted', async () => {
            let forwarded: AbortSignal | undefined;
            const backend = makeBackend({
                waitFor: (_handle, waitOpts) => {
                    forwarded = waitOpts?.signal;
                    return new Promise(resolve => {
                        const signal = waitOpts?.signal;
                        if (!signal) {
                            resolve({ outcome: 'completed' });
                            return;
                        }
                        if (signal.aborted) {
                            resolve({ outcome: 'aborted', error: 'hc wait aborted' });
                            return;
                        }
                        signal.addEventListener(
                            'abort',
                            () => resolve({ outcome: 'aborted', error: 'hc wait aborted' }),
                            { once: true }
                        );
                    });
                },
                getTerminal: async () => ({
                    ok: true,
                    value: {
                        address: 't-wait',
                        name: 'co-agent-wait',
                        state: 'live',
                        agentStatus: 'working',
                        turn: 5,
                    },
                }),
            });
            const controller = new AbortController();

            const pending = waitForCoAgent('t-wait', {
                backend,
                inboxStore: store,
                signal: controller.signal,
            });
            controller.abort();
            const result = await pending;

            expect(forwarded).toBeDefined();
            expect(result.ok).toBe(true);
            if (!result.ok) return;
            expect(result.value.kind).toBe('aborted');
            expect(result.value.aborted).toBe(true);
            expect(result.value.timedOut).toBe(false);
            expect(result.value.interruptedByUser).toBe(false);
            expect(result.value.error).toBe('hc wait aborted');
            // State snapshot survives the abort
            expect(result.value.turn).toBe(5);
        });

        it('resolves promptly on abort even when a backend ignores the signal', async () => {
            const backend = makeBackend({
                // Never settles: only the API-level race can resolve this
                waitFor: () => new Promise(() => {}),
                getTerminal: async () => ({
                    ok: true,
                    value: { address: 't-stuck', name: 'co-agent-stuck', state: 'live' },
                }),
            });
            const controller = new AbortController();

            const pending = waitForCoAgent('t-stuck', {
                backend,
                inboxStore: store,
                signal: controller.signal,
            });
            controller.abort();
            const result = await pending;

            expect(result.ok).toBe(true);
            if (!result.ok) return;
            expect(result.value.aborted).toBe(true);
            expect(result.value.timedOut).toBe(false);
            expect(result.value.error).toBe('wait aborted by caller signal');
        });

        it('keeps the backend failure text on timeout', async () => {
            const backend = makeBackend({
                waitFor: async () => ({
                    outcome: 'timeout',
                    error: 'hc wait timed out after 300s: deadline exceeded',
                }),
                getTerminal: async () => ({
                    ok: true,
                    value: {
                        address: 't-timeout',
                        name: 'co-agent-timeout',
                        state: 'live',
                        agentStatus: 'working',
                        turn: 9,
                    },
                }),
            });

            const result = await waitForCoAgent('t-timeout', { backend, inboxStore: store });

            expect(result.ok).toBe(true);
            if (!result.ok) return;
            expect(result.value.kind).toBe('timeout');
            expect(result.value.timedOut).toBe(true);
            expect(result.value.interruptedByUser).toBe(false);
            expect(result.value.aborted).toBeUndefined();
            expect(result.value.error).toBe('hc wait timed out after 300s: deadline exceeded');
            expect(result.value.turn).toBe(9);
        });

        it("uses the backend's typed fault outcome even with generic transport text", async () => {
            const backend = makeBackend({
                waitFor: async () => ({
                    outcome: 'fault',
                    error: 'hc wait failed: connection reset by peer',
                }),
                getTerminal: async () => ({ ok: false, error: 'hc get failed: socket closed' }),
            });

            const result = await waitForCoAgent('t-fault', { backend, inboxStore: store });

            expect(result.ok).toBe(true);
            if (!result.ok) return;
            expect(result.value.kind).toBe('fault');
            expect(result.value.timedOut).toBe(true);
            expect(result.value.error).toBe('hc wait failed: connection reset by peer');
            expect(result.value.state).toBeUndefined();
        });

        it('treats a legacy 0.1-shaped { ok: false } wait result as a fault', async () => {
            const backend = makeBackend({
                // Plain-JS/older backend: no typed outcome, just the old result shape.
                waitFor: (async () => ({
                    ok: false,
                    error: 'legacy wait failed: socket closed',
                })) as unknown as CoAgentBackend['waitFor'],
                getTerminal: async () => ({ ok: false, error: 'hc get failed: socket closed' }),
            });

            const result = await waitForCoAgent('t-legacy', { backend, inboxStore: store });

            expect(result.ok).toBe(true);
            if (!result.ok) return;
            expect(result.value.kind).toBe('fault');
            expect(result.value.timedOut).toBe(true);
            expect(result.value.error).toBe('legacy wait failed: socket closed');
            // Never a "stopped working" success snapshot.
            expect(result.value.kind).not.toBe('success');
        });

        it('maps a legacy 0.1-shaped { ok: true } wait result to completed', async () => {
            const backend = makeBackend({
                waitFor: (async () => ({ ok: true })) as unknown as CoAgentBackend['waitFor'],
            });

            const result = await waitForCoAgent('t-legacy-ok', { backend, inboxStore: store });

            expect(result.ok).toBe(true);
            if (!result.ok) return;
            expect(result.value.kind).toBe('success');
            expect(result.value.timedOut).toBe(false);
        });

        it('normalizes malformed wait results to fault', async () => {
            const shapes: unknown[] = [undefined, null, {}, { outcome: 'bogus' }, { outcome: 7 }];
            for (const shape of shapes) {
                const backend = makeBackend({
                    waitFor: (async () => shape) as unknown as CoAgentBackend['waitFor'],
                });
                const result = await waitForCoAgent('t-malformed', {
                    backend,
                    inboxStore: store,
                });
                expect(result.ok).toBe(true);
                if (!result.ok) continue;
                expect(result.value.kind).toBe('fault');
                expect(result.value.timedOut).toBe(true);
                expect(result.value.kind).not.toBe('success');
            }
        });

        it('does not leak an unhandled rejection when the signal is already aborted', async () => {
            const rejections: unknown[] = [];
            const onUnhandled = (reason: unknown): void => {
                rejections.push(reason);
            };
            process.on('unhandledRejection', onUnhandled);
            try {
                const backend = makeBackend({
                    waitFor: () => Promise.reject(new Error('transport exploded')),
                });
                const controller = new AbortController();
                controller.abort();

                const result = await waitForCoAgent('t-pre-aborted', {
                    backend,
                    inboxStore: store,
                    signal: controller.signal,
                });

                expect(result.ok).toBe(true);
                if (result.ok) {
                    expect(result.value.kind).toBe('aborted');
                    expect(result.value.aborted).toBe(true);
                    expect(result.value.error).toBe('wait aborted by caller signal');
                }
                // Let Node's unhandled-rejection detection run.
                await new Promise(resolve => setTimeout(resolve, 20));
                expect(rejections).toEqual([]);
            } finally {
                process.off('unhandledRejection', onUnhandled);
            }
        });
    });

    describe('requireInbox delivery', () => {
        it('sends durably when the target has an inbox', async () => {
            let typed = 0;
            await store.ensureInbox('co-agent-ri');
            const backend = makeBackend({
                getTerminal: async () => ({
                    ok: true,
                    value: { address: 't-ri', name: 'co-agent-ri', state: 'live' },
                }),
                sendPrompt: async () => {
                    typed += 1;
                    return { ok: true, value: undefined };
                },
            });

            const result = await messageCoAgentTask(
                { backendId: 't-ri', prompt: 'durable', requireInbox: true },
                { backend, inboxStore: store }
            );

            expect(result).toEqual({ ok: true, value: 'inbox' });
            expect(await store.pendingCount('co-agent-ri')).toBe(1);
            expect(typed).toBe(0);
        });

        it('errors instead of falling back to direct injection when no inbox exists', async () => {
            let typed = 0;
            const backend = makeBackend({
                getTerminal: async () => ({
                    ok: true,
                    value: { address: 't-ri', name: 'co-agent-ri', state: 'live' },
                }),
                sendPrompt: async () => {
                    typed += 1;
                    return { ok: true, value: undefined };
                },
            });

            const result = await messageCoAgentTask(
                { backendId: 't-ri', prompt: 'must not type', requireInbox: true },
                { backend, inboxStore: store }
            );

            expect(result.ok).toBe(false);
            if (!result.ok) {
                expect(result.error).toContain('requireInbox');
                expect(result.error).toContain('no registered inbox');
            }
            expect(typed).toBe(0);
            expect(await store.pendingCount('co-agent-ri')).toBe(0);
        });

        it('errors when the inbox store itself is unavailable', async () => {
            // Fresh module without initCoAgentApi: getInboxStore() throws.
            vi.resetModules();
            const fresh = await import('pi-co-agent/api.js');
            const backend = makeBackend({
                getTerminal: async () => ({
                    ok: true,
                    value: { address: 't-ri', name: 'co-agent-ri', state: 'live' },
                }),
            });

            const result = await fresh.messageCoAgentTask(
                { backendId: 't-ri', prompt: 'x', requireInbox: true },
                { backend }
            );

            expect(result.ok).toBe(false);
            if (!result.ok) {
                expect(result.error).toContain('requireInbox');
                expect(result.error).toContain('store unavailable');
            }
        });

        it('returns a typed error from ack when the store is unavailable', async () => {
            vi.resetModules();
            const fresh = await import('pi-co-agent/api.js');

            const result = await fresh.ackCoAgentMessages('runner-r1', ['msg-1']);

            expect(result.ok).toBe(false);
            if (!result.ok) expect(result.error).toContain('ack failed');
        });

        it('errors for a bare harness or a remote target', async () => {
            await store.ensureInbox('co-agent-bare');
            await store.setMeta('co-agent-bare', { bare: true });
            const backend = makeBackend({
                getTerminal: async () => ({
                    ok: true,
                    value: { address: 't-bare', name: 'co-agent-bare', state: 'live' },
                }),
            });

            const bare = await messageCoAgentTask(
                { backendId: 't-bare', prompt: 'x', requireInbox: true },
                { backend, inboxStore: store }
            );
            expect(bare.ok).toBe(false);
            if (!bare.ok) expect(bare.error).toContain('bare harness');

            const remote = await messageCoAgentTask(
                { backendId: 'machine/t-remote', prompt: 'x', requireInbox: true },
                { backend, inboxStore: store }
            );
            expect(remote.ok).toBe(false);
            if (!remote.ok) expect(remote.error).toContain('remote');
        });
    });

    describe('listCoAgentChildren', () => {
        it('lists spawn-record children by parentKey without a terminal identity', async () => {
            await store.setMeta('co-agent-a', { parentKey: 'runner-r1' });
            await store.setMeta('co-agent-b', { parentKey: 'runner-other' });
            await store.setMeta('co-agent-c', { parent: 't-parent' });
            const backend = makeBackend({
                getSelfTerminalId: () => {
                    throw new Error('listCoAgentChildren must not consult terminal identity');
                },
                listTerminals: async () => ({
                    ok: true,
                    value: [
                        { address: 't-a', name: 'co-agent-a', state: 'live' },
                        { address: 't-b', name: 'co-agent-b', state: 'live' },
                        { address: 't-c', name: 'co-agent-c', state: 'live' },
                        { address: 't-d', name: 'co-agent-d', state: 'finished' },
                    ],
                }),
            });

            const result = await listCoAgentChildren('runner-r1', {
                backend,
                inboxStore: store,
            });

            expect(result.ok).toBe(true);
            if (result.ok) expect(result.value.map(t => t.name)).toEqual(['co-agent-a']);
        });

        it('returns non-prefixed backend child names from the spawn record', async () => {
            await store.setMeta('inbox-t-plain', { parentKey: 'runner-plain' });
            const backend = makeBackend({
                listTerminals: async () => ({
                    ok: true,
                    value: [{ address: 't-plain', name: 'plain-child', state: 'live' }],
                }),
            });

            const result = await listCoAgentChildren('runner-plain', {
                backend,
                inboxStore: store,
            });

            expect(result.ok).toBe(true);
            if (result.ok) expect(result.value.map(t => t.address)).toEqual(['t-plain']);
        });

        it('returns an empty list when the parent key has no children', async () => {
            const result = await listCoAgentChildren('runner-empty', opts);
            expect(result).toEqual({ ok: true, value: [] });
        });
    });

    describe('close idempotency', () => {
        it('treats a missing terminal as already closed', async () => {
            const backend = makeBackend({
                getTerminal: async () => ({ ok: false, error: 'terminal not found' }),
                getIdentity: async () => ({
                    ok: true,
                    value: { backendId: 't-gone', status: 'not_found' },
                }),
                kill: async () => ({ ok: false, error: 'hc kill failed: terminal not found' }),
            });

            const result = await closeCoAgentTask(
                { backendId: 't-gone' },
                { backend, inboxStore: store }
            );

            expect(result.ok).toBe(true);
            if (result.ok) {
                expect(result.value.identity.status).toBe('not_found');
                expect(result.value.content).toBeUndefined();
            }
        });

        it('purges the child inbox after a failed kill on an already-finished terminal', async () => {
            await store.ensureInbox('co-agent-dead');
            await store.send('co-agent-dead', { from: 'p', type: 'task', body: 'late' });
            let getCalls = 0;
            const backend = makeBackend({
                getTerminal: async () => {
                    getCalls += 1;
                    return {
                        ok: true,
                        value: {
                            address: 't-dead',
                            name: 'co-agent-dead',
                            state: getCalls === 1 ? 'live' : 'finished',
                            reason: 'killed',
                        },
                    };
                },
                kill: async () => ({ ok: false, error: 'hc kill failed: terminal exited' }),
            });

            const result = await closeCoAgentTask(
                { backendId: 't-dead' },
                { backend, inboxStore: store }
            );

            expect(result.ok).toBe(true);
            if (result.ok) expect(result.value.identity.status).toBe('killed');
            expect(getCalls).toBeGreaterThanOrEqual(2);
            expect(await store.hasInbox('co-agent-dead')).toBe(false);
        });

        it('keeps a failed kill fatal while the terminal is still live, preserving mail and meta', async () => {
            await store.ensureInbox('co-agent-live');
            await store.setMeta('co-agent-live', { parent: 't-parent', spawnedAt: 1 });
            await store.send('co-agent-live', {
                from: 't-parent',
                type: 'steer',
                body: 'still there?',
            });
            const backend = makeBackend({
                getTerminal: async () => ({
                    ok: true,
                    value: {
                        address: 't-live',
                        name: 'co-agent-live',
                        state: 'live',
                        agentStatus: 'working',
                    },
                }),
                kill: async () => ({ ok: false, error: 'hc kill failed: permission denied' }),
            });

            const result = await closeCoAgentTask(
                { backendId: 't-live' },
                { backend, inboxStore: store }
            );

            expect(result.ok).toBe(false);
            if (!result.ok) expect(result.error).toBe('hc kill failed: permission denied');
            // The live child may still report: its whole agent directory survives.
            expect(await store.hasInbox('co-agent-live')).toBe(true);
            expect(await store.getMeta('co-agent-live')).toMatchObject({ parent: 't-parent' });
            expect(await store.pendingCount('co-agent-live')).toBe(1);
            const agentDir = path.join(stateDir, 'co-agent-live');
            expect(await fs.readdir(agentDir)).toEqual(
                expect.arrayContaining(['inbox', 'leased', 'acked', 'meta.json'])
            );
        });

        it('purges via the authoritative inboxKey when the terminal is already missing', async () => {
            await store.ensureInbox('co-agent-gone');
            await store.setMeta('co-agent-gone', { parentKey: 'runner-r1' });
            const backend = makeBackend({
                getTerminal: async () => ({ ok: false, error: 'terminal not found' }),
                getIdentity: async () => ({
                    ok: true,
                    value: { backendId: 't-gone', status: 'not_found' },
                }),
                kill: async () => ({ ok: false, error: 'hc kill failed: terminal not found' }),
            });

            const result = await closeCoAgentTask(
                { backendId: 't-gone', inboxKey: 'co-agent-gone' },
                { backend, inboxStore: store }
            );

            expect(result.ok).toBe(true);
            if (result.ok) expect(result.value.identity.status).toBe('not_found');
            expect(await store.hasInbox('co-agent-gone')).toBe(false);
            expect(await store.getMeta('co-agent-gone')).toBeUndefined();
        });

        it('does not report success when a failed kill is followed by a transport fault', async () => {
            await store.ensureInbox('co-agent-flaky');
            let getCalls = 0;
            const backend = makeBackend({
                getTerminal: async () => {
                    getCalls += 1;
                    return getCalls === 1
                        ? {
                              ok: true,
                              value: {
                                  address: 't-flaky',
                                  name: 'co-agent-flaky',
                                  state: 'live',
                              },
                          }
                        : { ok: false, error: 'hc get failed: socket closed' };
                },
                kill: async () => ({ ok: false, error: 'hc kill failed: socket closed' }),
                // Identity cannot corroborate absence either.
                getIdentity: async () => ({ ok: false, error: 'hc ls failed: socket closed' }),
            });

            const result = await closeCoAgentTask(
                { backendId: 't-flaky' },
                { backend, inboxStore: store }
            );

            expect(result.ok).toBe(false);
            if (!result.ok) {
                expect(result.error).toContain('hc kill failed: socket closed');
                expect(result.error).toContain('close state unknown');
            }
            // Unknown is not closed: keep the state so a retry is not destructive.
            expect(await store.hasInbox('co-agent-flaky')).toBe(true);
        });

        it('does not purge a restarted/restarting terminal whose identity still runs', async () => {
            await store.ensureInbox('co-agent-restarting');
            await store.setMeta('co-agent-restarting', { parent: 't-parent', spawnedAt: 1 });
            let getCalls = 0;
            const backend = makeBackend({
                getTerminal: async () => {
                    getCalls += 1;
                    return getCalls === 1
                        ? {
                              ok: true,
                              value: {
                                  address: 't-restarting',
                                  name: 'co-agent-restarting',
                                  state: 'live',
                              },
                          }
                        : {
                              ok: true,
                              value: {
                                  address: 't-restarting',
                                  name: 'co-agent-restarting',
                                  state: 'restarting',
                              },
                          };
                },
                getIdentity: async () => ({
                    ok: true,
                    value: { backendId: 't-restarting', status: 'running' },
                }),
                kill: async () => ({ ok: false, error: 'hc kill failed: terminal busy' }),
            });

            const result = await closeCoAgentTask(
                { backendId: 't-restarting' },
                { backend, inboxStore: store }
            );

            expect(result.ok).toBe(false);
            if (!result.ok) expect(result.error).toContain('close state unknown');
            expect(await store.hasInbox('co-agent-restarting')).toBe(true);
            expect(await store.getMeta('co-agent-restarting')).toMatchObject({
                parent: 't-parent',
            });
        });

        it('does not purge when a generic socket error is contradicted by identity', async () => {
            await store.ensureInbox('co-agent-socket');
            let getCalls = 0;
            const backend = makeBackend({
                getTerminal: async () => {
                    getCalls += 1;
                    return getCalls === 1
                        ? {
                              ok: true,
                              value: {
                                  address: 't-socket',
                                  name: 'co-agent-socket',
                                  state: 'live',
                              },
                          }
                        : { ok: false, error: 'no such file or directory' };
                },
                getIdentity: async () => ({
                    ok: true,
                    value: { backendId: 't-socket', status: 'running' },
                }),
                kill: async () => ({ ok: false, error: 'hc kill failed: socket closed' }),
            });

            const result = await closeCoAgentTask(
                { backendId: 't-socket' },
                { backend, inboxStore: store }
            );

            expect(result.ok).toBe(false);
            if (!result.ok) expect(result.error).toContain('close state unknown');
            expect(await store.hasInbox('co-agent-socket')).toBe(true);
        });

        it('ack receipts do not resurrect a closed child inbox', async () => {
            await store.ensureInbox('co-agent-report');
            await store.ensureInbox('runner-r1');
            await store.send('runner-r1', {
                from: 'co-agent-report',
                fromKey: 'co-agent-report',
                type: 'report',
                body: 'done',
            });
            const received = await receiveCoAgentMessages('runner-r1', {
                backend: makeBackend(),
                inboxStore: store,
            });
            expect(received.ok).toBe(true);
            if (!received.ok) return;
            expect(received.value).toHaveLength(1);

            const closed = await closeCoAgentTask(
                { backendId: 't-report', inboxKey: 'co-agent-report' },
                {
                    backend: makeBackend({
                        getTerminal: async () => ({
                            ok: true,
                            value: {
                                address: 't-report',
                                name: 'co-agent-report',
                                state: 'finished',
                                reason: 'killed',
                            },
                        }),
                        kill: async () => ({ ok: true, value: undefined }),
                        getIdentity: async () => ({
                            ok: true,
                            value: { backendId: 't-report', status: 'killed' },
                        }),
                    }),
                    inboxStore: store,
                }
            );
            expect(closed.ok).toBe(true);
            expect(await store.hasInbox('co-agent-report')).toBe(false);

            const acked = await ackCoAgentMessages(
                'runner-r1',
                received.value.map(m => m.id),
                { inboxStore: store }
            );
            expect(acked).toEqual({ ok: true, value: undefined });
            // The receipt target has no inbox, so no directory is recreated.
            expect(await store.hasInbox('co-agent-report')).toBe(false);
        });
    });
});

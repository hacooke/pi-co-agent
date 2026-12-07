/**
 * Tests for the extension's child-activation and quiet-run nudge detection:
 * the spawn record is written just after spawn, so a fast child can miss it on
 * session_start. Both paths must re-look up a lagging record instead of caching
 * a permanent negative.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { InboxStore } from 'pi-co-agent/inbox/index.js';
import type {
    BackendContext,
    CoAgentBackend,
    CoAgentHandle,
    SpawnParams,
    TerminalInfo,
} from 'pi-co-agent/types.js';

type Handler = (event: unknown, ctx?: unknown) => unknown;

/** Minimal Pi extension host: records handlers/tools and tracks the active set. */
function makePi(): {
    api: ExtensionAPI;
    handlers: Map<string, Handler[]>;
    active: Set<string>;
    registered: Set<string>;
    emit: (event: string, payload: unknown, ctx?: unknown) => Promise<unknown>;
} {
    const handlers = new Map<string, Handler[]>();
    const active = new Set<string>();
    const registered = new Set<string>();
    const fake = {
        on(event: string, handler: Handler) {
            const list = handlers.get(event) ?? [];
            list.push(handler);
            handlers.set(event, list);
        },
        registerTool(tool: { name: string; defaultActive?: boolean }) {
            registered.add(tool.name);
            if (tool.defaultActive) active.add(tool.name);
        },
        getActiveTools: () => [...active],
        setActiveTools(names: string[]) {
            active.clear();
            for (const name of names) active.add(name);
        },
        sendMessage() {
            // Injected mail is irrelevant to these tests
        },
    };
    return {
        api: fake as unknown as ExtensionAPI,
        handlers,
        active,
        registered,
        emit: async (event, payload, ctx = { hasUI: false }) => {
            let last: unknown;
            for (const handler of handlers.get(event) ?? []) {
                last = await handler(payload, ctx);
            }
            return last;
        },
    };
}

/** Backend with a fixed terminal identity, so the child key resolves locally. */
class ActivationBackend implements CoAgentBackend {
    readonly kind = 'activation-test';

    constructor(_context: BackendContext) {}

    getSelfTerminalId(): string {
        return 't-child';
    }

    async spawn(
        _params: SpawnParams,
        _harnessCmd: string[]
    ): Promise<{ ok: true; value: CoAgentHandle }> {
        return { ok: true, value: { backendId: 't-spawned', status: 'running' } };
    }

    async sendPrompt(): Promise<{ ok: true; value: undefined }> {
        return { ok: true, value: undefined };
    }

    async read(): Promise<{ ok: true; value: string }> {
        return { ok: true, value: '' };
    }

    async getIdentity(handle: CoAgentHandle): Promise<{ ok: true; value: CoAgentHandle }> {
        return { ok: true, value: handle };
    }

    async getTerminal(): Promise<{ ok: true; value: TerminalInfo }> {
        return {
            ok: true,
            value: { address: 't-child', name: 'co-agent-child', state: 'live' },
        };
    }

    async waitFor(): Promise<{ outcome: 'completed' }> {
        return { outcome: 'completed' };
    }

    async interrupt(): Promise<{ ok: true; value: undefined }> {
        return { ok: true, value: undefined };
    }

    async kill(): Promise<{ ok: true; value: undefined }> {
        return { ok: true, value: undefined };
    }

    async listTerminals(): Promise<{ ok: true; value: TerminalInfo[] }> {
        return { ok: true, value: [] };
    }
}

const CHILD_KEY = 'co-agent-child';

describe('extension child activation', () => {
    const originalEnv = { ...process.env };
    let stateDir: string;
    let store: InboxStore;

    beforeEach(async () => {
        for (const key of Object.keys(originalEnv)) {
            if (key.startsWith('PI_CO_AGENT_') || key === 'HC_TERMINAL_ID') {
                delete process.env[key];
            }
        }
        stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'co-agent-activation-'));
        process.env.PI_CO_AGENT_STATE_DIR = stateDir;
        process.env.PI_CO_AGENT_BACKEND = 'activation-test';
        store = new InboxStore(stateDir);
        await store.ensureInbox(CHILD_KEY);
    });

    afterEach(async () => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        process.env = { ...originalEnv };
        await fs.rm(stateDir, { recursive: true, force: true });
    });

    /** Load a fresh extension + backend registry (module state is per process). */
    async function loadExtension(options?: {
        spawnRecordRetry?: { attempts?: number; delayMs?: number };
    }): Promise<ReturnType<typeof makePi>> {
        vi.resetModules();
        const backends = await import('pi-co-agent/backends/index.js');
        backends.registerBackendClass('activation-test', ActivationBackend);
        const extension = await import('pi-co-agent/extension/index.js');
        const pi = makePi();
        extension.default(pi.api, options);
        return pi;
    }

    it('activates the reply tools when the spawn record lags session_start', async () => {
        // Injected retry settings keep this independent of the production 4x100ms
        // window: the record lands after the first lookup, inside the retry.
        const pi = await loadExtension({ spawnRecordRetry: { attempts: 10, delayMs: 10 } });
        const started = pi.emit('session_start', { reason: 'startup' });
        setTimeout(() => {
            void store.setMeta(CHILD_KEY, { parentKey: 'runner-r1' });
        }, 15);
        await started;

        expect(pi.active.has('message_co_agent_parent')).toBe(true);
        expect(pi.active.has('drain_inbox')).toBe(true);
        await pi.emit('session_shutdown', { reason: 'quit' });
    });

    it('re-checks a late spawn record once before the quiet-run nudge decision', async () => {
        // Session start gets one cheap attempt, so a record written immediately
        // afterwards is only found by the single settle re-check.
        const pi = await loadExtension({ spawnRecordRetry: { attempts: 1, delayMs: 0 } });
        await pi.emit('session_start', { reason: 'startup' });
        expect(pi.active.has('message_co_agent_parent')).toBe(false);

        await store.setMeta(CHILD_KEY, { parentKey: 'runner-r1' });
        const settle = await pi.emit('agent_before_settle', {});

        expect(JSON.stringify(settle)).toContain('co-agent-nudge');
        expect(pi.active.has('message_co_agent_parent')).toBe(true);

        // Only one settle re-check: a second settle does not look again.
        const getMeta = vi.spyOn(InboxStore.prototype, 'getMeta');
        await pi.emit('agent_before_settle', {});
        expect(getMeta).not.toHaveBeenCalled();
        await pi.emit('session_shutdown', { reason: 'quit' });
    });

    it('caches a parentless spawn record as a terminal negative', async () => {
        await store.setMeta(CHILD_KEY, { spawnedAt: 1 });
        const pi = await loadExtension({ spawnRecordRetry: { attempts: 1, delayMs: 0 } });
        await pi.emit('session_start', { reason: 'startup' });
        expect(pi.active.has('message_co_agent_parent')).toBe(false);

        const getMeta = vi.spyOn(InboxStore.prototype, 'getMeta');
        const settle = await pi.emit('agent_before_settle', {});
        expect(settle).toBeUndefined();
        expect(getMeta).not.toHaveBeenCalled();
        await pi.emit('session_shutdown', { reason: 'quit' });
    });

    it('does not look up the spawn record on tool_result or agent_settled', async () => {
        const pi = await loadExtension({ spawnRecordRetry: { attempts: 1, delayMs: 0 } });
        await pi.emit('session_start', { reason: 'startup' });

        const getMeta = vi.spyOn(InboxStore.prototype, 'getMeta');
        await pi.emit('tool_result', {});
        await pi.emit('agent_settled', {});
        expect(getMeta).not.toHaveBeenCalled();
        await pi.emit('session_shutdown', { reason: 'quit' });
    });
});

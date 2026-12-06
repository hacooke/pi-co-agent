import { describe, it, expect } from 'vitest';
import { createDefaultBackendContext } from 'pi-co-agent/backends/index.js';

/**
 * The steering pause depends on the default executor forwarding an AbortSignal
 * all the way to the child process. A context wrapper that drops the signal
 * makes cancellation a silent no-op, so assert the plumbing end to end.
 */
describe('default backend context executor', () => {
    it('forwards the abort signal so long-running commands are cancellable', async () => {
        const context = createDefaultBackendContext();
        const controller = new AbortController();
        const startedMs = Date.now();

        const pending = context.executor(
            ['node', '-e', 'setTimeout(() => {}, 10000)'],
            undefined,
            30000,
            controller.signal
        );
        setTimeout(() => controller.abort(), 100);
        const result = await pending;

        expect(result.aborted).toBe(true);
        expect(Date.now() - startedMs).toBeLessThan(5000);
    });
});

/**
 * Backend registry for co-agent backends.
 */

import { HerdrBackend } from './herdr/index.js';
import type { CoAgentBackend, BackendContext, CoAgentBackendKind } from '../types.js';
import { system_executor } from './command-executor.js';

/** Registry of backend constructors */
const backendConstructors: Map<
    CoAgentBackendKind,
    new (context: BackendContext) => CoAgentBackend
> = new Map([['herdr', HerdrBackend]]);

/**
 * Create a backend instance with the given context.
 * Uses system_executor by default (DI'd only for tests).
 */
export function createBackend(kind: CoAgentBackendKind, context: BackendContext): CoAgentBackend {
    const Constructor = backendConstructors.get(kind);
    if (!Constructor) {
        throw new Error(
            `Unknown co-agent backend kind: ${kind}. Available: ${Array.from(backendConstructors.keys()).join(', ')}`
        );
    }
    return new Constructor(context);
}

/**
 * Register a custom backend class.
 * Allows third-party backends to be added at runtime.
 */
export function registerBackendClass(
    kind: CoAgentBackendKind,
    backendClass: new (context: BackendContext) => CoAgentBackend
): void {
    backendConstructors.set(kind, backendClass);
}

/**
 * List available backend kinds.
 */
export function listBackendKinds(): CoAgentBackendKind[] {
    return Array.from(backendConstructors.keys());
}

/**
 * Create a default backend context with the system executor.
 */
export function createDefaultBackendContext(overrides?: Partial<BackendContext>): BackendContext {
    return {
        executor: async (
            args: string[],
            env?: Record<string, string>,
            timeoutMs?: number,
            signal?: AbortSignal
        ) => system_executor(args, env, timeoutMs, signal),
        defaultEnv: {},
        defaultCwd: process.cwd(),
        ...overrides,
    };
}

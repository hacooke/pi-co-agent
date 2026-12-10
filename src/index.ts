/**
 * pi-co-agent - Co-agent spawning and communication with pluggable backends.
 *
 * Main exports:
 * - Backend interface + implementations
 * - High-level API
 *
 * NOT exported here: `registerCoAgentTools` / `activateTools`.
 * They import `typebox`, which Pi provides only to the in-process extension.
 * Import them from the `./tools` subpath instead.
 */

// Backend interface + implementations (used by pi-workflows)
export type {
    CoAgentBackend,
    CoAgentBackendKind,
    SpawnParams,
    CoAgentHandle,
    TerminalInfo,
    BackendContext,
    CommandResult,
    HerdrBackendOptions,
    HerdrSpawnResult,
    CoAgentWaitOutcome,
    CoAgentWaitResult,
} from './types.js';
export {
    createBackend,
    registerBackendClass,
    listBackendKinds,
    createDefaultBackendContext,
} from './backends/index.js';
export { HerdrBackend } from './backends/herdr/index.js';

// Config loading (usable by processes external to Pi)
export * from './config.js';

// Durable inbox plane
export * from './inbox/index.js';

// High-level API for other extensions
export * from './api.js';

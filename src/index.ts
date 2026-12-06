/**
 * pi-co-agent - Co-agent spawning and communication with pluggable backends.
 *
 * Main exports:
 * - Backend interface + implementations
 * - General protocol + tools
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
} from './types.js';
export {
    createBackend,
    registerBackendClass,
    listBackendKinds,
    createDefaultBackendContext,
} from './backends/index.js';
export { HerdrBackend } from './backends/herdr/index.js';

// General protocol + tools (used by standalone agents)
export * from './protocol/index.js';
export { registerCoAgentTools } from './tools/index.js';

// Config loading (usable by processes external to Pi)
export * from './config.js';

// High-level API for other extensions
export * from './api.js';

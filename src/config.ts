/**
 * Configuration for pi-co-agent.
 * Read from file/env, not Pi settings, so it can be used by servers external to Pi.
 *
 * Precedence (lowest to highest): global file -> project file -> environment variables.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CoAgentBackendKind } from './types.js';

export interface CoAgentConfig {
    /** Backend kind to use (default: 'herdr') */
    backend?: CoAgentBackendKind;
    /** Default launch timeout in ms */
    defaultTimeoutMs?: number;
    /** Default working directory */
    defaultCwd?: string;
    /** Default environment variables for all spawned agents */
    defaultEnv?: Record<string, string>;
    /** Backend-specific options */
    backendOptions?: Record<string, unknown>;
    /** Inbox state root override (default: one flat root at $XDG_STATE_HOME/pi-co-agent,
     * shared by all projects — see src/inbox/paths.ts for why there is no per-project scoping) */
    stateDir?: string;
}

/** Default config file locations - project local first, then global */
function configFilePaths(): string[] {
    const paths = [
        // Project-local
        path.resolve('.pi/co-agent.json'),
    ];
    const home = os.homedir();
    if (home) {
        // User global
        paths.push(path.join(home, '.pi', 'co-agent.json'));
    }
    return paths;
}

/** Read a single config file; returns undefined if missing or invalid */
function readConfigFile(filePath: string): Partial<CoAgentConfig> | undefined {
    try {
        if (!fs.existsSync(filePath)) return undefined;
        const content = fs.readFileSync(filePath, 'utf8');
        return JSON.parse(content) as Partial<CoAgentConfig>;
    } catch {
        // Ignore malformed files and continue
        return undefined;
    }
}

/** Read config from environment variables */
function envConfig(): Partial<CoAgentConfig> {
    const config: Partial<CoAgentConfig> = {};
    if (process.env.PI_CO_AGENT_BACKEND) config.backend = process.env.PI_CO_AGENT_BACKEND;
    if (process.env.PI_CO_AGENT_TIMEOUT_MS) {
        const parsed = parseInt(process.env.PI_CO_AGENT_TIMEOUT_MS, 10);
        if (!Number.isNaN(parsed)) config.defaultTimeoutMs = parsed;
    }
    if (process.env.PI_CO_AGENT_CWD) config.defaultCwd = process.env.PI_CO_AGENT_CWD;
    if (process.env.PI_CO_AGENT_DEFAULT_ENV) {
        try {
            config.defaultEnv = JSON.parse(process.env.PI_CO_AGENT_DEFAULT_ENV);
        } catch {}
    }
    if (process.env.PI_CO_AGENT_BACKEND_OPTIONS) {
        try {
            config.backendOptions = JSON.parse(process.env.PI_CO_AGENT_BACKEND_OPTIONS);
        } catch {}
    }
    if (process.env.PI_CO_AGENT_STATE_DIR) config.stateDir = process.env.PI_CO_AGENT_STATE_DIR;
    return config;
}

/** Load config from files and environment. Later sources override earlier ones. */
export function loadCoAgentConfig(): CoAgentConfig {
    const merged: CoAgentConfig = {};
    for (const layer of [...configFilePaths().map(readConfigFile), envConfig()]) {
        if (!layer) continue;
        if (layer.backend !== undefined) merged.backend = layer.backend;
        if (layer.defaultTimeoutMs !== undefined) merged.defaultTimeoutMs = layer.defaultTimeoutMs;
        if (layer.defaultCwd !== undefined) merged.defaultCwd = layer.defaultCwd;
        if (layer.defaultEnv !== undefined) merged.defaultEnv = layer.defaultEnv;
        if (layer.backendOptions !== undefined) merged.backendOptions = layer.backendOptions;
        if (layer.stateDir !== undefined) merged.stateDir = layer.stateDir;
    }
    return merged;
}

/** Resolved config with defaults applied */
export interface ResolvedCoAgentConfig {
    backend: CoAgentBackendKind;
    defaultTimeoutMs: number;
    defaultCwd: string;
    defaultEnv: Record<string, string>;
    backendOptions: Record<string, unknown>;
    /** Inbox state root override, undefined = XDG default */
    stateDir?: string | undefined;
}

export function resolveCoAgentConfig(
    config: CoAgentConfig = loadCoAgentConfig()
): ResolvedCoAgentConfig {
    return {
        backend: config.backend ?? 'herdr',
        defaultTimeoutMs: config.defaultTimeoutMs ?? 300000,
        defaultCwd: config.defaultCwd ?? process.cwd(),
        defaultEnv: config.defaultEnv ?? {},
        backendOptions: config.backendOptions ?? {},
        stateDir: config.stateDir,
    };
}

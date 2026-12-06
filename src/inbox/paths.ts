/**
 * Inbox state-root resolution.
 *
 * Default: a single flat root at `$XDG_STATE_HOME/pi-co-agent/`. No per-project
 * scoping: herdr terminal names/addresses are already globally unique, and a
 * per-cwd project id would split-brain parent/child pairs working in different
 * repos (parent's root ≠ child's root → both sides silently fall back to direct
 * injection). Overridable via config `stateDir` or `PI_CO_AGENT_STATE_DIR`.
 */

import os from 'node:os';
import path from 'node:path';
import { InboxStore } from './store.js';

/** Resolve the inbox state root: explicit config > env override > XDG default */
export async function resolveStateRoot(configuredStateDir?: string): Promise<string> {
    if (configuredStateDir) return configuredStateDir;
    if (process.env.PI_CO_AGENT_STATE_DIR) return process.env.PI_CO_AGENT_STATE_DIR;
    const xdgStateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
    return path.join(xdgStateHome, 'pi-co-agent');
}

/** Create a store rooted at the resolved state root */
export async function createInboxStore(configuredStateDir?: string): Promise<InboxStore> {
    return new InboxStore(await resolveStateRoot(configuredStateDir));
}

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { registerCoAgentTools, initCoAgentApi } from '../index.js';

export default function (pi: ExtensionAPI) {
    // Initialize the high-level API and register tools on session start.
    // Config is read from config files / env vars (see src/config.ts), not Pi settings,
    // so the same config sources work for processes external to Pi.
    pi.on('session_start', async (_event, _ctx) => {
        initCoAgentApi();
        registerCoAgentTools(pi);
    });
}

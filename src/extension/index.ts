import type { ExtensionAPI, Settings } from '@earendil-works/pi-coding-agent';
import { registerCoAgentTools, initCoAgentApi, type CoAgentBackendKind } from '../index.js';

declare module '@earendil-works/pi-coding-agent' {
    interface Settings {
        coAgent?: {
            /** Backend kind to use for co-agent operations */
            backend?: CoAgentBackendKind;
        };
    }
}

export default function (pi: ExtensionAPI) {
    // Initialize the high-level API
    initCoAgentApi(pi);

    // Register the tools
    registerCoAgentTools(pi);
}
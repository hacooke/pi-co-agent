import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { registerCoAgentTools, type CoAgentBackendKind } from '../index.js';

declare module '@earendil-works/pi-coding-agent' {
    interface Settings {
        coAgent?: {
            /** Backend kind to use for co-agent operations */
            backend?: CoAgentBackendKind;
        };
    }
}

export default function (pi: ExtensionAPI) {
    registerCoAgentTools(pi);
}

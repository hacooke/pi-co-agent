/**
 * Co-agent tools for Pi extensions.
 * These tools use the high-level API (which handles config/backend internally).
 */

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import {
    spawnCoAgentTask,
    messageCoAgentTask,
    closeCoAgentTask,
    type SpawnCoAgentParams,
    type MessageCoAgentParams,
    type CloseCoAgentParams,
} from '../api.js';
import type { CoAgentHandle } from '../types.js';

/** Common details shape for all co-agent tools */
interface CoAgentToolDetails {
    error?: string | undefined;
    identity?: CoAgentHandle | undefined;
    content?: string | undefined;
}

/**
 * Register co-agent tools with the Pi extension API.
 * Requires initCoAgentApi(pi) to have been called first (done in extension's session_start).
 */
export function registerCoAgentTools(pi: ExtensionAPI): void {
    // Tool: spawn_co_agent
    pi.registerTool({
        name: 'spawn_co_agent',
        label: 'Spawn Co-Agent',
        description: 'Launch a new co-agent with skills and prompt',
        parameters: Type.Object({
            name: Type.String({ description: 'Name for the co-agent' }),
            skills: Type.Array(Type.String(), {
                description: 'Skills to load (paths or skill names) --skill flag',
            }),
            prompt: Type.String({ description: 'Initial task prompt for the co-agent' }),
            directory: Type.Optional(
                Type.String({ description: 'Working directory for the co-agent' })
            ),
            allowedTools: Type.Optional(
                Type.Array(Type.String(), {
                    description: 'Tool allowlist for the co-agent (--tools)',
                })
            ),
            extensions: Type.Optional(
                Type.Array(Type.String(), { description: 'Pi extensions to load (-e/--extension)' })
            ),
            model: Type.Optional(Type.String({ description: 'Model to use (--model)' })),
            thinking: Type.Optional(
                Type.Union(
                    [
                        Type.Literal('off'),
                        Type.Literal('minimal'),
                        Type.Literal('low'),
                        Type.Literal('medium'),
                        Type.Literal('high'),
                        Type.Literal('xhigh'),
                        Type.Literal('max'),
                    ],
                    { description: 'Thinking level (--thinking)' }
                )
            ),
            piArgs: Type.Optional(
                Type.Array(Type.String(), {
                    description: 'Additional pi CLI arguments (discretionary)',
                })
            ),
            backendOptions: Type.Optional(
                Type.Record(Type.String(), Type.Any(), { description: 'Backend-specific options' })
            ),
        }),
        execute: async (_toolCallId, params) => {
            const parentTermId = process.env.HC_TERMINAL_ID;
            let prompt_prefix = parentTermId
                ? `You are a co-agent, report results back to your parent (backendId=${parentTermId}) via message_co_agent\n`
                : '';
            params.prompt = prompt_prefix + params.prompt;
            const result = await spawnCoAgentTask(params as SpawnCoAgentParams);
            if (!result.ok) {
                return {
                    content: [{ type: 'text', text: `Failed to spawn co-agent: ${result.error}` }],
                    details: {
                        error: result.error,
                        identity: undefined,
                        content: undefined,
                    } as CoAgentToolDetails,
                    isError: true,
                };
            }
            return {
                content: [
                    {
                        type: 'text',
                        text: `Co-agent spawned: ${result.value.backendId} (worker: ${result.value.workerId || 'unknown'})`,
                    },
                ],
                details: {
                    error: undefined,
                    identity: result.value,
                    content: undefined,
                } as CoAgentToolDetails,
            };
        },
    });

    // Tool: message_co_agent
    pi.registerTool({
        name: 'message_co_agent',
        label: 'Message Co-Agent',
        description: 'Send a message/prompt to a running co-agent',
        parameters: Type.Object({
            backendId: Type.String({ description: 'Terminal address of the co-agent' }),
            prompt: Type.String({ description: 'Message to send to the co-agent' }),
        }),
        execute: async (_toolCallId, params) => {
            const parentTermId = process.env.HC_TERMINAL_ID;
            let message_prefix = parentTermId
                ? `Message from co-agent (backendId=${parentTermId})\n`
                : '';
            params.prompt = message_prefix + params.prompt;
            const result = await messageCoAgentTask(params as MessageCoAgentParams);
            if (!result.ok) {
                return {
                    content: [
                        { type: 'text', text: `Failed to message co-agent: ${result.error}` },
                    ],
                    details: {
                        error: result.error,
                        identity: undefined,
                        content: undefined,
                    } as CoAgentToolDetails,
                    isError: true,
                };
            }
            return {
                content: [{ type: 'text', text: `Message sent to co-agent ${params.backendId}` }],
                details: {
                    error: undefined,
                    identity: undefined,
                    content: undefined,
                } as CoAgentToolDetails,
            };
        },
    });

    // Tool: close_co_agent
    pi.registerTool({
        name: 'close_co_agent',
        label: 'Close Co-Agent',
        description: 'Kill a co-agent and optionally read its terminal output',
        parameters: Type.Object({
            backendId: Type.String({ description: 'Terminal address of the co-agent' }),
            readContent: Type.Optional(
                Type.Boolean({
                    description: 'Whether to read terminal content after closing',
                    default: false,
                })
            ),
        }),
        execute: async (_toolCallId, params) => {
            const result = await closeCoAgentTask(params as CloseCoAgentParams);
            if (!result.ok) {
                return {
                    content: [{ type: 'text', text: `Failed to close co-agent: ${result.error}` }],
                    details: {
                        error: result.error,
                        identity: undefined,
                        content: undefined,
                    } as CoAgentToolDetails,
                    isError: true,
                };
            }
            let text = `Co-agent ${params.backendId} closed. Final status: ${result.value.identity.status}`;
            if (result.value.content) {
                text += `\n\nTerminal content:\n${result.value.content}`;
            }
            return {
                content: [{ type: 'text', text }],
                details: {
                    error: undefined,
                    identity: result.value.identity,
                    content: result.value.content,
                } as CoAgentToolDetails,
            };
        },
    });
}

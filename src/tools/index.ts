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
    listCoAgentTerminals,
    getCoAgentTerminal,
    getCoAgentStatus,
    setCoAgentStatus,
    waitForCoAgent,
    interruptCoAgent,
    getCoAgentBackend,
    getSelfBackendId,
    type SpawnCoAgentParams,
    type MessageCoAgentParams,
    type CloseCoAgentParams,
} from '../api.js';
import { CO_AGENT_LABELS, type CoAgentHandle } from '../types.js';

/** Common details shape for all co-agent tools */
interface CoAgentToolDetails {
    error?: string | undefined;
    identity?: CoAgentHandle | undefined;
    content?: string | undefined;
}

/**
 * One-line envelope prepended to inter-agent messages, identifying sender and time.
 */
function messageEnvelope(fromAddr: string): string {
    return `[co-agent-msg at=${new Date().toISOString()} from=${fromAddr}]\n`;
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
            skills: Type.Optional(
                Type.Array(Type.String(), {
                    description: 'Skills to load (paths or skill names) --skill flag',
                })
            ),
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
            const selfAddr = getSelfBackendId();
            const prompt_prefix = selfAddr
                ? 'You are a co-agent. When your task is complete, report your results to your parent via message_co_agent_parent. Publish progress updates with set_co_agent_status.\n'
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
            const selfAddr = getSelfBackendId();
            if (selfAddr) {
                params.prompt = messageEnvelope(selfAddr) + params.prompt;
            }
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

    // Tool: message_co_agent_parent
    pi.registerTool({
        name: 'message_co_agent_parent',
        label: 'Message Co-Agent Parent',
        description:
            'Send a message to the terminal that spawned this co-agent. Requires running inside a herdr terminal with a known parent.',
        parameters: Type.Object({
            prompt: Type.String({ description: 'Message to send to the parent terminal' }),
        }),
        execute: async (_toolCallId, params) => {
            const selfAddr = getSelfBackendId();
            if (!selfAddr) {
                return {
                    content: [
                        {
                            type: 'text',
                            text: 'Not running inside a herdr terminal; cannot resolve parent.',
                        },
                    ],
                    details: undefined,
                    isError: true,
                };
            }
            const self = await getCoAgentTerminal(selfAddr);
            const parentAddr = self.ok ? self.value.labels?.[CO_AGENT_LABELS.PARENT] : undefined;
            if (!parentAddr) {
                return {
                    content: [
                        {
                            type: 'text',
                            text: 'No co-agent.parent label on this terminal; parent unknown.',
                        },
                    ],
                    details: undefined,
                    isError: true,
                };
            }
            const envelope = messageEnvelope(selfAddr);
            const result = await messageCoAgentTask({
                backendId: parentAddr,
                prompt: envelope + params.prompt,
            });
            if (!result.ok) {
                return {
                    content: [{ type: 'text', text: `Failed to message parent: ${result.error}` }],
                    details: undefined,
                    isError: true,
                };
            }
            return {
                content: [
                    {
                        type: 'text',
                        text: `Message sent to parent ${parentAddr} (delivered with a co-agent-msg envelope).`,
                    },
                ],
                details: undefined,
            };
        },
    });

    // Tool: set_co_agent_status
    pi.registerTool({
        name: 'set_co_agent_status',
        label: 'Set Co-Agent Status',
        description:
            'Publish a structured status for this co-agent (visible to parents without reading the terminal). Pass a JSON string for structured status.',
        parameters: Type.Object({
            status: Type.String({
                description: 'Status to report - free text or JSON string',
            }),
        }),
        execute: async (_toolCallId, params) => {
            let status: unknown = params.status;
            try {
                status = JSON.parse(params.status);
            } catch {
                // keep raw string
            }
            const result = await setCoAgentStatus(status);
            if (!result.ok) {
                return {
                    content: [{ type: 'text', text: `Failed to set status: ${result.error}` }],
                    details: undefined,
                    isError: true,
                };
            }
            return { content: [{ type: 'text', text: 'Status published.' }], details: undefined };
        },
    });

    // Tool: read_co_agent
    pi.registerTool({
        name: 'read_co_agent',
        label: 'Read Co-Agent Terminal',
        description:
            "Debugging only - do NOT use this to collect a co-agent's results; its report arrives as a message after wait_co_agent, and its structured status via the status label. Reading duplicates context and pulls in terminal scaffolding. Only read a terminal that appears stuck or broken.",
        parameters: Type.Object({
            backendId: Type.String({ description: 'Terminal address of the co-agent' }),
        }),
        execute: async (_toolCallId, params) => {
            const backend = getCoAgentBackend();
            const result = await backend.read({ backendId: params.backendId, status: 'running' });
            if (!result.ok) {
                return {
                    content: [{ type: 'text', text: `Failed to read co-agent: ${result.error}` }],
                    details: undefined,
                    isError: true,
                };
            }
            return { content: [{ type: 'text', text: result.value }], details: undefined };
        },
    });

    // Tool: interrupt_co_agent
    pi.registerTool({
        name: 'interrupt_co_agent',
        label: 'Interrupt Co-Agent',
        description:
            "Press a running co-agent's stop key without killing it. Use to stop runaway work before steering with message_co_agent; for hard termination use close_co_agent instead.",
        parameters: Type.Object({
            backendId: Type.String({ description: 'Terminal address of the co-agent' }),
        }),
        execute: async (_toolCallId, params) => {
            const result = await interruptCoAgent(params.backendId);
            if (!result.ok) {
                return {
                    content: [
                        { type: 'text', text: `Failed to interrupt co-agent: ${result.error}` },
                    ],
                    details: undefined,
                    isError: true,
                };
            }
            return {
                content: [
                    {
                        type: 'text',
                        text: `Interrupted co-agent ${params.backendId}. It stays alive; send a follow-up with message_co_agent.`,
                    },
                ],
                details: undefined,
            };
        },
    });

    // Tool: wait_co_agent
    pi.registerTool({
        name: 'wait_co_agent',
        label: 'Wait For Co-Agent',
        description:
            "Block until a co-agent's program stops working (idle or finished). Use instead of polling, sleeping, or reading the terminal. The co-agent's final report arrives as a message afterwards; check its published status for structured results.",
        parameters: Type.Object({
            backendId: Type.String({ description: 'Terminal address of the co-agent' }),
            timeoutMs: Type.Optional(
                Type.Number({ description: 'Max wait in ms (default: configured default)' })
            ),
        }),
        execute: async (_toolCallId, params) => {
            const result = await waitForCoAgent(params.backendId, { timeoutMs: params.timeoutMs });
            if (!result.ok) {
                return {
                    content: [{ type: 'text', text: `Wait failed or timed out: ${result.error}` }],
                    details: undefined,
                    isError: true,
                };
            }
            const status = await getCoAgentStatus(params.backendId);
            const statusText =
                status.ok && status.value !== undefined
                    ? ` Last reported status: ${JSON.stringify(status.value.value)}`
                    : '';
            return {
                content: [
                    {
                        type: 'text',
                        text: `Co-agent ${params.backendId} is now idle or finished.${statusText}`,
                    },
                ],
                details: undefined,
            };
        },
    });

    // Tool: list_co_agents
    pi.registerTool({
        name: 'list_co_agents',
        label: 'List Co-Agents',
        description:
            "List co-agent terminals. Default scope 'children' shows co-agents spawned by this terminal.",
        parameters: Type.Object({
            scope: Type.Optional(
                Type.Union(
                    [Type.Literal('all'), Type.Literal('co-agents'), Type.Literal('children')],
                    { description: "Listing scope (default 'children')" }
                )
            ),
        }),
        execute: async (_toolCallId, params) => {
            const scope = params.scope ?? 'children';
            const result = await listCoAgentTerminals({ scope });
            if (!result.ok) {
                return {
                    content: [{ type: 'text', text: `Failed to list co-agents: ${result.error}` }],
                    details: undefined,
                    isError: true,
                };
            }
            if (result.value.length === 0) {
                return {
                    content: [{ type: 'text', text: 'No co-agents found.' }],
                    details: undefined,
                };
            }
            const lines = result.value.map(
                t =>
                    `${t.address} ${t.name ?? '(unnamed)'} state=${t.state}` +
                    (t.reason ? ` reason=${t.reason}` : '')
            );
            return { content: [{ type: 'text', text: lines.join('\n') }], details: undefined };
        },
    });
}

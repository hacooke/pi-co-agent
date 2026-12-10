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
    getSessionStartedAt,
    collectMailForInjection,
    ackCoAgentMail,
    waitForCoAgent,
    interruptCoAgent,
    getCoAgentBackend,
    registerCoAgentSelf,
    drainCoAgentInbox,
    messageCoAgentParent,
    type SpawnCoAgentParams,
    type MessageCoAgentParams,
    type CloseCoAgentParams,
    type MessageCoAgentParentParams,
} from '../api.js';
import { type CoAgentHandle, type TerminalInfo } from '../types.js';
import { formatInboxMessages } from '../inbox/index.js';

/** Common details shape for all co-agent tools */
interface CoAgentToolDetails {
    error?: string | undefined;
    identity?: CoAgentHandle | undefined;
    content?: string | undefined;
}

/** Coerce a status a backend may report as `{ state }` into display text. */
function statusText(value: unknown): string | undefined {
    if (typeof value === 'string') return value;
    if (typeof value === 'object' && value !== null && 'state' in value) {
        const state = (value as { state?: unknown }).state;
        if (typeof state === 'string') return state;
    }
    return undefined;
}

/** One-line terminal summary for `list_co_agents` (never `[object Object]`). */
export function formatTerminalLine(t: TerminalInfo): string {
    const bits = [`${t.address} ${t.name ?? '(unnamed)'}`, `state=${t.state}`];
    const agentStatus = statusText(t.agentStatus);
    if (agentStatus) bits.push(`agentStatus=${agentStatus}`);
    if (t.turn !== undefined) bits.push(`turn=${t.turn}`);
    const reason = statusText(t.reason);
    if (reason) bits.push(`reason=${reason}`);
    return bits.join(' ');
}

/**
 * Tool activation model (context-bloat control):
 * - `co_agent_enable` is the only always-active tool; it unlocks PARENT_TOOL_NAMES.
 * - `drain_inbox` activates event-driven (parent spawned a child / registered as co-agent).
 * - `message_co_agent_parent` activates via session-start label detection in the
 *   extension (spawned child detects its own MANAGED/PARENT labels and unlocks
 *   its receive path; see extension session_start).
 */
const PARENT_TOOL_NAMES = [
    'spawn_co_agent',
    'message_co_agent',
    'close_co_agent',
    'read_co_agent',
    'interrupt_co_agent',
    'wait_co_agent',
    'list_co_agents',
    'register_co_agent',
] as const;
const ENABLE_TOOL_NAME = 'co_agent_enable';

/** Activate tools by name, preserving everything already active. */
export function activateTools(pi: ExtensionAPI, names: readonly string[]): void {
    const active = new Set(pi.getActiveTools());
    for (const name of names) active.add(name);
    pi.setActiveTools([...active]);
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
        defaultActive: false,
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
                    description:
                        'Tool allowlist for the co-agent (--tools). The following are automatically included (merged into the list, deduped): your configured report tools (default: message_co_agent_parent, message_co_agent) plus child-required tools (drain_inbox). This list restricts other tools only.',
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
            // This session can now receive reports: drain_inbox becomes relevant
            activateTools(pi, ['drain_inbox']);
            return {
                content: [
                    {
                        type: 'text',
                        text: `Co-agent spawned: ${result.value.backendId} (worker: ${result.value.workerId || 'unknown'}, task: ${result.value.terminalName ?? 'unknown'})`,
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
        description:
            "Send a message/prompt to a co-agent. Delivered durably to the co-agent's inbox (survives restarts); the target wakes itself when the message lands. Falls back to direct injection when the target has no inbox.",
        defaultActive: false,
        parameters: Type.Object({
            backendId: Type.String({ description: 'Terminal address of the co-agent' }),
            prompt: Type.String({ description: 'Message to send to the co-agent' }),
        }),
        execute: async (_toolCallId, params) => {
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
            const delivery =
                result.value === 'inbox' ? 'durably via inbox' : 'directly via terminal injection';
            return {
                content: [
                    {
                        type: 'text',
                        text: `Message sent to co-agent ${params.backendId} (${delivery}).`,
                    },
                ],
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
        defaultActive: false,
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
            "Send a message to the parent that spawned this co-agent (terminal or external participant; requires a spawn record naming a parent). Delivered durably to the parent's inbox when possible, otherwise injected into the parent terminal. Use type 'report' for your final task report - that is how your parent knows the task is done.",
        defaultActive: false,
        parameters: Type.Object({
            prompt: Type.String({ description: 'Message to send to the parent' }),
            type: Type.Optional(
                Type.Union([Type.Literal('steer'), Type.Literal('report')], {
                    description:
                        "Message kind (default 'steer'; use 'report' for the final task report)",
                })
            ),
        }),
        execute: async (_toolCallId, params) => {
            // Parent routing comes from the spawn record (written by the parent
            // at spawn time): `parentKey` for external participants, `parent`
            // for terminal parents. No backend-specific environment is consulted.
            const result = await messageCoAgentParent(params as MessageCoAgentParentParams);
            if (!result.ok) {
                return {
                    content: [{ type: 'text', text: result.error }],
                    details: undefined,
                    isError: true,
                };
            }
            const delivery =
                result.value === 'inbox' ? 'durably via inbox' : 'directly via terminal injection';
            return {
                content: [{ type: 'text', text: `Message sent to parent (${delivery}).` }],
                details: undefined,
            };
        },
    });

    // Tool: read_co_agent
    pi.registerTool({
        name: 'read_co_agent',
        label: 'Read Co-Agent Terminal',
        description:
            "Debugging only - do NOT use this to collect a co-agent's results; its final report arrives as a message via message_co_agent_parent (type 'report'), and interim updates as steer messages. Reading duplicates context and pulls in terminal scaffolding. Only read a terminal that appears stuck or broken.",
        defaultActive: false,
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
        defaultActive: false,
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
            "Block until a co-agent's program stops working (idle or finished). Prefer ending your turn — inbound mail wakes you and starts a new turn; use wait only when you must block.",
        defaultActive: false,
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
                    content: [{ type: 'text', text: `Wait failed: ${result.error}` }],
                    details: undefined,
                    isError: true,
                };
            }
            const snap = result.value;
            const parts: string[] = [];
            if (snap.aborted) {
                parts.push('Wait cancelled by its caller.');
            } else if (snap.interruptedByUser) {
                parts.push(
                    'Paused: your user sent a message mid-wait. Handle it, then wait again if needed.'
                );
            } else if (snap.kind === 'interrupted') {
                parts.push(
                    'Paused: new co-agent mail arrived mid-wait. Handle it, then wait again if needed.'
                );
            } else if (snap.kind === 'fault') {
                parts.push(
                    'Wait failed with a backend fault (not a timeout). Do not re-wait until the backend is reachable.'
                );
            } else if (snap.timedOut) {
                parts.push(
                    `Timed out without the co-agent stopping working — it may still be working, or wedged, or in a nudge cycle (a quiet run can transiently look done). Re-wait to keep waiting.`
                );
            } else {
                parts.push('Co-agent stopped working.');
            }
            // An interrupt's reason is already the headline above; detail adds it twice.
            if (snap.error && snap.kind !== 'interrupted') parts.push(`Wait detail: ${snap.error}`);
            const agentStatus = statusText(snap.agentStatus);
            const stateBits = [
                snap.state ? `state=${snap.state}` : undefined,
                agentStatus ? `agentStatus=${agentStatus}` : undefined,
                snap.turn !== undefined ? `turn=${snap.turn}` : undefined,
            ]
                .filter(Boolean)
                .join(' ');
            if (stateBits) parts.push(`Snapshot: ${stateBits}`);
            // Deliver any mail that is already waiting in the same result. A
            // child often reports the instant it stops working, so without this
            // the parent sees "child finished, no report" and reads the terminal
            // instead of its inbox. This drains the whole inbox, not just mail
            // from the waited-on child: the tool result is delivery.
            let mail = '';
            try {
                const startedAt = getSessionStartedAt();
                const collected = await collectMailForInjection(
                    startedAt !== undefined ? { sessionStartedAt: startedAt } : undefined
                );
                if (collected) {
                    mail = `\n\n${collected.mail}`;
                    await ackCoAgentMail(collected.messageIds);
                }
            } catch {
                // Mail still arrives through the watch or the settle hook
            }
            return {
                content: [{ type: 'text', text: parts.join(' ') + mail }],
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
        defaultActive: false,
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
            const lines = result.value.map(formatTerminalLine);
            return { content: [{ type: 'text', text: lines.join('\n') }], details: undefined };
        },
    });

    // Tool: drain_inbox
    pi.registerTool({
        name: 'drain_inbox',
        label: 'Drain Inbox',
        description:
            'Consume all pending inbox messages addressed to this co-agent, oldest first. Mail is normally auto-injected between your turns; use this only to check for mail that arrived while you were already handling some, or when you suspect missed delivery. Draining consumes the messages permanently.',
        defaultActive: false,
        parameters: Type.Object({}),
        execute: async () => {
            const result = await drainCoAgentInbox();
            if (!result.ok) {
                return {
                    content: [{ type: 'text', text: `Failed to drain inbox: ${result.error}` }],
                    details: undefined,
                    isError: true,
                };
            }
            if (result.value.length === 0) {
                return {
                    content: [{ type: 'text', text: 'Inbox empty - no pending messages.' }],
                    details: undefined,
                };
            }
            return {
                content: [
                    {
                        type: 'text',
                        text: `Received ${result.value.length} message(s):\n\n${formatInboxMessages(
                            result.value,
                            {
                                sessionStartedAt: getSessionStartedAt(),
                            }
                        )}`,
                    },
                ],
                details: undefined,
            };
        },
    });

    // Tool: register_co_agent
    pi.registerTool({
        name: 'register_co_agent',
        label: 'Register Co-Agent',
        description:
            'Enable this terminal to receive co-agent inbox messages. Spawned co-agents are registered automatically; use this to opt in when this session receives messages from other co-agents but has not spawned any itself.',
        defaultActive: false,
        parameters: Type.Object({}),
        execute: async () => {
            const result = await registerCoAgentSelf();
            if (!result.ok) {
                return {
                    content: [{ type: 'text', text: `Failed to register: ${result.error}` }],
                    details: undefined,
                    isError: true,
                };
            }
            // This session can now receive inbox mail: drain_inbox becomes relevant
            activateTools(pi, ['drain_inbox']);
            return {
                content: [
                    {
                        type: 'text',
                        text: `Registered as co-agent "${result.value.key}". Inbound messages will be auto-injected between turns; other agents can send to this terminal's name.`,
                    },
                ],
                details: undefined,
            };
        },
    });

    // Tool: co_agent_enable — the only always-active co-agent tool; unlocks the rest
    pi.registerTool({
        name: ENABLE_TOOL_NAME,
        label: 'Enable Co-Agent Tools',
        description:
            'Enable co-agent tools: spawn co-agents, message them, wait on them, or register this terminal as a co-agent. Call this when the task involves co-agents.',
        parameters: Type.Object({}),
        execute: async () => {
            activateTools(pi, PARENT_TOOL_NAMES);
            return {
                content: [
                    {
                        type: 'text',
                        text: 'Co-agent tools enabled: spawn_co_agent, message_co_agent, close_co_agent, read_co_agent, interrupt_co_agent, wait_co_agent, list_co_agents, register_co_agent.',
                    },
                ],
                details: undefined,
            };
        },
    });
}

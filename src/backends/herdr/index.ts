/**
 * HerdrBackend implementation of CoAgentBackend.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
    CoAgentBackend,
    SpawnParams,
    CoAgentHandle,
    BackendContext,
    CommandResult,
    CoAgentBackendKind,
    CoAgentResult,
    HerdrBackendOptions,
    HerdrSpawnResult,
    TerminalInfo,
    CoAgentWaitResult,
} from '../../types.js';
import type { TerminalStatus } from './types.js';
import { err, ok } from '../../result.js';
import type { HcLsResult, HcTerminal } from './types.js';
import { incrementName, kebabToSentence } from '../../utils.js';

const HERDR_CORE = 'hc';

/** `status` is `{ app, state }` in current herdr and a bare string in old payloads */
function agentStatusOf(status: TerminalStatus | undefined): string | undefined {
    if (typeof status === 'string') return status;
    if (status && typeof status === 'object' && typeof status.state === 'string') {
        return status.state;
    }
    return undefined;
}

export class HerdrBackend implements CoAgentBackend {
    readonly kind: CoAgentBackendKind = 'herdr';

    constructor(private readonly context: BackendContext) {}

    getSelfTerminalId(): string | undefined {
        return process.env.HC_TERMINAL_ID || undefined;
    }

    private executor(
        args: string[],
        extraEnv?: Record<string, string>,
        timeoutMs?: number,
        signal?: AbortSignal | undefined
    ): Promise<CommandResult> {
        const env = { ...this.context.defaultEnv, ...extraEnv };
        return this.context.executor(args, env, timeoutMs, signal);
    }

    async spawn(params: SpawnParams, harnessCmd: string[]): Promise<CoAgentResult<CoAgentHandle>> {
        const nameResult = await this.generateTerminalName(params.name);
        if (!nameResult.ok) {
            return nameResult;
        }

        const herdrOptions = (params.backendOptions?.herdr ?? {}) as HerdrBackendOptions;
        const noParent = herdrOptions.noParent ?? true; // default true
        const noNotify = herdrOptions.noNotify ?? true; // default true

        // Use provided space, or derive from directory, or generate new space ID (sp + 32 hex)
        const space =
            herdrOptions.space ??
            (await this.deriveSpaceFromDirectory(params.directory)) ??
            this.generateSpaceId();

        const cmd = [
            HERDR_CORE,
            'run',
            '--bg',
            '--json',
            '--keep',
            '--name',
            nameResult.value,
            ...(space ? ['--label', `herdr.space=${space}`] : []),
            ...(params.directory ? ['--cwd', params.directory] : []),
            ...(noParent ? ['--no-parent'] : []),
            ...(noNotify ? ['--no-notify'] : []),
            '--',
            ...harnessCmd,
        ];

        const timeoutMs = this.context.defaultTimeoutMs ?? 300000;
        const result = await this.executor(cmd, undefined, timeoutMs);
        if (result.exitCode !== 0) {
            return err(
                `hc run failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`
            );
        }

        let parsed: any;
        try {
            parsed = JSON.parse(result.stdout);
        } catch {
            return err('hc run output was not valid JSON');
        }
        if (!parsed?.address) {
            return err('No terminal address in hc run output');
        }

        const backendId = String(parsed.address);
        const workerId = parsed.agent ? String(parsed.agent) : '';

        // Tab discovery + rename is cosmetic: run it in the background so
        // spawn returns as soon as the terminal exists (previously up to ~7s
        // of polling in the critical path). Failures are ignored — worst case
        // the tab keeps its generated name.
        if (space) {
            void this.findAndRenameTab(backendId, space, params.name).catch(() => {});
        }

        return ok({
            backendId,
            workerId: workerId || undefined,
            terminalName: nameResult.value,
            status: 'running',
            space,
        } as HerdrSpawnResult);
    }

    private async findAndRenameTab(
        terminalAddress: string,
        spaceIdOrName: string,
        agentName: string
    ): Promise<{
        tab?: string;
        tabName?: string;
        tabRenamed: boolean;
        tabError?: string;
        space?: string;
    }> {
        // Poll herdr-app ls to find the tab containing this terminal
        let tabId: string | undefined;
        let resolvedSpace: string | undefined;

        for (let attempt = 0; attempt < 15; attempt++) {
            const lsResult = await this.executor(['herdr-app', 'ls']);
            if (lsResult.exitCode === 0) {
                try {
                    const data = JSON.parse(lsResult.stdout) as { spaces: any[] };
                    for (const space of data.spaces) {
                        if (space.id === spaceIdOrName || space.name === spaceIdOrName) {
                            resolvedSpace = space.id;
                            for (const tab of space.tabs) {
                                for (const term of tab.terminals) {
                                    if (term.terminal === terminalAddress) {
                                        tabId = tab.id;
                                        break;
                                    }
                                }
                                if (tabId) break;
                            }
                            if (tabId) break;
                        }
                    }
                    if (tabId) break;
                } catch {
                    // JSON parse error, continue polling
                }
            }
            await new Promise(r => setTimeout(r, 300));
        }

        if (!tabId) {
            return {
                tabRenamed: false,
                tabError: 'launched terminal tab not found in herdr-app ls',
            };
        }

        // Derive tab name from agent name only (space is implicit from tab position)
        const derivedTabName = kebabToSentence(agentName);

        // Rename the tab
        const renameResult = await this.executor([
            'herdr-app',
            'do',
            'tab.rename',
            '--id',
            tabId,
            '--name',
            derivedTabName,
        ]);

        let tabRenamed = false;
        if (renameResult.exitCode !== 0) {
            const result: any = { tab: tabId, tabName: derivedTabName, tabRenamed: false };
            result.tabError = `herdr-app tab.rename failed: ${renameResult.stderr || renameResult.stdout}`;
            if (resolvedSpace) result.space = resolvedSpace;
            return result;
        }

        // Verify rename
        for (let attempt = 0; attempt < 10; attempt++) {
            const lsResult = await this.executor(['herdr-app', 'ls']);
            if (lsResult.exitCode === 0) {
                try {
                    const data = JSON.parse(lsResult.stdout) as { spaces: any[] };
                    for (const space of data.spaces) {
                        for (const tab of space.tabs) {
                            if (tab.id === tabId && tab.name === derivedTabName) {
                                tabRenamed = true;
                                break;
                            }
                        }
                        if (tabRenamed) break;
                    }
                    if (tabRenamed) break;
                } catch {
                    // continue
                }
            }
            await new Promise(r => setTimeout(r, 200));
        }

        const result: any = { tab: tabId, tabName: derivedTabName, tabRenamed };
        if (!tabRenamed) {
            result.tabError = 'tab.rename succeeded but renamed tab was not verified';
        }
        if (resolvedSpace) {
            result.space = resolvedSpace;
        }
        return result;
    }

    async sendPrompt(handle: CoAgentHandle, prompt: string): Promise<CoAgentResult<void>> {
        const cmd = [HERDR_CORE, 'send', handle.backendId, prompt];
        try {
            const result = await this.executor(cmd);
            if (result.exitCode !== 0) {
                return err(
                    `hc send failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`
                );
            }
            return ok(undefined);
        } catch (error: any) {
            return err(`hc send failed: ${error.message}`);
        }
    }

    async read(handle: CoAgentHandle): Promise<CoAgentResult<string>> {
        const cmd = [HERDR_CORE, 'read', handle.backendId];
        try {
            const result = await this.executor(cmd);
            if (result.exitCode !== 0) {
                return err(
                    `hc read failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`
                );
            }
            return ok(result.stdout);
        } catch (error: any) {
            return err(`hc read failed: ${error.message}`);
        }
    }

    async getIdentity(handle: CoAgentHandle): Promise<CoAgentResult<CoAgentHandle>> {
        const listResult = await this.listTerminalsInternal();
        if (!listResult.ok) {
            return listResult;
        }
        const terminal = listResult.value.find(t => t.address === handle.backendId);
        if (!terminal) {
            return ok({ ...handle, status: 'not_found' });
        }

        let status: CoAgentHandle['status'] = 'unknown';
        switch (terminal.state) {
            case 'live':
                status = 'running';
                break;
            case 'finished':
                switch (terminal.reason) {
                    case 'killed':
                        status = 'killed';
                        break;
                    default:
                        status = 'finished';
                }
                break;
        }
        return ok({ ...handle, workerId: terminal.agent, status });
    }

    async interrupt(handle: CoAgentHandle): Promise<CoAgentResult<void>> {
        try {
            const result = await this.executor([HERDR_CORE, 'interrupt', handle.backendId]);
            if (result.exitCode !== 0) {
                return err(
                    `hc interrupt failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`
                );
            }
            return ok(undefined);
        } catch (error: any) {
            return err(`hc interrupt failed: ${error.message}`);
        }
    }

    async kill(handle: CoAgentHandle): Promise<CoAgentResult<void>> {
        const cmd = [HERDR_CORE, 'kill', handle.backendId];
        try {
            const result = await this.executor(cmd);
            if (result.exitCode !== 0) {
                return err(
                    `hc kill failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`
                );
            }
            return ok(undefined);
        } catch (error: any) {
            return err(`hc kill failed: ${error.message}`);
        }
    }

    private async generateTerminalName(baseName: string): Promise<CoAgentResult<string>> {
        let name = `co-agent-${baseName}`
            .toLowerCase()
            .replace(/[^a-z0-9._-]/g, '')
            .substring(0, 32);

        const listResult = await this.listTerminalsInternal();
        if (!listResult.ok) {
            return listResult;
        }
        const terminals = listResult.value;
        name = this.mutateNameUntilAllowed(name, terminals);
        return ok(name);
    }

    private mutateNameUntilAllowed(name: string, terminals: HcTerminal[]): string {
        if (terminals.some(t => t.name === name)) {
            return this.mutateNameUntilAllowed(incrementName(name), terminals);
        }
        return name;
    }

    private async listTerminalsInternal(): Promise<CoAgentResult<HcTerminal[]>> {
        const cmd = [HERDR_CORE, 'ls', '--all', '--json'];
        const result = await this.executor(cmd);
        if (result.exitCode !== 0) {
            return err(`hc ls failed: ${result.stderr}`);
        }
        const parsed = JSON.parse(result.stdout) as HcLsResult;
        return ok(parsed.terminals);
    }

    async listTerminals(): Promise<CoAgentResult<TerminalInfo[]>> {
        const result = await this.listTerminalsInternal();
        if (!result.ok) {
            return result;
        }
        return ok(result.value.map(t => this.toTerminalInfo(t)));
    }

    async getTerminal(handle: CoAgentHandle): Promise<CoAgentResult<TerminalInfo>> {
        const result = await this.executor(['hc', 'get', handle.backendId, '--json']);
        if (result.exitCode !== 0) {
            return err(`hc get failed: ${result.stderr || result.stdout}`);
        }
        try {
            const parsed = JSON.parse(result.stdout) as HcTerminal;
            return ok(this.toTerminalInfo(parsed));
        } catch {
            return err('hc get output was not valid JSON');
        }
    }

    async waitFor(
        handle: CoAgentHandle,
        opts?: { timeoutMs?: number | undefined; signal?: AbortSignal | undefined }
    ): Promise<CoAgentWaitResult> {
        const timeoutMs = opts?.timeoutMs ?? this.context.defaultTimeoutMs ?? 300000;
        const budgetSeconds = Math.ceil(timeoutMs / 1000);
        // Give the supervisor a grace window past hc's own budget: `hc wait`
        // enforces `--timeout` itself, so if the supervisor has to kill it, hc
        // hung — a fault, not a plain timeout. Without the grace the two are
        // indistinguishable at the boundary.
        const supervisorGraceMs = Math.min(10_000, Math.max(1_000, timeoutMs * 0.1));
        const startedAt = Date.now();
        try {
            const result = await this.executor(
                ['hc', 'wait', handle.backendId, '--timeout', String(budgetSeconds)],
                undefined,
                timeoutMs + supervisorGraceMs,
                opts?.signal
            );
            if (result.aborted) {
                return { outcome: 'aborted', error: 'hc wait aborted' };
            }
            if (result.exitCode !== 0) {
                const detail = (result.stderr || result.stdout || '').trim();
                if (result.killed === true) {
                    return {
                        outcome: 'fault',
                        error:
                            `hc wait did not exit within ${budgetSeconds + Math.ceil(supervisorGraceMs / 1000)}s ` +
                            `and was killed${result.signal ? ` (${result.signal})` : ''}` +
                            (detail ? `: ${detail}` : ''),
                    };
                }
                // Structural budget expiry: hc exits on its own after spending
                // the requested budget. A small slack absorbs startup jitter.
                const slackMs = Math.min(1000, Math.max(10, timeoutMs * 0.05));
                if (Date.now() - startedAt + slackMs >= timeoutMs) {
                    return {
                        outcome: 'timeout',
                        error:
                            `hc wait timed out after ${budgetSeconds}s` +
                            (detail ? `: ${detail}` : ''),
                    };
                }
                return {
                    outcome: 'fault',
                    error: `hc wait failed: ${detail || `exit ${result.exitCode}`}`,
                };
            }
            return { outcome: 'completed' };
        } catch (error: any) {
            if (opts?.signal?.aborted) {
                return { outcome: 'aborted', error: 'hc wait aborted' };
            }
            return {
                outcome: 'fault',
                error: `hc wait failed: ${error?.message ?? String(error)}`,
            };
        }
    }

    private toTerminalInfo(t: HcTerminal): TerminalInfo {
        return {
            address: t.address,
            name: t.name,
            state: t.state,
            agent: t.agent,
            reason: 'reason' in t ? t.reason : undefined,
            agentStatus: t.state === 'live' ? agentStatusOf(t.status) : undefined,
            turn: t.turn,
        };
    }

    /** Derive Herdr space ID from working directory by matching space.folder */
    private async deriveSpaceFromDirectory(directory: string): Promise<string | undefined> {
        const realDir = await this.resolvePath(directory);
        const lsResult = await this.executor(['herdr-app', 'ls']);
        if (lsResult.exitCode !== 0) return undefined;
        try {
            const data = JSON.parse(lsResult.stdout) as { spaces: any[] };
            for (const space of data.spaces) {
                if (space.folder) {
                    const spaceDir = await this.resolvePath(space.folder);
                    if (spaceDir === realDir || realDir.startsWith(spaceDir + '/')) {
                        return space.id;
                    }
                }
            }
        } catch {
            // ignore parse errors
        }
        return undefined;
    }

    private async resolvePath(path: string): Promise<string> {
        try {
            const { stdout } = await promisify(execFile)('realpath', [path], {
                encoding: 'utf8' as const,
            });
            return stdout.trim();
        } catch {
            return path;
        }
    }

    private generateSpaceId(): string {
        const hex = Array.from({ length: 32 }, () =>
            Math.floor(Math.random() * 16).toString(16)
        ).join('');
        return `sp${hex}`;
    }
}

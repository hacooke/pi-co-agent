/**
 * Command executor interface for herdr backend.
 * Production uses async execFile; tests capture commands for assertion.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export interface CommandExecutor {
    (
        args: string[],
        env?: Record<string, string>,
        timeoutMs?: number,
        signal?: AbortSignal | undefined
    ): Promise<CommandResult>;
}

export interface CommandResult {
    stdout: string;
    stderr: string;
    exitCode: number;
    /** True when the process was killed via the caller's AbortSignal */
    aborted?: boolean;
}

const execFileAsync = promisify(execFile);

/**
 * Default system executor using execFile (non-blocking).
 * args[0] is the command (e.g., 'hc', 'herdr-app'), args.slice(1) are its arguments.
 */
export async function system_executor(
    args: string[],
    env?: Record<string, string>,
    timeoutMs?: number,
    signal?: AbortSignal
): Promise<CommandResult> {
    const launchTimeoutMs = timeoutMs ?? 300000;
    const [cmd, ...cmdArgs] = args;
    if (!cmd) {
        return { stdout: '', stderr: 'Empty command', exitCode: 1 };
    }
    try {
        const { stdout, stderr } = await execFileAsync(cmd, cmdArgs, {
            encoding: 'utf8' as const,
            timeout: launchTimeoutMs,
            env: env ?? process.env,
            signal,
        });
        return { stdout, stderr, exitCode: 0 };
    } catch (error: any) {
        if (signal?.aborted) {
            return {
                stdout: error.stdout ?? '',
                stderr: error.stderr ?? error.message ?? String(error),
                exitCode: error.status ?? 130,
                aborted: true,
            };
        }
        return {
            stdout: error.stdout ?? '',
            stderr: error.stderr ?? error.message ?? String(error),
            exitCode: error.status ?? 1,
        };
    }
}

/**
 * Creates a test command executor that captures commands for assertion.
 */
export function createTestCommandExecutor(
    capture: string[][],
    response: CommandResult = { stdout: '{}', stderr: '', exitCode: 0 }
): CommandExecutor {
    return async (args: string[]) => {
        capture.push(args);
        return response;
    };
}

/**
 * Command executor interface for herdr backend.
 * Production uses execFileSync; tests capture commands for assertion.
 */

import { execFileSync } from 'node:child_process';

export interface CommandExecutor {
    (args: string[], env?: Record<string, string>, timeoutMs?: number): Promise<CommandResult>;
}

export interface CommandResult {
    stdout: string;
    stderr: string;
    exitCode: number;
}

/**
 * Default system executor using execFileSync.
 * args[0] is the command (e.g., 'hc', 'herdr-app'), args.slice(1) are its arguments.
 */
export async function system_executor(
    args: string[],
    env?: Record<string, string>,
    timeoutMs?: number
): Promise<CommandResult> {
    const launchTimeoutMs = timeoutMs ?? 300000;
    const [cmd, ...cmdArgs] = args;
    if (!cmd) {
        return { stdout: '', stderr: 'Empty command', exitCode: 1 };
    }
    try {
        const stdout = execFileSync(cmd, cmdArgs, {
            encoding: 'utf8',
            timeout: launchTimeoutMs,
            env: env ?? process.env,
        });
        return { stdout, stderr: '', exitCode: 0 };
    } catch (error: any) {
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

#!/usr/bin/env node
/**
 * Tier-B soak harness: real terminals, real agents, real delivery.
 *
 * Scenarios
 *   fanin (default)  spawn N children that report immediately; measure how many
 *                    reports arrive, how fast, and whether any duplicate.
 *   restart          queue mail for a child, kill its terminal, relaunch the
 *                    same name, and check the queued mail still gets delivered.
 *
 * Usage
 *   npm run soak -- [--children=4] [--timeout=120000] [--restart] [--keep]
 *
 * Exits non-zero when a measured invariant fails (lost mail, duplicates,
 * cross-talk), not when a model simply fails to report (that is recorded as a
 * report-rate metric instead).
 */

import { randomUUID } from 'node:crypto';
import {
    initCoAgentApi,
    spawnCoAgentTask,
    closeCoAgentTask,
    messageCoAgentTask,
    waitForCoAgent,
    getSelfBackendId,
    inboxKeyOf,
} from '../dist/index.js';
import { createInboxStore } from '../dist/inbox/paths.js';

const args = new Map(
    process.argv.slice(2).map(raw => {
        const [key, value] = raw.replace(/^--/, '').split('=');
        return [key, value ?? 'true'];
    })
);
const childCount = Number.parseInt(args.get('children') ?? '4', 10);
const timeoutMs = Number.parseInt(args.get('timeout') ?? '120000', 10);
const restartMode = args.has('restart');
const keepTerminals = args.has('keep');
const runId = randomUUID().slice(0, 8);
const directory = process.env.SOAK_CWD ?? '/tmp';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const now = () => Date.now();

initCoAgentApi();
const store = await createInboxStore();
const self = getSelfBackendId();

if (!self) {
    console.error('soak: not running inside a backend terminal (HC_TERMINAL_ID missing)');
    process.exit(2);
}

const selfKey = await (async () => {
    const { getCoAgentTerminal } = await import('../dist/index.js');
    const info = await getCoAgentTerminal(self);
    if (!info.ok) throw new Error(`cannot resolve own terminal: ${info.error}`);
    return inboxKeyOf(info.value.address, info.value.name);
})();

/** Drain this process's inbox, returning messages (acked immediately). */
async function drainOwn() {
    const messages = await store.drain(selfKey);
    if (messages.length > 0) {
        await store.ack(
            selfKey,
            messages.map(message => message.id)
        );
    }
    return messages;
}

/** Messages drained but not yet claimed by a scenario step. */
const pool = [];

/**
 * Drain into the pool, then claim up to `count` messages containing `marker`.
 * Everything else stays pooled: collecting for one child must not discard
 * another child's report (which would make the harness under-report delivery).
 */
async function collectReports(count, marker, deadlineMs) {
    const claimed = [];
    while (now() < deadlineMs && claimed.length < count) {
        pool.push(...(await drainOwn()));
        for (let index = pool.length - 1; index >= 0; index--) {
            if (pool[index].body.includes(marker)) {
                claimed.push(pool[index]);
                pool.splice(index, 1);
            }
        }
        if (claimed.length < count) await sleep(250);
    }
    return claimed;
}

function summarise({ scenario, spawned, reports, expected, failures, latenciesMs }) {
    const duplicates = reports.length - new Set(reports.map(r => r.id)).size;
    const fromSet = new Set(reports.map(r => r.from));
    const crossTalk = reports.filter(r => !r.body.includes('SOAK-'));
    const missing = expected - new Set(reports.map(r => r.taskId)).size;
    return {
        scenario,
        runId,
        spawned,
        expected,
        received: reports.length,
        unique: new Set(reports.map(r => r.id)).size,
        missing: Math.max(0, missing),
        duplicates,
        senders: fromSet.size,
        crossTalk: crossTalk.length,
        reportRate: expected === 0 ? 1 : Number((reports.length / expected).toFixed(2)),
        latencyMs: latenciesMs.length
            ? {
                  min: Math.min(...latenciesMs),
                  median: latenciesMs.slice().sort((a, b) => a - b)[
                      Math.floor(latenciesMs.length / 2)
                  ],
                  max: Math.max(...latenciesMs),
              }
            : null,
        failures,
    };
}

async function scenarioFanIn() {
    const marker = `SOAK-${runId}`;
    const spawnedChildren = [];
    const failures = [];

    for (let index = 0; index < childCount; index++) {
        const prompt =
            `Send your parent a message via message_co_agent_parent with type 'report' whose body ` +
            `contains exactly ${marker}-${index}, then stop immediately. Do not do anything else.`;
        const result = await spawnCoAgentTask({
            name: `soak${runId}${index}`,
            prompt,
            directory,
        });
        if (!result.ok) {
            failures.push({ index, stage: 'spawn', error: result.error });
            continue;
        }
        spawnedChildren.push({ index, ...result.value, spawnedAt: now() });
    }

    const latenciesMs = [];
    const reports = [];
    for (const child of spawnedChildren) {
        const waited = await waitForCoAgent(child.backendId, { timeoutMs });
        if (!waited.ok) failures.push({ index: child.index, stage: 'wait', error: waited.error });
        const until = now() + timeoutMs;
        const found = await collectReports(1, `${marker}-${child.index}`, until);
        for (const message of found) {
            reports.push(message);
            latenciesMs.push(now() - child.spawnedAt);
        }
        if (found.length === 0) failures.push({ index: child.index, stage: 'report' });
    }

    if (!keepTerminals) {
        for (const child of spawnedChildren) {
            await closeCoAgentTask({ backendId: child.backendId }).catch(() => {});
        }
    }

    return summarise({
        scenario: 'fanin',
        spawned: spawnedChildren.length,
        reports,
        expected: spawnedChildren.length,
        failures,
        latenciesMs,
    });
}

async function scenarioRestart() {
    const marker = `SOAK-${runId}`;
    const name = `soakrestart${runId}`;
    const failures = [];
    const spawnedChildren = [];

    const first = await spawnCoAgentTask({
        name,
        prompt: 'Run this bash command and nothing else: sleep 240. Then stop.',
        directory,
    });
    if (!first.ok) return { scenario: 'restart', error: first.error };
    spawnedChildren.push(first.value);
    await sleep(8000);

    // Queue mail while the child is busy, then kill its terminal without the
    // purge that close_co_agent performs.
    const queued = await messageCoAgentTask({
        backendId: first.value.backendId,
        prompt: `Reply with a report containing ${marker}-RESTART, then stop.`,
        type: 'steer',
    });
    const { execFile } = await import('node:child_process');
    const run = command =>
        new Promise(resolve => execFile(command[0], command.slice(1), () => resolve(undefined)));
    await run(['hc', 'kill', first.value.backendId]);
    await sleep(2000);
    await run(['hc', 'rm', first.value.backendId]);

    const second = await spawnCoAgentTask({
        name,
        prompt: 'Check your inbox now and act on any message there, then stop.',
        directory,
    });
    if (!second.ok) failures.push({ stage: 'respawn', error: second.error });
    if (second.ok) spawnedChildren.push(second.value);

    const until = now() + timeoutMs;
    const reports = second.ok ? await collectReports(1, `${marker}-RESTART`, until) : [];

    if (!keepTerminals) {
        for (const child of spawnedChildren) {
            await closeCoAgentTask({ backendId: child.backendId, readOutput: false }).catch(
                () => {}
            );
        }
    }

    return {
        scenario: 'restart',
        runId,
        queued: queued.ok ? queued.value : `error: ${queued.error}`,
        respawned: second.ok,
        received: reports.length,
        unique: new Set(reports.map(r => r.id)).size,
        failures,
    };
}

const result = restartMode ? await scenarioRestart() : await scenarioFanIn();

console.log(JSON.stringify(result, null, 2));

// Fatal: a delivery invariant broke (duplicate delivery, or a report that
// belongs to another run). A child that never reported is a model/report-rate
// metric, not a delivery failure, so it is reported but not fatal.
const fatal =
    (result.duplicates ?? 0) > 0 ||
    (result.crossTalk ?? 0) > 0 ||
    (restartMode && result.received === 0);

process.exit(fatal ? 1 : 0);

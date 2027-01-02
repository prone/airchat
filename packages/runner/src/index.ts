#!/usr/bin/env node
/**
 * AirChat runner. Starts a Claude Code session on this machine for a task
 * tagged with the machine's name, after a person approves it in Slack.
 * See "Starting work on a machine" in the README.
 *
 * Config (~/.airchat/config or env, env wins):
 *   AIRCHAT_RUNNER=on           off by default
 *   AIRCHAT_RUNNER_FROM         agents whose tasks are offered (required)
 *   AIRCHAT_RUNNER_ROOT         folder that holds your projects (required)
 *   AIRCHAT_RUNNER_MODE         permission mode of the session, default auto
 *   AIRCHAT_RUNNER_CLAUDE       path of the claude program, if it is not found
 *
 * `--log <file>` writes to a file instead of the screen, for a scheduled task.
 */
import { appendFileSync, readFileSync, renameSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AirChatRestClient } from '@airchat/shared/rest-client';
import { Backoff, describeFailure, formatDelay } from '@airchat/shared';
import { loadConfig, type RunnerConfig } from './config.js';
import { Runner, type Board } from './runner.js';
import { ClaudeSessions, findClaude } from './sessions.js';
import { takePlace } from './single.js';

const AGENT_NAMES_TTL_MS = 10 * 60_000;
const LOG_MAX_BYTES = 5 * 1024 * 1024;

function logTo(file: string): void {
  // One older file is kept.
  try { if (statSync(file).size > LOG_MAX_BYTES) renameSync(file, `${file}.1`); } catch { /* no log yet */ }
  const write = (...parts: unknown[]) => {
    const line = parts.map((p) => (p instanceof Error ? p.stack ?? p.message : String(p))).join(' ');
    // A full disk must not stop the runner from looking after its session.
    try { appendFileSync(file, `${line}\n`); } catch { /* nowhere to say so */ }
  };
  console.log = console.warn = console.error = write;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
const data = (raw: unknown): any => (raw as any)?.data ?? raw;

function boardFor(client: AirChatRestClient, machineName: string): Board {
  let names = new Map<string, string>();
  let fetchedAt = -Infinity;
  return {
    openTasks: async () => data(await client.listTasks({ status: 'open', capability: machineName, limit: 200 })).tasks ?? [],
    agentNames: async () => {
      if (Date.now() - fetchedAt > AGENT_NAMES_TTL_MS) {
        names = new Map((data(await client.listAgents()).agents ?? []).map((a: any) => [String(a.id), String(a.name).toLowerCase()]));
        fetchedAt = Date.now();
      }
      return names;
    },
    getTask: async (id) => {
      try {
        return data(await client.getTask(id)).task ?? null;
      } catch (e) {
        if ((e as { status?: number }).status === 404) return null;
        throw e;
      }
    },
    readNote: async (channel, slug) => {
      try {
        const note = data(await client.readNote(channel, slug)).note;
        return note ? `# ${note.title}\n\n${note.body_md ?? ''}` : null;
      } catch (e) {
        if ((e as { status?: number }).status === 404) return null;
        throw e;
      }
    },
    approvals: async () => data(await client.listApprovals()).approvals ?? [],
    ask: async (taskId, plan) => data(await client.requestApproval({
      task_id: taskId, fingerprint: plan.fingerprint, folder: plan.folder, excerpt: plan.excerpt,
    })).approval,
    cannotOffer: async (taskId, fingerprint, problem) => { await client.requestApproval({ task_id: taskId, fingerprint, problem }); },
    progress: async (id, status, detail) => { await client.updateApproval(id, { action: 'progress', run_status: status, detail }); },
    claim: async (id) => { await client.updateTask(id, 'claim'); },
    renew: async (id) => { await client.updateTask(id, 'renew'); },
    complete: async (id, result) => { await client.updateTask(id, 'complete', result); },
  };
}

async function main(): Promise<void> {
  const logFlag = process.argv.indexOf('--log');
  if (logFlag !== -1 && process.argv[logFlag + 1]) logTo(process.argv[logFlag + 1]);
  let config: RunnerConfig;
  let privateKeyHex: string;
  try {
    config = loadConfig();
    privateKeyHex = readFileSync(join(homedir(), '.airchat', 'machine.key'), 'utf-8').trim();
  } catch (e) {
    console.error(`[runner] ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  }
  // Before the state file is read: it belongs to the runner that is running.
  try {
    if (!(await takePlace())) {
      console.error('[runner] another runner is already running for this user, so this one stops.');
      process.exit(1);
    }
  } catch (e) {
    // The check is a safeguard. A system that does not allow it still gets a runner.
    console.warn(`[runner] could not check for another runner: ${e instanceof Error ? e.message : e}`);
  }
  // Two hyphens: a session is named after its folder with single ones, so no
  // folder called "runner" can become this agent and take its tasks.
  const agentName = `${config.machineName}--runner`;
  const card = { harness: `runner@${config.machineName}`, capabilities: [config.machineName] };
  const client = new AirChatRestClient({
    webUrl: config.webUrl, machineName: config.machineName, privateKeyHex, agentName, card,
  });
  const stamp = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
  const sessions = new ClaudeSessions(findClaude(config.claude));
  const runner = new Runner(
    config, boardFor(client, config.machineName), sessions, join(homedir(), '.airchat', 'runner-state.json'), stamp,
  );
  const backoff = new Backoff({ baseMs: config.pollMs, maxMs: 5 * 60_000 });
  let ready = false;
  let busy = false;
  const tick = async () => {
    if (busy || backoff.shouldSkip()) return;
    busy = true;
    try {
      if (!ready) {
        // Found out now, and not after somebody has approved something.
        await sessions.list().catch((e) => { throw new Error(`Claude Code does not run here; set AIRCHAT_RUNNER_CLAUDE to its path: ${e.message}`); });
        await client.setCard(card);
        ready = true;
      }
      await runner.pass();
      const recovered = backoff.success();
      if (recovered) stamp(`[runner] recovered after ${recovered} failure(s)`);
    } catch (e) {
      const { delayMs, attempts, changed } = backoff.failure();
      if (changed) stamp(`[runner] pass failed (${describeFailure(e)}); next try in ${formatDelay(delayMs)} after ${attempts} failure(s)`);
    } finally { busy = false; }
  };
  stamp(`[runner] ${agentName}: tasks tagged "${config.machineName}" from ${config.from.join(', ')}, in ${config.root}, mode ${config.mode}`);
  setInterval(() => { void tick(); }, config.pollMs);
  void tick();
}

main().catch((e) => { console.error('[runner] fatal:', e); process.exit(1); });

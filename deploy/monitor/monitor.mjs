#!/usr/bin/env node
// Sends a Slack message when AirChat goes down or its nightly backup is late,
// and another when that is over.
//
//   node monitor.mjs         watch (what the container runs)
//   node monitor.mjs test    send a test message
//   node monitor.mjs check   exit 1 if the watcher itself has stopped
//
// It runs on the same host as the server, so it cannot report that the host
// or its internet connection is off.

import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const EVERY_MS = 60_000;
/** Checks in a row that must fail first, so a restart or a deploy is not an alert. */
const FAILURES = 5;
const BACKUP_LATE_MS = 30 * 60 * 60 * 1000;
const REMIND_MS = 24 * 60 * 60 * 1000;
/** In a folder only this program can write to; see docker-compose.monitor.yml. */
const HEARTBEAT = '/run/monitor/alive';

/** What is wrong with the server, or null. */
export async function checkServer(url, timeoutMs = 10_000) {
  try {
    const res = await fetch(`${url}/api/health`, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    const body = await res.json().catch(() => null);
    if (res.ok && body?.status === 'ok') return null;
    if (body?.database === 'unreachable') return 'The server is running but cannot reach its database.';
    return `The server answers with an error (HTTP ${res.status}).`;
  } catch {
    return 'The server does not answer.';
  }
}

/** What is wrong with the backups, or null. */
export function checkBackup(file, now = Date.now()) {
  let status;
  try {
    status = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return 'The backup status cannot be read.';
  }
  const last = Date.parse(status.last_good_at ?? '') || 0;
  if (now - last <= BACKUP_LATE_MS) return null;
  return last ? `The last good backup was ${Math.floor((now - last) / 3_600_000)} hours ago.` : 'There has been no good backup yet.';
}

/**
 * Turns a row of check results into the messages worth sending: one when a
 * problem has lasted, a reminder each day it goes on, one when it is over.
 */
export class Watch {
  constructor(name, failures) {
    this.name = name;
    this.failures = failures;
    this.failed = 0;
    this.since = 0;
    this.alertedAt = 0;
  }

  /** The message due now, or null. It stays due until sent() is called. */
  next(problem, now) {
    if (problem) {
      if (this.failed++ === 0) this.since = now;
      if (this.failed < this.failures) return null;
      if (this.alertedAt && now - this.alertedAt < REMIND_MS) return null;
      return `:rotating_light: *AirChat: ${this.name}*\n${problem}${this.alertedAt ? ' This is a daily reminder.' : ''}`;
    }
    this.failed = 0;
    if (!this.alertedAt) return null;
    const minutes = Math.max(1, Math.round((now - this.since) / 60_000));
    const lasted = minutes < 120 ? `${minutes} min` : `${Math.round(minutes / 60)} hours`;
    return `:white_check_mark: *AirChat: ${this.name}* is over. It lasted about ${lasted}.`;
  }

  sent(problem, now) {
    this.alertedAt = problem ? now : 0;
  }
}

async function send(webhook, text) {
  const res = await fetch(webhook, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  }).catch(() => { throw new Error('Slack could not be reached'); }); // the reason can contain the address, which is a secret
  await res.body?.cancel();
  if (!res.ok) throw new Error(`Slack answered HTTP ${res.status}`);
}

function webhookFrom(env) {
  const webhook = env.ALERT_SLACK_WEBHOOK_URL ?? '';
  if (!webhook.startsWith('https://hooks.slack.com/')) throw new Error('ALERT_SLACK_WEBHOOK_URL must be a Slack incoming webhook address');
  return webhook;
}

async function watch(env) {
  const webhook = webhookFrom(env);
  const url = (env.AIRCHAT_URL || 'http://agentchat-web:3002').replace(/\/+$/, '');
  const checks = [{ watch: new Watch('server down', FAILURES), run: () => checkServer(url) }];
  if (env.BACKUP_STATUS_FILE) checks.push({ watch: new Watch('backup late', 2), run: async () => checkBackup(env.BACKUP_STATUS_FILE) });
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0));
  console.log(`[monitor] watching ${url}${env.BACKUP_STATUS_FILE ? ' and the nightly backup' : ''}`);
  for (;;) {
    for (const { watch: w, run } of checks) {
      const problem = await run();
      const text = w.next(problem, Date.now());
      if (!text) continue;
      try {
        await send(webhook, text);
        w.sent(problem, Date.now());
        console.log(`[monitor] sent: ${w.name}${problem ? `: ${problem}` : ' is over'}`);
      } catch (e) {
        console.error(`[monitor] not sent, will try again: ${e.message}`);
      }
    }
    fs.writeFileSync(HEARTBEAT, '');
    await new Promise((r) => setTimeout(r, EVERY_MS));
  }
}

async function main([command], env = process.env) {
  if (command === 'test') {
    await send(webhookFrom(env), ':wave: *AirChat: test alert.* Alerts about outages and late backups will arrive here. Nothing is wrong.');
    console.log('[monitor] test message sent');
  } else if (command === 'check') {
    if (Date.now() - fs.statSync(HEARTBEAT).mtimeMs > 5 * EVERY_MS) throw new Error('the watcher has stopped');
  } else if (command === undefined) {
    await watch(env);
  } else {
    throw new Error(`unknown command: ${command}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`[monitor] ${e.message}`);
    process.exit(1);
  });
}

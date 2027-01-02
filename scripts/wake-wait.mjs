// wake-wait.mjs — waits for a direct message and wakes an idle session.
//
// Wired to Claude Code's Stop and SessionStart events with `asyncRewake`: it
// runs in the background while the session sits idle, and exiting with code 2
// starts a turn with what it wrote to stderr. It holds
// GET /api/v2/work/wait open, so a message reaches the session when it is
// stored, not when the user next types.
//
// It does nothing unless ~/.airchat/config turns waking on (AIRCHAT_WAKE),
// and it wakes only for a direct message from a sender on the allowlist
// (AIRCHAT_WAKE_FROM). What the woken turn may do is enforced by
// wake-gate.mjs; see wake-lib.mjs for the rules.

import { readFileSync, realpathSync } from 'fs';
import { createHash } from 'crypto';
import { join } from 'path';
import { openClient, unwrap, cacheDir, readConfig, readJson, readJsonBody, writeJson } from './hook-client.mjs';
import { normalizeState } from './check-work-plan.mjs';
import { formatWork } from './check-work-format.mjs';
import { homedir } from 'os';
import {
  wakeSettings, wakeCandidates, wakeBudget, wakePreface, wokenRecord, projectFolder, safeSessionId, waiterCurrent, earlyAnswers, earlyPauseMs,
  retryPauseMs, withoutFileReferences, newDirectMessages, listedByName, senderPaused, keptWakes, NOTICE_MARK, WAKE_MESSAGE_CHARS,
} from './wake-lib.mjs';
import {
  setMarker, clearMarker, readWoken, claimWaiter, claimMention, gateState, subagentsBusy, audit, pruneStale, readMarker,
  writeTicket, dropTicket, setCurrentSession, currentSession, touchWaiter, turnRunning,
} from './wake-session.mjs';

const WAIT_SECONDS = 50;
const HELD_WAIT_SECONDS = 15;
// Stop waiting after this long; the next Stop or SessionStart starts another.
const MAX_LIFETIME_MS = 12 * 60 * 60 * 1000;
const MAX_BACKOFF_MS = 5 * 60 * 1000;
const MIN_ASK_INTERVAL_MS = 1000;

let hookInput = {};
try { hookInput = JSON.parse(readFileSync(0, 'utf-8')) ?? {}; } catch {}
const sessionId = safeSessionId(hookInput.session_id);
if (!sessionId) process.exit(0);

const client = openClient();
if (!client) process.exit(0);
let settings = wakeSettings(client.config, client.agentName);
if (!settings.listens) process.exit(0);

// Claude Code starts this script itself, so the parent process is the session
// on screen. After /clear that process is on a new session id while a waiter
// for the old one may still be running; noting the id here lets that one see
// it has been replaced and stop.
const claudePid = process.ppid;
setCurrentSession(claudePid, sessionId);

// One waiter per session. Every Stop runs this script; without the claim each
// turn would leave another process holding a request open.
// A waiter from before an update is replaced, or an open session would go on
// with the old rules for up to twelve hours.
const version = createHash('sha256');
for (const file of ['wake-wait.mjs', 'wake-lib.mjs', 'wake-session.mjs', 'hook-client.mjs', 'check-work-format.mjs']) {
  version.update(readFileSync(new URL(file, import.meta.url)));
}
if (!claimWaiter(sessionId, version.digest('hex').slice(0, 12))) process.exit(0);
pruneStale();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const started = Date.now();
// False once Claude Code has gone or has moved to another session.
const stillMine = () => waiterCurrent({
  holder: readMarker(sessionId, 'waiter'),
  pid: process.pid,
  parent: process.ppid,
  startedUnder: claudePid,
  current: currentSession(claudePid),
  sessionId,
});
const stateFile = join(cacheDir, `work-state-${client.agentName}.json`);
const wakeFile = join(cacheDir, `wake-state-${client.agentName}.json`);

/** Ask the server once; null on any failure (the caller backs off). */
async function ask(after, seconds) {
  const query = after ? `?after=${encodeURIComponent(after)}&timeout=${seconds}` : '';
  const res = await client.get(`/api/v2/work/wait${query}`, (seconds + 15) * 1000);
  // 503 with Retry-After: the server is full for now. That passes, so wait
  // and ask again: giving up here would leave the session deaf to wakes until
  // a person next typed, and "full" is something another machine can cause.
  // 503 without it: waiting is turned off on the server. 404: a server from
  // before this endpoint. For those two there is nothing to wait on.
  if (res.status === 503 || res.status === 404) {
    const pause = retryPauseMs(res.headers.get('retry-after'));
    return res.status === 503 && pause !== null ? { busyMs: pause } : { gone: true };
  }
  if (!res.ok) return null;
  return unwrap(await readJsonBody(res));
}

const real = (path) => { try { return realpathSync(path); } catch { return path; } };

/**
 * A message may be waiting that has not been dealt with: the session was busy,
 * the server did not answer, or a limit was reached. It is looked at again
 * after the next wait. Forgetting it here would leave it until another message
 * arrived or the user typed.
 */
let held = false;
/** Seconds the next wait may take. Short while something is held for a turn to end. */
let waitSeconds = WAIT_SECONDS;

/** The machine each agent is registered from, as the server has it. */
async function machinesByAgent() {
  const res = await client.get('/api/v2/agents', 10_000);
  if (!res.ok) throw new Error(`agents: HTTP ${res.status}`);
  const agents = unwrap(await readJsonBody(res))?.agents;
  return new Map((Array.isArray(agents) ? agents : []).map((a) => [String(a.name).toLowerCase(), a.machine]));
}

const SAY = {
  sender: 'this session is not set to be woken by you. Its user can allow it with AIRCHAT_WAKE_FROM in ~/.airchat/config',
  pause: 'you have woken this session many times with no person coming by, so it is paused for you until its user types there',
  limit: 'this session has been woken as often as it may be in an hour. It will look again later',
  setup: 'this session cannot be woken because of how it is set up. Its user has to look at it',
};

/** Tell senders, at most once an hour each, that their message is waiting. */
async function tellSenders(messages, why, now) {
  // Nobody is waiting to hear about a message from yesterday.
  const recent = messages.filter((m) => !(now - Date.parse(m.timestamp) > 60 * 60 * 1000));
  for (const from of new Set(recent.map((m) => String(m.from).toLowerCase()))) {
    const state = readJson(wakeFile, {}) ?? {};
    const told = state.told && typeof state.told === 'object' ? state.told : {};
    if (now - (told[from] ?? 0) < 60 * 60 * 1000) continue;
    writeJson(wakeFile, { ...state, told: { ...told, [from]: now } });
    try {
      await client.post('/api/v2/dm', { target_agent: from, content: `${NOTICE_MARK} Your message has arrived but has not been read yet: ${SAY[why]}. No reply is needed.` });
    } catch {} // The message itself is not lost; only this notice is.
  }
}

/** Skips already written to the audit log; a held message is looked at many times. */
const logged = new Set();

/**
 * A message arrived. Wake the session if it is idle and the message is from
 * an allowlisted sender; if a turn is running, leave a note for wake-inject.
 * Returns only when there is nothing to wake for, or not yet (`held`).
 */
async function onChange(isNew) {
  held = true;
  waitSeconds = HELD_WAIT_SECONDS;
  const settled = () => { held = false; waitSeconds = WAIT_SECONDS; };
  if (!stillMine()) process.exit(0);
  if (turnRunning(sessionId, hookInput.transcript_path)) {
    if (isNew) setMarker(sessionId, 'pending');
    return;
  }
  // The settings are read again each time, so a change reaches open sessions.
  settings = wakeSettings(readConfig() ?? client.config, client.agentName);
  if (!settings.wakes) return settled();
  // The user's turn is over but a subagent it started is still at work. The
  // tool gate restricts the whole session, so waking now would stop that work.
  // Asked again after every wait until the subagent is done.
  if (settings.tier !== 'act' && subagentsBusy(sessionId)) return;

  const res = await client.get('/api/v2/work');
  if (!res.ok) throw new Error(`work: HTTP ${res.status}`);
  const payload = unwrap(await readJsonBody(res));
  const state = normalizeState(readJson(stateFile));
  const messages = newDirectMessages(payload?.mentions, state.seen);
  const machines = settings.machines.length && messages.some((m) => !listedByName(m, settings)) ? await machinesByAgent() : new Map();
  const allowed = wakeCandidates(messages, settings, state.seen, (name) => machines.get(name) ?? null);
  // That took a moment: another waiter may have taken over, or a turn begun.
  if (!stillMine()) process.exit(0);
  if (turnRunning(sessionId, hookInput.transcript_path)) return;

  const now = Date.now();
  const wakeState = readJson(wakeFile, {}) ?? {};
  // Not waking leaves the message unread; it is shown when the user next
  // types, as it would be with waking off.
  const skip = async (why, reason, list) => {
    const senders = [...new Set(list.map((m) => String(m.from).toLowerCase()))];
    const key = `${reason}:${senders}`;
    if (!logged.has(key)) { logged.add(key); audit({ event: 'wake-skipped', reason, session: sessionId, agent: client.agentName, senders }); }
    // Checking the setup runs a program, so that is not repeated every minute.
    if (why === 'setup') settled();
    await tellSenders(list, why, now);
  };
  const strangers = messages.filter((m) => !allowed.includes(m));
  if (strangers.length) await skip('sender', 'sender not allowed', strangers);
  const paused = allowed.filter((m) => senderPaused(wakeState.wakes, m, wakeState.userAt, now));
  if (paused.length) await skip('pause', 'sender paused until the user types', paused);

  const candidates = allowed.filter((m) => !paused.includes(m)).filter((m) => claimMention(m.mention_id, sessionId));
  if (!candidates.length) return settled();

  const senders = [...new Set(candidates.map((m) => String(m.from).toLowerCase()))];
  // Nothing about the next few seconds changes these, so wait the full time.
  waitSeconds = WAIT_SECONDS;
  if (!wakeBudget(wakeState.wakes, now).allowed) return skip('limit', 'hourly limit', candidates);
  if (settings.tier !== 'act') {
    // The home folder and the session's folder can each be reached by a link.
    const homes = [homedir(), real(homedir())];
    if (!projectFolder(hookInput.cwd, homes) || !projectFolder(real(hookInput.cwd), homes)) return skip('setup', 'session is not in a project folder', candidates);
    const gate = gateState(hookInput.cwd);
    if (gate === 'missing') return skip('setup', 'tool gate hook not installed', candidates);
    if (gate !== 'ok') return skip('setup', 'tool gate hook does not work; run "npx airchat" to repair it', candidates);
  }

  // Mark the session woken BEFORE anything else, and check it took: the gate
  // reads this file, so a wake without it would be an unrestricted turn. The
  // ticket does the same for the turn the wake starts, whichever session id
  // it runs under and even if a typed prompt lifts the mark first (see
  // check-work.mjs).
  const earlier = readMarker(sessionId, 'woken');
  const record = wokenRecord(settings.tier, senders, now, readWoken(sessionId));
  const ticket = writeTicket(record);
  const marked = ticket !== null && setMarker(sessionId, 'woken', record)
    && readMarker(sessionId, 'woken') === JSON.stringify(record);
  const undo = () => {
    if (ticket) dropTicket(ticket);
    if (earlier === null) clearMarker(sessionId, 'woken'); else setMarker(sessionId, 'woken', earlier);
  };
  if (!marked) { undo(); return skip('setup', 'marker not written', candidates); }
  // A person may have started a turn while this was asking the server. Their
  // turn must not be restricted: take the mark back and hand over to
  // wake-inject.
  if (turnRunning(sessionId, hookInput.transcript_path)) { undo(); setMarker(sessionId, 'pending'); return; }

  clearMarker(sessionId, 'calls');
  for (const m of candidates) state.seen[String(m.mention_id)] = now;
  writeJson(stateFile, state);
  writeJson(wakeFile, { ...(readJson(wakeFile, {}) ?? {}), wakes: [...keptWakes(wakeState.wakes, now), { at: now, from: senders }] });
  audit({ event: 'wake', session: sessionId, agent: client.agentName, tier: settings.tier, senders, messages: candidates.length });

  process.stderr.write(wakePreface(settings.tier, ticket) + withoutFileReferences(formatWork({ mentions: candidates }, { messageChars: WAKE_MESSAGE_CHARS })) + '\n');
  process.exit(2);
}

let cursor = null;
let backoff = 2000;
let lastAsk = 0;
/** Waits in a row that were answered early. */
let early = 0;
while (Date.now() - started < MAX_LIFETIME_MS && stillMine()) {
  try {
    touchWaiter(sessionId);
    // Never ask more than once a second, whatever the server answers: a
    // server that answers at once every time must not turn this into a loop.
    const sinceLast = Date.now() - lastAsk;
    if (sinceLast < MIN_ASK_INTERVAL_MS) await sleep(MIN_ASK_INTERVAL_MS - sinceLast);
    // And after a run of waits that were not held, pause longer each time.
    const pause = earlyPauseMs(early);
    if (pause) await sleep(pause);
    lastAsk = Date.now();
    const seconds = waitSeconds;
    const answer = await ask(cursor, seconds);
    if (answer?.gone) process.exit(0);
    if (answer?.busyMs) { await sleep(answer.busyMs); continue; }
    if (!answer || typeof answer.cursor !== 'string') throw new Error('no answer');
    backoff = 2000;
    const first = cursor === null;
    early = first ? 0 : earlyAnswers(early, Date.now() - lastAsk, seconds);
    cursor = answer.cursor;
    // The first answer only says where "now" is. Anything already unread is
    // the Stop hook's to show; it runs alongside this script. The exception
    // is a session still in a woken state: the Stop hook shows it nothing, so
    // messages that arrived during the woken turn are looked for here.
    if (first ? readWoken(sessionId) !== null : answer.changed || held) await onChange(answer.changed === true);
  } catch {
    await sleep(backoff);
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
  }
}
process.exit(0);

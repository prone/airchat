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
// (AIRCHAT_WAKE_FROM), or, with AIRCHAT_WAKE_ASK=on, after the user said yes
// to it in Slack. What the woken turn may do is enforced by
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
  retryPauseMs, withoutFileReferences, newDirectMessages, listedByName, senderPaused, keptWakes, toolsToAskFor, NOTICE_MARK, WAKE_MESSAGE_CHARS,
} from './wake-lib.mjs';
import {
  setMarker, clearMarker, readWoken, claimWaiter, claimMention, gateState, subagentsBusy, audit, pruneStale, readMarker,
  writeTicket, dropTicket, setCurrentSession, currentSession, touchWaiter, turnRunning, refusedTools,
} from './wake-session.mjs';

const WAIT_SECONDS = 50;
const HELD_WAIT_SECONDS = 15;
/** A message older than this is not asked about: nobody is waiting for it any more. */
const ASK_WITHIN_MS = 60 * 60 * 1000;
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

/** Messages this process has asked the user about. */
const asked = new Set();
/** Set when this session turned out not to be wakeable: checking runs a program, so it is done once. */
let unfit = false;

/**
 * The user's answers in Slack: this agent's open questions, yeses nobody has
 * used yet, and senders that may always wake this machine. Null when asking is
 * off or the server does not know how.
 */
async function slackAnswers() {
  if (!settings.asks) return null;
  const res = await client.get('/api/v2/wake-requests');
  if (res.status === 404 || res.status === 403) return null;
  if (!res.ok) throw new Error(`wake-requests: HTTP ${res.status}`);
  const answers = unwrap(await readJsonBody(res));
  return {
    requests: Array.isArray(answers?.requests) ? answers.requests : [],
    allowed: (Array.isArray(answers?.allowed) ? answers.allowed : []).map((s) => String(s).toLowerCase()).filter((s) => s !== settings.self),
  };
}

/** Ask the user in Slack about one message. Returns whether they are, or have been, asked. */
async function askUser(body) {
  const key = `${body.kind}:${body.mention_id}`;
  if (asked.has(key)) return true;
  const res = await client.post('/api/v2/wake-requests', body);
  // Not a message that can be asked about; the sender is told as before.
  if (res.status >= 400 && res.status < 500 && res.status !== 429) return false;
  if (!res.ok) throw new Error(`wake-requests: HTTP ${res.status}`);
  const state = unwrap(await readJsonBody(res))?.state;
  if (state !== 'asked') return false;
  asked.add(key);
  audit({ event: 'asked', kind: body.kind, session: sessionId, agent: client.agentName });
  return true;
}

/** Why this session may not be woken to read and reply, or null when it may. */
function setupProblem() {
  // The home folder and the session's folder can each be reached by a link.
  const homes = [homedir(), real(homedir())];
  if (!projectFolder(hookInput.cwd, homes) || !projectFolder(real(hookInput.cwd), homes)) return 'session is not in a project folder';
  const gate = gateState(hookInput.cwd);
  if (gate === 'missing') return 'tool gate hook not installed';
  return gate === 'ok' ? null : 'tool gate hook does not work; run "npx airchat" to repair it';
}

const SAY = {
  asked: 'this session does not know you yet, so its user is being asked in Slack whether you may wake it',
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
 * `mail` false: only the user's answers in Slack are looked at.
 */
async function onChange(isNew, mail = true) {
  held = true;
  waitSeconds = HELD_WAIT_SECONDS;
  if (!stillMine()) process.exit(0);
  if (turnRunning(sessionId, hookInput.transcript_path)) {
    if (isNew) setMarker(sessionId, 'pending');
    return;
  }
  // The settings are read again each time, so a change reaches open sessions.
  settings = wakeSettings(readConfig() ?? client.config, client.agentName);
  if (!settings.wakes) { held = false; waitSeconds = WAIT_SECONDS; return; }
  // The user's turn is over but a subagent it started is still at work. The
  // tool gate restricts the whole session, so waking now would stop that work.
  // Asked again after every wait until the subagent is done.
  if (settings.tier !== 'act' && subagentsBusy(sessionId)) return;

  // Asking is an extra: when it fails, senders on the list still wake the
  // session, and the question is tried again after the next wait.
  let failed = false;
  const attempt = async (what) => { try { return await what(); } catch { failed = true; return null; } };
  const askedBefore = asked.size;
  const answers = await attempt(slackAnswers);
  if (answers) {
    for (const yes of answers.requests.filter((r) => r.status === 'once')) if (!unfit) await attempt(() => wakeAfterYes(yes));
    // A woken turn that reached for other tools: may it have them?
    const woken = readWoken(sessionId);
    if (woken?.tier === 'reply' && Array.isArray(woken.mentions) && woken.mentions.length === 1) {
      const tools = toolsToAskFor(refusedTools(sessionId, woken.at));
      if (tools.length) await attempt(() => askUser({ kind: 'work', mention_id: woken.mentions[0], tools }));
    }
  }
  // While a question is open, the answer is looked for after every wait. One
  // asked just now is not in `answers` yet.
  const open = () => failed || asked.size > askedBefore || (answers?.requests.length ?? 0) > 0;
  const settled = () => { held = open(); waitSeconds = held ? HELD_WAIT_SECONDS : WAIT_SECONDS; };
  if (!mail) return settled();

  const res = await client.get('/api/v2/work');
  if (!res.ok) throw new Error(`work: HTTP ${res.status}`);
  const payload = unwrap(await readJsonBody(res));
  const state = normalizeState(readJson(stateFile));
  const messages = newDirectMessages(payload?.mentions, state.seen);
  const machines = settings.machines.length && messages.some((m) => !listedByName(m, settings)) ? await machinesByAgent() : new Map();
  const known = answers ? { ...settings, from: [...settings.from, ...answers.allowed] } : settings;
  const allowed = wakeCandidates(messages, known, state.seen, (name) => machines.get(name) ?? null);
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
  if (strangers.length) {
    const recent = answers ? strangers.filter((m) => !(now - Date.parse(m.timestamp) > ASK_WITHIN_MS)) : [];
    const waiting = [];
    for (const m of recent) {
      // One question at a time per sender; the next message has its turn after it.
      const open = answers.requests.some((r) => r.kind === 'sender' && String(r.sender?.name).toLowerCase() === String(m.from).toLowerCase())
        || waiting.some((w) => w.from === m.from);
      if (open || asked.has(`sender:${m.mention_id}`)) { waiting.push(m); continue; }
      // No point in a yes that this session could do nothing with.
      unfit ||= setupProblem() !== null;
      if (!unfit && await attempt(() => askUser({ kind: 'sender', mention_id: m.mention_id }))) waiting.push(m);
    }
    if (waiting.length) await skip('asked', 'sender not allowed yet; the user is asked', waiting);
    const rest = strangers.filter((m) => !waiting.includes(m));
    // Not while asking fails: the next try may still reach the user.
    if (rest.length && !failed) await skip('sender', 'sender not allowed', rest);
  }
  const paused = allowed.filter((m) => senderPaused(wakeState.wakes, m, wakeState.userAt, now));
  if (paused.length) await skip('pause', 'sender paused until the user types', paused);

  const ready = allowed.filter((m) => !paused.includes(m));
  // One message a turn when the user can be asked for more, so that what a turn
  // was refused belongs to one message. The next one wakes it after this turn.
  const first = settings.asks ? ready.find((m) => claimMention(m.mention_id, sessionId)) : null;
  const candidates = settings.asks ? (first ? [first] : []) : ready.filter((m) => claimMention(m.mention_id, sessionId));
  if (!candidates.length) return settled();

  const senders = [...new Set(candidates.map((m) => String(m.from).toLowerCase()))];
  // Nothing about the next few seconds changes these, so wait the full time.
  waitSeconds = WAIT_SECONDS;
  if (!wakeBudget(wakeState.wakes, now).allowed) return skip('limit', 'hourly limit', candidates);
  if (settings.tier !== 'act') {
    const problem = setupProblem();
    if (problem) return skip('setup', problem, candidates);
  }
  const notStarted = startTurn(candidates, settings.tier);
  if (notStarted) return skip('setup', notStarted, candidates);
}

/**
 * The user said yes in Slack. The yes is used up first, so that it cannot
 * start two turns, and handed back when the turn cannot start after all; the
 * turn gets the text that was shown there. Returns only when nothing started.
 */
async function wakeAfterYes(request) {
  const work = request.kind === 'work';
  // The next turn needs the gate as well, so a yes does not replace it.
  const problem = setupProblem();
  if (problem) { unfit = true; return audit({ event: 'wake-skipped', reason: problem, session: sessionId, agent: client.agentName }); }
  // The same name can belong to sessions in different folders. The work is for
  // the one that was woken by this message and asked, and no other.
  if (!stillMine()) process.exit(0);
  if (turnRunning(sessionId, hookInput.transcript_path) || !claimMention(request.mention_id, sessionId)) return;
  const path = `/api/v2/wake-requests/${encodeURIComponent(request.id)}`;
  const res = await client.post(path, { action: 'use' });
  // Another session of this agent was first, or it is too late.
  if (res.status === 409) return;
  if (!res.ok) throw new Error(`wake-requests: HTTP ${res.status}`);
  const used = unwrap(await readJsonBody(res))?.request;
  if (used?.id !== request.id || !used.sender?.name) return;
  const problemNow = !stillMine() ? 'replaced by another waiter' : startTurn([{
    mention_id: used.mention_id, channel: 'direct-messages', from: used.sender.name, source: used.source,
    content: used.content + (used.cut ? '\n(The message goes on, but the user was shown only this part.)' : ''),
  }], work ? 'act' : 'reply', work);
  audit({ event: 'wake-skipped', reason: problemNow ?? 'a turn had begun', session: sessionId, agent: client.agentName });
  const back = await client.post(path, { action: 'return' });
  if (!back.ok) audit({ event: 'yes-lost', session: sessionId, agent: client.agentName });
}

/**
 * Wake the session with these messages: ends this process. Returns why not
 * when it could not. `once`: the tier is for this one turn.
 */
function startTurn(candidates, tier, once = false) {
  if (!stillMine()) process.exit(0);
  const now = Date.now();
  const senders = [...new Set(candidates.map((m) => String(m.from).toLowerCase()))];
  // Mark the session woken BEFORE anything else, and check it took: the gate
  // reads this file, so a wake without it would be an unrestricted turn. The
  // ticket does the same for the turn the wake starts, whichever session id
  // it runs under and even if a typed prompt lifts the mark first (see
  // check-work.mjs).
  const earlier = readMarker(sessionId, 'woken');
  const record = {
    ...wokenRecord(tier, senders, now, readWoken(sessionId)),
    ...(once ? { once: true } : settings.asks ? { mentions: candidates.map((m) => String(m.mention_id)) } : {}),
  };
  const ticket = writeTicket(record);
  const marked = ticket !== null && setMarker(sessionId, 'woken', record)
    && readMarker(sessionId, 'woken') === JSON.stringify(record);
  const undo = () => {
    if (ticket) dropTicket(ticket);
    if (earlier === null) clearMarker(sessionId, 'woken'); else setMarker(sessionId, 'woken', earlier);
  };
  if (!marked) { undo(); return 'marker not written'; }
  // A person may have started a turn while this was asking the server. Their
  // turn must not be restricted: take the mark back and hand over to
  // wake-inject.
  if (turnRunning(sessionId, hookInput.transcript_path)) { undo(); setMarker(sessionId, 'pending'); return null; }

  clearMarker(sessionId, 'calls');
  const state = normalizeState(readJson(stateFile));
  for (const m of candidates) state.seen[String(m.mention_id)] = now;
  writeJson(stateFile, state);
  writeJson(wakeFile, { ...(readJson(wakeFile, {}) ?? {}), wakes: [...keptWakes((readJson(wakeFile, {}) ?? {}).wakes, now), { at: now, from: senders }] });
  audit({ event: 'wake', session: sessionId, agent: client.agentName, tier, ...(once ? { once } : {}), senders, messages: candidates.length });

  process.stderr.write(wakePreface(tier, ticket, { asks: settings.asks, once }) + withoutFileReferences(formatWork({ mentions: candidates }, { messageChars: WAKE_MESSAGE_CHARS })) + '\n');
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
    // An answer in Slack may also have come while no session was waiting.
    const wasWoken = readWoken(sessionId) !== null;
    if (first ? wasWoken || settings.asks : answer.changed || held) await onChange(answer.changed === true, !first || wasWoken);
  } catch {
    await sleep(backoff);
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
  }
}
process.exit(0);

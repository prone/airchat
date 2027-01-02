// Decisions for the wake hooks (wake-wait, wake-gate, wake-inject), kept pure
// (no I/O) so they can be unit-tested.
//
// "Waking" means a direct message starts a turn in an idle session with no
// person present. That turn reads text another agent wrote, so three things
// are decided here and nowhere else:
//
//   who may wake a session   an allowlist of sender names, empty by default
//   what a woken turn may do a tier; `reply` allows reading files in the
//                            project and answering the sender, nothing else
//   when that ends           only when a person types a prompt
//
// The tool rules are enforced by a PreToolUse hook, not by asking the model
// to behave, so they hold even if the message talks the model round.

import { resolve, sep, isAbsolute, parse } from 'node:path';

export const DIRECT_MESSAGES_CHANNEL = 'direct-messages';
export const MAX_WAKES_PER_HOUR = 30;
/**
 * Times one agent may wake another before a person has to come by. Two
 * sessions that keep answering each other stop here instead of running all
 * night; typing in the session starts the count again, and so does a day.
 */
export const MAX_WAKES_PER_SENDER = 20;
/** Characters of a message shown to a turn that cannot look up the rest. */
export const WAKE_MESSAGE_CHARS = 6000;
/** Tool calls one woken turn may make before the rest are refused. */
export const MAX_TOOLS_PER_WAKE = 40;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const AGENT_NAME_RE = /^[a-z0-9][a-z0-9-]{0,99}$/;
const MACHINE_RE = /^machine:([a-z0-9][a-z0-9-]{0,99})$/;
const TIERS = ['off', 'notify', 'reply', 'act'];

/**
 * Wake settings for one agent, from ~/.airchat/config:
 *
 *   AIRCHAT_WAKE=reply                    off (default) | notify | reply | act
 *   AIRCHAT_WAKE_FROM=nas-a,machine:mac   senders that may wake any agent here:
 *                                         an agent, or every agent of a machine
 *   AIRCHAT_WAKE_FROM.<agent>=nas-a       senders for one agent (replaces the
 *                                         machine-wide list for that agent)
 *   AIRCHAT_WAKE_ASK=on                   ask the user in Slack about a sender
 *                                         that is not listed, and about work a
 *                                         `reply` turn may not do. Only with
 *                                         `reply`; off by default
 *
 * Anything unrecognised reads as `off`: a typo must not widen what runs.
 */
export function wakeSettings(config, agentName) {
  const raw = String(config?.AIRCHAT_WAKE ?? '').trim().toLowerCase();
  const tier = TIERS.includes(raw) ? raw : 'off';
  const own = config?.[`AIRCHAT_WAKE_FROM.${agentName}`];
  const list = own !== undefined ? own : config?.AIRCHAT_WAKE_FROM;
  const entries = String(list ?? '').split(',').map((s) => s.trim().toLowerCase());
  const from = entries.filter((s) => AGENT_NAME_RE.test(s));
  const machines = entries.map((s) => MACHINE_RE.exec(s)?.[1]).filter(Boolean);
  const asks = tier === 'reply' && String(config?.AIRCHAT_WAKE_ASK ?? '').trim().toLowerCase() === 'on';
  return {
    tier,
    asks,
    self: String(agentName ?? '').toLowerCase(),
    from: [...new Set(from)],
    machines: [...new Set(machines)],
    /** The waiter runs: messages reach a busy session between tool calls. */
    listens: tier !== 'off',
    /** An idle session may be started by a message. */
    wakes: (tier === 'reply' || tier === 'act') && (asks || from.length + machines.length > 0),
  };
}

/** A session id is used in file names, so it has to look like one. */
export function safeSessionId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value) ? value : null;
}

/**
 * Whether a UserPromptSubmit was typed by a person.
 *
 * Claude Code fires that event for things nobody typed too: a wake arrives as
 * "<task-notification>…", a message from another session as
 * "<cross-session-message …>", and the hook input has no field that says
 * which. So anything that starts like a tag is treated as not typed. That
 * errs the safe way: a person whose prompt happens to start with "<tag>"
 * stays restricted for one more prompt; a synthetic prompt never lifts the
 * restriction.
 */
export function isTypedPrompt(prompt) {
  // Invisible characters in front of a tag must not make it read as typed.
  const text = String(prompt ?? '').replace(/^[\s\p{Cc}\p{Cf}]+/u, '');
  if (!text) return false;
  return !/^<[A-Za-z][A-Za-z0-9_-]*[\s>/]/.test(text);
}

/**
 * A notice one waiter sends to say that a message did not wake its session.
 * It never wakes anyone and is never answered with another notice, so two
 * waiters cannot keep each other busy. Anyone can write this text; all it
 * gets them is a message that waits.
 */
export const NOTICE_MARK = '[AirChat notice]';
const NOTICE_RE = /^(@[a-z0-9-]+\s+)?\[AirChat notice\]/i;

const senderOf = (m) => String(m.from ?? '').toLowerCase();

/** Whether the sender is listed by name. */
export function listedByName(m, settings) {
  return settings.from.includes(senderOf(m));
}

/**
 * Whether the sender is on a listed machine. `machineOf` gives the machine
 * whose key registered an agent, as the server has it: a name that merely
 * starts like a machine's counts for nothing. Mail from oneself never counts.
 */
function listedByMachine(m, settings, machineOf) {
  const machine = machineOf(senderOf(m));
  return typeof machine === 'string' && senderOf(m) !== settings.self && settings.machines.includes(machine.toLowerCase());
}

/**
 * Of the unread mentions, the ones that may wake this session: direct
 * messages, from an allowlisted sender, that this agent has not been shown.
 * `from` is assigned by the server from the sender's key, never taken from
 * the message text.
 */
export function wakeCandidates(mentions, settings, seen, machineOf = () => null) {
  if (!settings.wakes) return [];
  return newDirectMessages(mentions, seen)
    .filter((m) => listedByName(m, settings) || listedByMachine(m, settings, machineOf));
}

/** Direct messages this agent has not been shown, whoever sent them. */
export function newDirectMessages(mentions, seen) {
  if (!Array.isArray(mentions)) return [];
  return mentions.filter((m) => {
    const id = String(m?.mention_id ?? '');
    return id
      && !(id in (seen ?? {}))
      && m.channel === DIRECT_MESSAGES_CHANNEL
      // A conversation message is not a direct message to this agent alone:
      // other participants, who may not be on the allowlist, are part of the
      // thread, and a woken turn can only answer its sender. It waits for the
      // next ordinary turn.
      && !m.conversation_id
      && !NOTICE_RE.test(String(m.content ?? ''));
  });
}

/**
 * How long to pause for a Retry-After header: its whole seconds, kept between
 * 5 seconds and 5 minutes. Null when the header is absent or is not a plain
 * number of seconds, so the caller can tell "full for now" from "turned off".
 */
export function retryPauseMs(header) {
  if (typeof header !== 'string' || !/^\d{1,9}$/.test(header.trim())) return null;
  return Math.min(Math.max(Number(header.trim()), 5), 300) * 1000;
}

/**
 * How many waits in a row came back early, given one more answer.
 *
 * The server was asked to hold the wait for `holdSeconds`. An answer in under
 * half of that is early. One early answer is normal: a message arrived. A run
 * of them is a server that is not holding the wait at all, and without a
 * growing pause the waiter would ask it once a second for its whole life.
 */
export function earlyAnswers(count, elapsedMs, holdSeconds) {
  return elapsedMs < (holdSeconds * 1000) / 2 ? Math.min(count + 1, 16) : 0;
}

/** The pause before the next wait: none after one early answer, then 2 s doubling to 60 s. */
export function earlyPauseMs(count) {
  return count < 2 ? 0 : Math.min(1000 * 2 ** (count - 1), 60_000);
}

/** The wakes of the last day, as { at, from }. Older versions stored plain times. */
export function keptWakes(wakes, now) {
  return (Array.isArray(wakes) ? wakes : [])
    .map((w) => (Number.isFinite(w) ? { at: w, from: [] } : w))
    .filter((w) => Number.isFinite(w?.at) && now - w.at < DAY_MS)
    .map((w) => ({ at: w.at, from: Array.isArray(w.from) ? w.from.map(String) : [] }));
}

/** Whether another wake is allowed within the hour. */
export function wakeBudget(wakes, now) {
  return { allowed: keptWakes(wakes, now).filter((w) => now - w.at < HOUR_MS).length < MAX_WAKES_PER_HOUR };
}

/**
 * Whether this sender has woken the agent as often as it may with no person
 * coming by. A message the server marks as written by a person always may.
 */
export function senderPaused(wakes, mention, userAt, now) {
  if (mention.source === 'claude.ai' || mention.source === 'slack') return false;
  const since = Number.isFinite(userAt) ? userAt : 0;
  return keptWakes(wakes, now).filter((w) => w.at > since && w.from.includes(senderOf(mention))).length >= MAX_WAKES_PER_SENDER;
}

/**
 * Whether the last thing in a transcript is the user stopping the turn, later
 * than `since`. Claude Code runs no Stop hook then, so the note that a turn is
 * running would stay, and no message could wake the session again.
 */
export function interruptedAfter(transcriptTail, since) {
  for (const line of String(transcriptTail).split('\n').reverse()) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.type !== 'user' && entry?.type !== 'assistant') continue;
    const content = entry.message?.content;
    const text = Array.isArray(content) ? content.find((c) => c?.type === 'text')?.text : content;
    return entry.type === 'user' && typeof text === 'string' && /^\[Request interrupted by user/.test(text)
      && Date.parse(entry.timestamp) > since;
  }
  return false;
}

// ── Wake tickets ────────────────────────────────────────────────────────────
// The waiter knows the session id it was started with, but the turn it starts
// may run under another one: after /clear the session has a new id while the
// old waiter is still running. So the restriction cannot be keyed on the
// waiter's session id alone. Each wake carries a one-time ticket in its first
// line, the waiter stores what the ticket stands for, and the prompt hook of
// the turn that receives it switches the restriction on for that session.
// Message text that imitates a ticket names no stored one and does nothing.

const TICKET_RE = /\[AirChat wake ticket ([a-f0-9]{32})\]/g;

/** The tickets in a prompt nobody typed. */
export function wakeTickets(prompt) {
  const found = new Set();
  for (const match of String(prompt ?? '').matchAll(TICKET_RE)) {
    found.add(match[1]);
    if (found.size >= 8) break;
  }
  return [...found];
}

/**
 * The marker for the session that received a ticket: the ticket's senders
 * added to any earlier wake's, at the stricter of the two tiers.
 */
export function ticketRecord(ticket, now, earlier = null) {
  const limited = (t) => t !== 'act';
  const tier = (earlier && limited(earlier.tier)) || limited(ticket?.tier) ? 'reply' : 'act';
  return {
    ...wokenRecord(tier, Array.isArray(ticket?.senders) ? ticket.senders : [], now, earlier),
    ...(Array.isArray(ticket?.mentions) ? { mentions: ticket.mentions } : {}),
    ...(ticket?.once === true ? { once: true } : {}),
  };
}

/**
 * What is left of a woken marker when its turn ends, or null when it stays as
 * it is. A yes in Slack was for that one turn: whatever starts the next one,
 * a background command that finishes for example, is restricted again.
 */
export function afterTurn(woken) {
  return woken?.tier === 'act' && woken.once === true ? { ...wokenRecord('reply', woken.senders ?? [], woken.at), worked: true } : null;
}

/**
 * AirChat tools a `reply` turn may call, by the part after the server name.
 * Nothing that reads the board is here: the message that woke the session is
 * already in front of it, and anything else it read could be passed on.
 */
const REPLY_AIRCHAT_TOOLS = new Set(['send_direct_message', 'mark_mentions_read']);

/**
 * AirChat lookups that agents make out of habit, and that no message is about.
 * Refused like the rest, but no reason to ask the user. Reading and searching
 * messages is not here: a message can ask for that.
 */
const HABIT_TOOLS = [
  'check_work', 'check_board', 'check_tasks', 'airchat_help', 'airchat_doctor', 'message_receipts', 'find_agents',
  'list_channels', 'channel_read_status',
];
/** And those a `reply` turn has: then the refusal was about an argument. */
const NOT_ASKED_FOR = new Set([...REPLY_AIRCHAT_TOOLS, ...HABIT_TOOLS]);
/** The refused tools the user is asked about. */
export function toolsToAskFor(refused) {
  return [...new Set(refused)].filter((t) => /^[A-Za-z0-9_-]{1,100}$/.test(t) && !NOT_ASKED_FOR.has(airchatToolName(t))).slice(0, 20);
}

/** The process id in a waiter marker, which reads "<pid> <version>". */
export function waiterPid(marker) {
  return Number(String(marker ?? '').split(' ')[0]);
}

/**
 * Whether a waiter should carry on: it still holds its session's waiter
 * marker, the Claude Code process that started it is still its parent, and
 * that process is still on the session the waiter was started for. After
 * /clear the last one stops being true, and the waiter must not wake anyone.
 */
export function waiterCurrent({ holder, pid, parent, startedUnder, current, sessionId }) {
  return waiterPid(holder) === pid && parent === startedUnder && typeof current === 'string' && current === sessionId;
}

/**
 * What a woken session is told, above the message itself. `asks`: the user can
 * be asked in Slack for more. `once`: the user was, and said yes.
 */
export function wakePreface(tier, ticket = '', { asks = false, once = false } = {}) {
  const limits = once
    ? 'The user of this session read this message in Slack and allowed this session to do what it asks, with its normal tools, in this turn only. '
      + 'Do that and nothing beyond it, then tell the sender the result with send_direct_message. What is not finished when the turn ends needs a new yes.'
    : tier === 'act'
    ? 'This session is set to act on such messages with its normal tools.'
    : 'In this turn your tools are limited to reading files in this project and answering the sender on AirChat ' +
      '(send_direct_message to the sender, mark_mentions_read). Other tools are refused; do not look for a way round that. ' +
      'Do not put an @name in your reply: it would notify another agent, so such a reply is refused.'
      + (asks
        ? ' If the message asks for work that needs another tool, call that tool once: it is refused, and when this turn ends the user is asked in Slack whether this session may do the work. '
          + 'Tell the sender that the user is being asked, and end the turn. After a yes you are given the message again. Do not do this for a message you can answer without it. These are never asked about, so do not call them: ' + HABIT_TOOLS.join(', ') + '.'
        : '');
  return [
    // First, so it survives if a long notice is ever cut short.
    ...(ticket ? [`[AirChat wake ticket ${ticket}]`] : []),
    'A direct message arrived on AirChat while this session was idle, and started this turn. No person typed it.',
    limits,
    'If it asks something you can answer, reply to the sender, then call mark_mentions_read. If it only acknowledges or thanks, mark it read and do not reply.',
    '',
    '',
  ].join('\n');
}

/**
 * The marker for a new wake. Senders of an earlier wake the user has not come
 * back from stay allowed, so a second message does not cut off the first
 * sender's reply.
 */
export function wokenRecord(tier, senders, now, earlier = null) {
  const kept = Array.isArray(earlier?.senders) ? earlier.senders : [];
  const all = [...kept, ...senders].map((s) => String(s).toLowerCase()).filter((s) => AGENT_NAME_RE.test(s));
  // `worked`: it has had its normal tools after a yes, which the user is told.
  return { tier, senders: [...new Set(all)], at: now, ...(earlier?.worked || earlier?.once ? { worked: true } : {}) };
}

/**
 * Whether a settings file (parsed JSON) wires the tool gate to PreToolUse for
 * every tool. wake-wait.mjs will not wake a `reply` session without it:
 * AIRCHAT_WAKE set by hand, with no gate installed, would otherwise start
 * turns nothing restricts.
 */
export function hasGateHook(settings) {
  return gateCommands(settings).length > 0;
}

/** The commands of the tool gate hooks in a settings file, as Claude Code would run them. */
export function gateCommands(settings) {
  const entries = settings?.hooks?.PreToolUse;
  if (!Array.isArray(entries)) return [];
  return entries
    .filter((entry) => (entry?.matcher === undefined || entry.matcher === '' || entry.matcher === '*') && Array.isArray(entry?.hooks))
    .flatMap((entry) => entry.hooks)
    .filter((h) => h?.type === 'command' && typeof h.command === 'string' && h.command.includes('wake-gate.mjs'))
    .map((h) => h.command);
}

/**
 * Message text for a woken turn, with every "@word" pulled apart. A harness
 * may read "@path/to/file" in a prompt as "attach this file", which would hand
 * the turn a file without the Read call the gate checks.
 */
export function withoutFileReferences(text) {
  return String(text).replace(/[@\uff20\ufe6b](?=\S)/g, '@ ');
}

// ── The tool gate ───────────────────────────────────────────────────────────

/** Harmless tools that only load tool definitions. */
const REPLY_PLAIN_TOOLS = new Set(['ToolSearch']);

// Files a `reply` turn may not read even inside the project: an allowlisted
// sender that has itself been subverted could otherwise ask for them and have
// them sent back in the reply. Every dot-file and dot-folder is refused
// (.env, .git, .mcp.json, .envrc, .vercel, supabase/.temp, ...), and so is any
// folder or file whose name suggests credentials, keys, certificates or a
// database. The name list is a second line of defence, not a boundary: a
// secret kept in a file with an ordinary name (config.json) is not caught.
const SECRET_NAME_RE = new RegExp('^(' + [
  'id_(rsa|dsa|ecdsa|ed25519).*',
  '.*\\.(pem|key|p12|pfx|keystore|jks|kdbx|ovpn|tfstate|tfvars|env|crt|cer|der|sqlite3?|db|sql|dump|bak|keychain|keychain-db)(\\..*)?',
  '.*(secret|credential|password|passwd|token|api[-_]?key|private[-_]?key|service[-_]?account|kubeconfig).*',
  'env(\\..*)?', '(auth|keys?|creds?|aws|gcp|azure)\\.(json|ya?ml|toml|ini|cfg|conf)', '.*[-_.]sa\\.json', 'wallet\\..*',
  'database\\.ya?ml', 'wp-config\\.php', 'netrc', 'npmrc', 'pypirc',
].join('|') + ')$', 'i');

// Exact names: another server whose name merely ends in "airchat" is not it.
const AIRCHAT_SERVERS = new Set(['airchat', 'claude_ai_Airchat']);

function airchatToolName(toolName) {
  // mcp__<server>__<tool>; the server is "airchat" for the local MCP server
  // and "claude_ai_Airchat" for the claude.ai connector.
  const match = /^mcp__([A-Za-z0-9_-]+?)__([a-z_]+)$/.exec(String(toolName ?? ''));
  if (!match) return null;
  return AIRCHAT_SERVERS.has(match[1]) ? match[2] : null;
}

/** True when `target` is `root` or inside it. Both must be resolved paths. */
function isInside(root, target) {
  return target === root || target.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** A file strictly inside `base` with no dot or secret-looking part below it. */
function plainFileIn(base, candidate) {
  if (candidate === base || !isInside(base, candidate)) return false;
  const parts = candidate.slice(base.length).split(sep).filter(Boolean);
  // NFKC folds fullwidth and other compatibility forms of a letter to the
  // plain one. Look-alike letters from another alphabet are not caught.
  return parts.length > 0 && !parts.some((p) => p.startsWith('.') || SECRET_NAME_RE.test(p.normalize('NFKC')));
}

/**
 * Whether a folder can stand as "the project": not "/", and not the home
 * folder or anything above it, where "inside the project" would take in the
 * user's whole account.
 *
 * `home` may be a list: HOME can be a link, and the home folder is then
 * known by two names. The folder must not match any of them.
 */
export function projectFolder(cwd, home) {
  if (typeof cwd !== 'string' || !cwd) return false;
  const folder = resolve(cwd);
  // "/", or on Windows the top of any drive or network share.
  if (folder === parse(folder).root) return false;
  const homes = (Array.isArray(home) ? home : [home]).filter((h) => typeof h === 'string' && h);
  return !homes.some((h) => isInside(folder, resolve(h)));
}

/**
 * Whether a `reply` turn may read this path.
 *
 * `realPath` and `realCwd` are the file and the project folder with symlinks
 * resolved by the caller; `home` is the user's home folder. Everything has to
 * be certain, and anything that is not is refused:
 *
 *  - the path is absolute and already in its plain form: no "~", no "..", no
 *    stray spaces. The gate must be checking the same file the Read tool will
 *    open, and it cannot know how the tool would expand anything else;
 *  - the file exists, and both the path as written and the file it really is
 *    sit inside the project, so a link cannot aim a read outside it. The
 *    project folder is resolved too because it is often reached through a
 *    link itself (/tmp on macOS is /private/tmp);
 *  - the project is a real project folder: not "/", not the home folder or
 *    anything above it, where "inside the project" would mean everything.
 */
export function readablePath(cwd, filePath, realPath, realCwd, home = null) {
  if (typeof filePath !== 'string' || !filePath || typeof cwd !== 'string' || !cwd) return false;
  if (typeof realPath !== 'string' || !realPath || typeof realCwd !== 'string' || !realCwd) return false;
  // eslint-disable-next-line no-control-regex
  if (filePath !== filePath.trim() || /[\u0000-\u001f\u007f]/.test(filePath)) return false;
  // Windows takes "/" and "\" as the same separator, so C:/a/b is as plain as
  // C:\a\b. Elsewhere a backslash is an ordinary character in a name.
  const plain = sep === '\\' ? filePath.replaceAll('/', sep) : filePath;
  if (!isAbsolute(plain) || resolve(plain) !== plain) return false;
  // On Windows "notes.txt:x" is a second, hidden stream of notes.txt, which no
  // listing shows. A colon belongs only in the drive.
  if (sep === '\\' && plain.slice(parse(plain).root.length).includes(':')) return false;

  const root = resolve(cwd);
  const realRoot = resolve(realCwd);
  if (!projectFolder(root, home) || !projectFolder(realRoot, home)) return false;
  if (!plainFileIn(root, plain) && !plainFileIn(realRoot, plain)) return false;
  return plainFileIn(realRoot, resolve(realPath));
}

/**
 * Decide one tool call in a woken turn.
 *
 * @param woken  the marker written when the session was woken:
 *               { tier, senders: string[] }
 * @param input  the PreToolUse hook input (tool_name, tool_input, cwd)
 * @param realPathOf  resolves symlinks for a path, or returns null
 * @param env    { home, calls, linksOf }: the user's home folder (or its names), how many
 *               tool calls this woken turn has been allowed so far, and a
 *               function giving the number of names (hard links) a regular
 *               file has, or null when it is not a regular file
 * @returns {{ allow: boolean, reason?: string }}
 */
export function gateDecision(woken, input, realPathOf = () => null, env = {}) {
  if (!woken || woken.tier === 'act') return { allow: true };
  // Any tier this code does not know is treated as the strictest one.
  const tool = String(input?.tool_name ?? '');
  const args = input?.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const refuse = (why) => ({
    allow: false,
    reason: `AirChat: ${why} This turn was started by a direct message, not by the user, so only reading files in this project and replying to the sender are allowed. The user can do the rest when they are back.`,
  });

  if (Number.isFinite(env.calls) && env.calls >= MAX_TOOLS_PER_WAKE) {
    return refuse('this turn has used all the tool calls a woken turn gets. End the turn.');
  }

  if (REPLY_PLAIN_TOOLS.has(tool)) return { allow: true };

  if (tool === 'Read') {
    const filePath = args.file_path;
    const cwd = String(input?.cwd ?? '');
    const real = typeof filePath === 'string' && filePath ? realPathOf(filePath) : null;
    if (!readablePath(cwd, filePath, real, cwd ? realPathOf(cwd) : null, env.home ?? null)) {
      return refuse('that file is outside this project, may hold secrets, or was not given as a full plain path.');
    }
    // A hard link is a second name for a file that may really live outside
    // the project or under a dot or secret name, and resolving the path does
    // not show it. So only a regular file with exactly one name is read.
    const links = typeof env.linksOf === 'function' ? env.linksOf(real) : null;
    return links === 1
      ? { allow: true }
      : refuse('that is not a regular file, or it is hard-linked, so it may be a file from outside this project under another name.');
  }

  const airchat = airchatToolName(tool);
  if (airchat && REPLY_AIRCHAT_TOOLS.has(airchat)) {
    if (airchat === 'send_direct_message') {
      const target = typeof args.target_agent === 'string' ? args.target_agent.toLowerCase() : '';
      const senders = Array.isArray(woken.senders) ? woken.senders.map((s) => String(s).toLowerCase()) : [];
      if (!senders.includes(target)) return refuse('a woken turn may only message the agent that woke it.');
      // The server notifies every @name in the text, not only the target, so
      // a reply could otherwise reach (and wake) agents nobody allowed.
      // Look-alike @ signs (fullwidth, small) are folded to "@" first, so this
      // check can never be looser than the server's.
      if (typeof args.content !== 'string' || /@[A-Za-z0-9_-]/.test(args.content.normalize('NFKC'))) {
        return refuse('a reply from a woken turn may not contain an @name, which would notify another agent. Write the name without the @.');
      }
    }
    return { allow: true };
  }

  return refuse(`${tool || 'that tool'} is not available.`);
}

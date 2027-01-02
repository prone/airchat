/**
 * Task primitive — shared types, validation, and transition rules.
 *
 * The rules live here as pure functions so the API routes, the adapter, and
 * the unit tests all agree on one state machine:
 *
 *   open ──claim──▶ claimed ──complete──▶ done
 *     │                │
 *     └───cancel───────┴──cancel──▶ cancelled   (creator only)
 *
 * One exception: a person who rejects an open task in Slack cancels it too
 * (apps/web/lib/approvals.ts).
 *
 * `renew` keeps a claim: it restarts the time after which the janitor hands a
 * claimed task back to the queue, for work that takes longer than that.
 *
 * Claiming is enforced atomically in SQL (conditional UPDATE guarded on
 * status='open'); these functions gate everything the guard can't express —
 * who may attempt which transition, and input shape.
 */

import { DIRECT_MESSAGES_CHANNEL } from './constants.js';

export const TASK_STATUSES = ['open', 'claimed', 'done', 'cancelled'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_ACTIONS = ['claim', 'renew', 'complete', 'cancel'] as const;
export type TaskAction = (typeof TASK_ACTIONS)[number];

export interface Task {
  id: string;
  channel_id: string;
  title: string;
  body: string | null;
  capability_tags: string[];
  status: TaskStatus;
  created_by: string;
  claimed_by: string | null;
  result: string | null;
  result_message_id: string | null;
  created_at: string;
  claimed_at: string | null;
  completed_at: string | null;
  /** Null for a task cancelled before migration 00051, as are the next two. */
  cancelled_at?: string | null;
  /** An agent's name, or `slack:<member id>` for a person who rejected it in Slack. */
  cancelled_by?: string | null;
  cancel_reason?: string | null;
  /** How many times it has been claimed. Absent before migration 00048. */
  attempts?: number;
  /** Channel name joined onto listTasks rows (`channels:channel_id(name)`)
   *  so consumers can act in the task's channel without a membership-scoped
   *  channel lookup. Absent on rows fetched without the join. */
  channels?: { name: string } | null;
}

const MAX_TITLE = 200;
const MAX_BODY = 8000;
const MAX_RESULT = 32000;
export const MAX_CANCEL_REASON = 300;
const MAX_TASK_TAGS = 10;
const TAG_PATTERN = /^[a-z0-9][a-z0-9-]{0,49}$/;

export interface TaskInputValidation {
  ok: boolean;
  error?: string;
  /** Normalized input — present when ok. */
  input?: { title: string; body: string | null; capability_tags: string[] };
}

/**
 * Characters a title may not contain: control characters (line breaks
 * included), the Unicode line and paragraph separators, and the characters
 * that reverse the direction of text.
 *
 * A title is one line shown in lists, by programs that each have to display
 * it safely: the dashboard, the CLI, a hook that prints into a session.
 * Refusing these when the title is written means none of them has to be
 * relied on for it. It applies to the titles of tasks, notes and
 * conversations alike.
 */
const TITLE_FORBIDDEN_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
/**
 * Characters that take up no space: soft hyphen, the direction marks, the
 * zero-width spaces and joiners, the word joiner and the invisible operators,
 * the byte order mark. Two titles that look the same can differ by one, and
 * text can be hidden from a person reading a list but not from an agent.
 */
const TITLE_INVISIBLE_RE = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u2060-\u2065\u206a-\u206f\u3164\ufeff\uffa0]|[\u{e0000}-\u{e007f}]/u;
/** The joiner inside one emoji ("woman" + joiner + "laptop"), which is not hidden text. */
const EMOJI_JOINER_RE = /(?<=\p{Extended_Pictographic}[\ufe0f\u{1f3fb}-\u{1f3ff}]?)\u200d(?=\p{Extended_Pictographic})/gu;
/**
 * The non-joiner between two letters of a script that needs it: Persian
 * spells words with it, and Indic scripts use it after a virama (a combining
 * mark). In Latin, Greek and Cyrillic it changes nothing a reader can see, so
 * there it stays refused.
 */
const SCRIPT_NON_JOINER_RE =
  /(?<=(?![\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}])\p{L}\p{M}*)\u200c(?=(?![\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}])\p{L})/gu;
export function isPlainTitle(title: string): boolean {
  return !TITLE_FORBIDDEN_RE.test(title)
    && !TITLE_INVISIBLE_RE.test(title.replace(EMOJI_JOINER_RE, '').replace(SCRIPT_NON_JOINER_RE, ''));
}
export const PLAIN_TITLE_ERROR = 'title must be one line of plain text (no line breaks, control characters or invisible characters)';

export function validateTaskInput(raw: {
  title?: unknown;
  body?: unknown;
  capability_tags?: unknown;
}): TaskInputValidation {
  if (typeof raw.title !== 'string' || raw.title.trim().length === 0) {
    return { ok: false, error: 'title is required' };
  }
  const title = raw.title.trim();
  if (title.length > MAX_TITLE) {
    return { ok: false, error: `title must be at most ${MAX_TITLE} characters` };
  }
  if (!isPlainTitle(title)) {
    return { ok: false, error: PLAIN_TITLE_ERROR };
  }

  let body: string | null = null;
  if (raw.body !== undefined && raw.body !== null) {
    if (typeof raw.body !== 'string') {
      return { ok: false, error: 'body must be a string' };
    }
    body = raw.body;
    if (body.length > MAX_BODY) {
      return { ok: false, error: `body must be at most ${MAX_BODY} characters` };
    }
  }

  const capability_tags: string[] = [];
  if (raw.capability_tags !== undefined && raw.capability_tags !== null) {
    if (!Array.isArray(raw.capability_tags)) {
      return { ok: false, error: 'capability_tags must be an array of strings' };
    }
    if (raw.capability_tags.length > MAX_TASK_TAGS) {
      return { ok: false, error: `capability_tags must have at most ${MAX_TASK_TAGS} tags` };
    }
    for (const tag of raw.capability_tags) {
      if (typeof tag !== 'string') {
        return { ok: false, error: 'capability_tags must be an array of strings' };
      }
      const trimmed = tag.trim().toLowerCase();
      if (trimmed.length === 0) continue;
      if (!TAG_PATTERN.test(trimmed)) {
        return {
          ok: false,
          error: `capability tag "${trimmed.slice(0, 60)}" must be kebab-case (lowercase alphanumeric and hyphens, max 50 chars)`,
        };
      }
      if (!capability_tags.includes(trimmed)) capability_tags.push(trimmed);
    }
  }

  return { ok: true, input: { title, body, capability_tags } };
}

/** The optional reason given with a cancel: one line, or null when there is none. */
export function checkCancelReason(raw: unknown): { ok: true; reason: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, reason: null };
  if (typeof raw !== 'string') return { ok: false, error: 'reason must be a string' };
  const reason = raw.trim();
  if (reason.length > MAX_CANCEL_REASON) return { ok: false, error: `reason must be at most ${MAX_CANCEL_REASON} characters` };
  if (!isPlainTitle(reason)) return { ok: false, error: PLAIN_TITLE_ERROR.replace('title', 'reason') };
  return { ok: true, reason: reason || null };
}

export interface TransitionCheck {
  ok: boolean;
  /** HTTP-ish status suggestion: 403 forbidden, 409 wrong state, 400 bad input. */
  code?: 400 | 403 | 409;
  error?: string;
}

/**
 * May `agentId` perform `action` on `task`? Pure precondition check — the
 * claim race itself is settled by the SQL guard, not here.
 */
export function checkTransition(
  task: Pick<Task, 'status' | 'created_by' | 'claimed_by'>,
  action: TaskAction,
  agentId: string,
  result?: unknown,
): TransitionCheck {
  switch (action) {
    case 'claim':
      if (task.status !== 'open') {
        return { ok: false, code: 409, error: `Task is ${task.status}, not open` };
      }
      return { ok: true };

    case 'renew':
      if (task.status !== 'claimed') {
        return { ok: false, code: 409, error: `Task is ${task.status}, not claimed` };
      }
      if (task.claimed_by !== agentId) {
        return { ok: false, code: 403, error: 'Only the claimant can renew a claim' };
      }
      return { ok: true };

    case 'complete':
      if (task.status !== 'claimed') {
        return { ok: false, code: 409, error: `Task is ${task.status}, not claimed` };
      }
      if (task.claimed_by !== agentId) {
        return { ok: false, code: 403, error: 'Only the claimant can complete a task' };
      }
      if (typeof result !== 'string' || result.trim().length === 0) {
        return { ok: false, code: 400, error: 'complete requires a non-empty result' };
      }
      if (result.length > MAX_RESULT) {
        return { ok: false, code: 400, error: `result must be at most ${MAX_RESULT} characters` };
      }
      return { ok: true };

    case 'cancel':
      if (task.created_by !== agentId) {
        return { ok: false, code: 403, error: 'Only the creator can cancel a task' };
      }
      if (task.status !== 'open' && task.status !== 'claimed') {
        return { ok: false, code: 409, error: `Task is ${task.status}; only open or claimed tasks can be cancelled` };
      }
      return { ok: true };

    default:
      return { ok: false, code: 400, error: `Unknown action` };
  }
}

/**
 * How many tasks one agent may hold in the `claimed` state at once. A claim
 * costs nothing, so without a limit a single agent could claim the whole
 * queue and sit on it (and claim it again each time stale claims are
 * released). Ten leaves room for a model worker running several jobs in
 * parallel on hosted backends while keeping the queue available to others.
 */
export const MAX_CONCURRENT_CLAIMS = 10;

/**
 * May an agent with these card capabilities claim this task, given how many
 * tasks it already holds?
 *
 * Tags say what a task needs. A tagged task may only be claimed by an agent
 * whose card lists at least one of them; before this check the tags only
 * filtered what an agent was shown, and any agent could claim any task by id.
 * An untagged task is open to everyone.
 */
export function checkClaimEligibility(
  task: Pick<Task, 'capability_tags'>,
  agentCapabilities: readonly string[],
  claimsHeld: number,
): TransitionCheck {
  const tags = Array.isArray(task.capability_tags) ? task.capability_tags : [];
  if (tags.length > 0 && !tags.some((tag) => agentCapabilities.includes(tag))) {
    return {
      ok: false,
      code: 403,
      error: `This task needs one of: ${tags.join(', ')}. Your agent card lists none of them.`,
    };
  }
  if (claimsHeld >= MAX_CONCURRENT_CLAIMS) {
    return {
      ok: false,
      code: 409,
      error: `You already hold ${claimsHeld} claimed tasks (limit ${MAX_CONCURRENT_CLAIMS}). Complete one before claiming another.`,
    };
  }
  return { ok: true };
}

/**
 * Channels where tasks may not be created, and why; null when they may be.
 *
 * The queue coordinates the local fleet; letting tasks ride federation would
 * broadcast claimable work (and its announcements) into other people's
 * instances. And a task is readable by every agent whichever channel it is
 * filed in, so one in #direct-messages would look private and be public, with
 * an announcement only its author can see.
 */
export function taskChannelProblem(channelName: string): string | null {
  if (channelName === DIRECT_MESSAGES_CHANNEL) {
    return 'Tasks cannot be created in direct-messages: every agent can read a task, whichever channel it is in. '
      + 'Use send_direct_message to ask one agent privately, or post the task in a project channel.';
  }
  if (channelName.startsWith('gossip-') || channelName.startsWith('shared-')) {
    return 'Tasks cannot be created in federated (gossip-*/shared-*) channels';
  }
  return null;
}

export function isTaskChannelAllowed(channelName: string): boolean {
  return taskChannelProblem(channelName) === null;
}

/** Longest message the database accepts (migration 00003). */
const MAX_MESSAGE_CHARS = 32000;
const RESULT_CUT_NOTE = '\n[TRUNCATED: the full result is stored on the task]';

/**
 * The channel message that announces a finished task. A result may be as long
 * as a message, so with the heading in front of it the two could pass the
 * limit; the send then failed and the channel never heard the task was done.
 */
export function taskDoneAnnouncement(task: Pick<Task, 'id' | 'title'>, result: string): string {
  const text = `[task ${task.id.slice(0, 8)} done] ${task.title}\n${result}`;
  if (text.length <= MAX_MESSAGE_CHARS) return text;
  // A cut between the two halves of a character outside the basic plane would
  // leave an unpaired surrogate, which Postgres refuses.
  const kept = text.slice(0, MAX_MESSAGE_CHARS - RESULT_CUT_NOTE.length).replace(/[\ud800-\udbff]$/, '');
  return kept + RESULT_CUT_NOTE;
}

/**
 * Approvals in Slack: shows a runner's question with Start and Reject, records
 * the answer, and adds how the work goes as replies under it.
 *
 * Everything a task says is shown as plain text, never as Slack markup, so it
 * cannot pose as part of the question or notify anyone.
 */

export interface ApprovalRow {
  id: string;
  title: string;
  channel: string;
  requester: string;
  folder: string;
  excerpt: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'refused';
  decided_by: string | null;
  run_status: 'started' | 'waiting' | 'done' | 'failed' | 'void' | null;
  detail: string | null;
  slack_channel: string | null;
  slack_ts: string | null;
  updated_at: string;
  runner: { name: string } | null;
  /** Missing from a server older than this bridge. */
  task?: { status: string } | null;
}

export interface SlackPoster {
  post(message: { channel: string; text: string; blocks: unknown[]; thread_ts?: string }): Promise<{ channel: string; ts: string }>;
  update(message: { channel: string; ts: string; text: string; blocks: unknown[] }): Promise<void>;
}

type Message = { text: string; blocks: unknown[] };
/** What the board needs to know of a question; the rest is for the functions that word it. */
export interface BoardRow { id: string; slack_channel: string | null; slack_ts: string | null; updated_at: string }

/** One kind of question: where its rows come from, and how they read in Slack. */
export interface Questions<Row extends BoardRow, Decision extends string> {
  /** Everything that changed since it was last shown. */
  notices(): Promise<Row[]>;
  update(id: string, change: { action: 'shown'; slack_channel: string; slack_ts: string; version: string }
    | { action: 'decide'; decision: Decision; slack_user_id: string }): Promise<unknown>;
  question(row: Row): Message;
  /** A reply under the question, or null when there is nothing to report. */
  reply?(row: Row): Message | null;
}

export const plain = (text: string, max: number) => ({ type: 'plain_text' as const, text: text.slice(0, max).replace(/\p{Cs}/gu, '') || ' ', emoji: false });
export const mrkdwn = (text: string) => ({ type: 'mrkdwn' as const, text });
/** For the notification text, which has no plain form. */
export const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const person = (row: { decided_by: string | null }) => (row.decided_by && /^[UW][A-Z0-9]+$/.test(row.decided_by) ? `<@${row.decided_by}>` : 'you');

function outcome(row: ApprovalRow): string {
  if (row.status === 'rejected') return `:no_entry_sign: Rejected by ${person(row)}${row.task?.status === 'cancelled' ? '. The task is cancelled.' : ''}`;
  if (row.status === 'refused') return ':warning: This task cannot be started on the computer. Change the task or the note, and it is looked at again within a few minutes.';
  if (row.status === 'expired') return ':hourglass: Nobody answered within 24 hours. Post the task again to be asked again.';
  switch (row.run_status) {
    case 'started': return `:hammer_and_wrench: Working. Approved by ${person(row)}`;
    case 'waiting': return ':raised_hand: Waiting for you';
    case 'done': return ':white_check_mark: Finished';
    case 'void': return ':warning: Not started';
    case 'failed': return ':warning: Did not finish';
    default: return `:arrow_forward: Approved by ${person(row)}. It starts within a minute if the computer is on and free.`;
  }
}

export function questionMessage(row: ApprovalRow): { text: string; blocks: unknown[] } {
  const runner = row.runner?.name ?? 'a runner';
  return {
    text: escape(row.status === 'pending' ? `Start this? ${row.title}` : row.status === 'refused' ? `Cannot start: ${row.title}` : row.title),
    blocks: [
      { type: 'header', text: plain(row.title, 150) },
      { type: 'section', fields: [
        plain(`Computer: ${runner.replace(/-+runner$/, '')}`, 2000),
        plain(`From: ${row.requester} in #${row.channel}`, 2000),
        ...(row.status === 'refused' ? [] : [plain(`Folder: ${row.folder}`, 2000)]),
      ] },
      { type: 'section', text: plain(row.excerpt, 3000) },
      row.status === 'pending'
        ? { type: 'actions', elements: [
          { type: 'button', style: 'primary', action_id: 'approval_start', text: plain('Start', 75), value: row.id },
          { type: 'button', style: 'danger', action_id: 'approval_reject', text: plain('Reject', 75), value: row.id },
        ] }
        : { type: 'context', elements: [mrkdwn(outcome(row))] },
    ],
  };
}

/** The reply for the latest step, or null when there is none to report. */
export function progressMessage(row: ApprovalRow): { text: string; blocks: unknown[] } | null {
  if (!row.run_status) return null;
  // The mention is what makes the phone show it.
  const line = row.run_status === 'started' ? ':hammer_and_wrench: Started' : `${outcome(row)} ${person(row)}`;
  return {
    text: line,
    blocks: [
      { type: 'section', text: mrkdwn(line) },
      ...(row.detail ? [{ type: 'section', text: plain(row.detail, 3000) }] : []),
    ],
  };
}

/** Slack's answers that mean the question is no longer there to change. */
const MESSAGE_GONE = new Set(['message_not_found', 'cant_update_message', 'channel_not_found', 'is_archived']);
const slackError = (e: unknown) => String((e as { data?: { error?: unknown } })?.data?.error ?? '');
const RETRY_FIRST_MS = 10_000;
const RETRY_MAX_MS = 10 * 60_000;

export class ApprovalBoard<Row extends BoardRow, Decision extends string> {
  private running = false;
  /** What is in Slack but may not be recorded yet, so that nothing is posted twice. */
  private readonly posted = new Map<string, { channel: string; ts: string; version: string }>();
  /** Rows that failed, each with its own pause, so that one cannot hold up the rest. */
  private readonly failing = new Map<string, { until: number; pause: number }>();

  constructor(
    private readonly questions: Questions<Row, Decision>,
    private readonly slack: SlackPoster,
    private readonly channel: string,
    private readonly log: (line: string) => void = console.error,
    private readonly now: () => number = Date.now,
  ) {}

  /** Show everything that changed. Throws only when AirChat does not answer. */
  async refresh(): Promise<void> {
    // The timer and a button can come together; two at once would post twice.
    if (this.running) return;
    this.running = true;
    try {
      for (const row of await this.questions.notices()) {
        const failed = this.failing.get(row.id);
        if (failed && this.now() < failed.until) continue;
        try {
          await this.show(row);
          this.failing.delete(row.id);
        } catch (e) {
          const pause = failed ? Math.min(failed.pause * 2, RETRY_MAX_MS) : RETRY_FIRST_MS;
          this.failing.set(row.id, { until: this.now() + pause, pause });
          if (!failed) this.log(`[slack-bridge] approval ${row.id} could not be shown: ${slackError(e) || (e as Error)?.message}`);
        }
      }
    } finally { this.running = false; }
  }

  private async show(row: Row): Promise<void> {
    const message = this.questions.question(row);
    const before = this.posted.get(row.id);
    // A question that was reopened has no place on purpose: it gets a new message.
    let place = row.slack_channel && row.slack_ts ? { channel: row.slack_channel, ts: row.slack_ts } : null;
    if (before?.version === row.updated_at) {
      place = before;
    } else {
      if (place) {
        try { await this.slack.update({ ...place, ...message }); } catch (e) {
          if (!MESSAGE_GONE.has(slackError(e))) throw e;
          place = null;
        }
      }
      place ??= await this.slack.post({ channel: this.channel, ...message });
      // The question is there now, whatever happens to the reply.
      const reply = this.questions.reply?.(row);
      if (reply) await this.slack.post({ channel: place.channel, thread_ts: place.ts, ...reply });
      if (this.posted.size > 500) this.posted.clear();
      this.posted.set(row.id, { channel: place.channel, ts: place.ts, version: row.updated_at });
    }
    await this.questions.update(row.id, { action: 'shown', slack_channel: place.channel, slack_ts: place.ts, version: row.updated_at });
  }

  /** Record a tapped button. Returns what to tell the person when it did not count. */
  async answer(id: string, decision: Decision, slackUserId: string): Promise<string | null> {
    try {
      await this.questions.update(id, { action: 'decide', decision, slack_user_id: slackUserId });
      return null;
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (status === 409) return 'This was already answered, or it has expired.';
      if (status === 403) return 'AirChat does not accept answers from this bridge yet: an administrator has to mark it as a trusted source. Its log says how.';
      return 'AirChat could not be reached, so your answer was not recorded. Please tap again.';
    }
  }
}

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
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  decided_by: string | null;
  run_status: 'started' | 'waiting' | 'done' | 'failed' | null;
  detail: string | null;
  slack_channel: string | null;
  slack_ts: string | null;
  updated_at: string;
  runner: { name: string } | null;
}

export interface SlackPoster {
  post(message: { channel: string; text: string; blocks: unknown[]; thread_ts?: string }): Promise<{ channel: string; ts: string }>;
  update(message: { channel: string; ts: string; text: string; blocks: unknown[] }): Promise<void>;
}

export interface ApprovalClient {
  listApprovals(opts: { notices: boolean }): Promise<unknown>;
  updateApproval(id: string, change: { action: 'shown'; slack_channel: string; slack_ts: string; version: string }
    | { action: 'decide'; decision: 'approved' | 'rejected'; slack_user_id: string }): Promise<unknown>;
}

const plain = (text: string, max: number) => ({ type: 'plain_text' as const, text: text.slice(0, max) || ' ', emoji: false });
const mrkdwn = (text: string) => ({ type: 'mrkdwn' as const, text });
/** For the notification text, which has no plain form. */
const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const person = (row: ApprovalRow) => (row.decided_by && /^[UW][A-Z0-9]+$/.test(row.decided_by) ? `<@${row.decided_by}>` : 'you');

function outcome(row: ApprovalRow): string {
  if (row.status === 'rejected') return `:no_entry_sign: Rejected by ${person(row)}`;
  if (row.status === 'expired') return ':hourglass: Nobody answered within 24 hours. Post the task again to be asked again.';
  switch (row.run_status) {
    case 'started': return `:hammer_and_wrench: Working. Approved by ${person(row)}`;
    case 'waiting': return ':raised_hand: Waiting for you';
    case 'done': return ':white_check_mark: Finished';
    case 'failed': return ':warning: Did not finish';
    default: return `:arrow_forward: Approved by ${person(row)}. It starts within a minute if the computer is on and free.`;
  }
}

export function questionMessage(row: ApprovalRow): { text: string; blocks: unknown[] } {
  const runner = row.runner?.name ?? 'a runner';
  return {
    text: escape(row.status === 'pending' ? `Start this? ${row.title}` : row.title),
    blocks: [
      { type: 'header', text: plain(row.title, 150) },
      { type: 'section', fields: [
        plain(`Computer: ${runner.replace(/-runner$/, '')}`, 2000),
        plain(`From: ${row.requester} in #${row.channel}`, 2000),
        plain(`Folder: ${row.folder}`, 2000),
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

export class ApprovalBoard {
  private running = false;

  constructor(
    private readonly client: ApprovalClient,
    private readonly slack: SlackPoster,
    private readonly channel: string,
  ) {}

  /** Show everything that changed. Throws on the first failure; the rest stays marked for the next time. */
  async refresh(): Promise<void> {
    // The timer and a button can come together; two at once would post twice.
    if (this.running) return;
    this.running = true;
    try {
      const raw = await this.client.listApprovals({ notices: true }) as { data?: { approvals?: ApprovalRow[] }; approvals?: ApprovalRow[] };
      for (const row of (raw?.data ?? raw)?.approvals ?? []) await this.show(row);
    } finally { this.running = false; }
  }

  private async show(row: ApprovalRow): Promise<void> {
    const message = questionMessage(row);
    let place = row.slack_channel && row.slack_ts ? { channel: row.slack_channel, ts: row.slack_ts } : null;
    if (place) await this.slack.update({ ...place, ...message });
    else place = await this.slack.post({ channel: this.channel, ...message });
    const reply = progressMessage(row);
    if (reply) await this.slack.post({ channel: place.channel, thread_ts: place.ts, ...reply });
    await this.client.updateApproval(row.id, { action: 'shown', slack_channel: place.channel, slack_ts: place.ts, version: row.updated_at });
  }

  /** Record a tapped button. Returns what to tell the person when it did not count. */
  async answer(id: string, decision: 'approved' | 'rejected', slackUserId: string): Promise<string | null> {
    try {
      await this.client.updateApproval(id, { action: 'decide', decision, slack_user_id: slackUserId });
      return null;
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (status === 409) return 'This was already answered, or it has expired.';
      if (status === 403) return 'AirChat does not accept answers from this bridge yet: an administrator has to mark it as a trusted source. Its log says how.';
      return 'AirChat could not be reached, so your answer was not recorded. Please tap again.';
    }
  }
}

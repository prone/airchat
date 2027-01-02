/**
 * Wake requests in Slack: may this message wake a session, and may the session
 * do what it asks? Posted and kept up to date by the same board as the
 * runner's approvals. What a message says is shown as plain text only.
 */
import { escape, mrkdwn, person, plain } from './approvals.js';

export type WakeDecision = 'once' | 'always' | 'rejected' | 'revoked';

export interface WakeRow {
  id: string;
  kind: 'sender' | 'work';
  source: string | null;
  content: string;
  /** The message is longer than what is shown, and than what the session gets. */
  cut: boolean;
  tools: string | null;
  status: 'pending' | 'once' | 'always' | 'rejected' | 'revoked' | 'used' | 'expired';
  decided_by: string | null;
  slack_channel: string | null;
  slack_ts: string | null;
  updated_at: string;
  agent: { name: string } | null;
  sender: { name: string } | null;
  machine: { machine_name: string } | null;
}

export const WAKE_ACTIONS: readonly (readonly [string, WakeDecision])[] = [
  ['wake_once', 'once'], ['wake_always', 'always'], ['wake_reject', 'rejected'], ['wake_revoke', 'revoked'],
];

function outcome(row: WakeRow): string {
  const who = person(row);
  switch (row.status) {
    case 'once': return `:arrow_forward: Allowed by ${who}. The session gets it within a minute if it is open and idle.`;
    case 'used': return row.kind === 'work'
      ? `:hammer_and_wrench: Allowed by ${who}. The session is working on it and answers the sender.`
      : `:white_check_mark: Allowed by ${who}. The session has the message.`;
    case 'always': return `:white_check_mark: Always allowed by ${who}`;
    case 'revoked': return `:no_entry_sign: No longer allowed. Taken back by ${who}`;
    case 'rejected': return row.kind === 'sender'
      ? `:no_entry_sign: Not allowed by ${who}. You are not asked about this sender again for a day.`
      : `:no_entry_sign: Not allowed by ${who}`;
    default: return row.decided_by
      ? ':hourglass: Allowed, but the session was not open and idle within an hour. Nothing was done; the message has to be sent again.'
      : ':hourglass: Nobody answered within 24 hours.';
  }
}

const button = (action: string, label: string, id: string, style?: 'primary' | 'danger') =>
  ({ type: 'button', action_id: action, text: plain(label, 75), value: id, ...(style ? { style } : {}) });

/** The text in two sections (one holds 3,000 characters), not cut through an emoji. */
function sections(text: string): unknown[] {
  const at = /[\ud800-\udbff]/.test(text[2499] ?? '') ? 2499 : 2500;
  // `expand`: shown in full, not folded behind "see more" above the buttons.
  return [text.slice(0, at), text.slice(at)].filter((part, i) => i === 0 || part)
    .map((part) => ({ type: 'section', expand: true, text: plain(part, 3000) }));
}

export function wakeMessage(row: WakeRow): { text: string; blocks: unknown[] } {
  const work = row.kind === 'work';
  const machine = row.machine?.machine_name ?? 'this computer';
  const sender = row.sender?.name ?? 'unknown';
  // The computer is in the title: two sessions that write to each other can
  // each have a question open at the same time.
  const title = work ? `Let a session on ${machine} do this work?` : `Let this message wake a session on ${machine}?`;
  const open = row.status === 'pending';
  return {
    text: escape(open ? title : `${title} (answered)`),
    blocks: [
      { type: 'header', text: plain(title, 150) },
      { type: 'section', fields: [
        plain(`${work ? 'Session that would do it' : 'Session that would wake'}: ${row.agent?.name ?? 'unknown'}`, 2000),
        plain(`Message from: ${sender}${row.source ? ` (a person, via ${row.source})` : ''}`, 2000),
        ...(work ? [plain(`It needs: ${row.tools ?? 'its normal tools'}`, 2000)] : []),
      ] },
      ...sections(row.content),
      ...(row.cut ? [{ type: 'context', elements: [mrkdwn(':scissors: The message is longer. The session gets only the part shown here.')] }] : []),
      ...(open ? [
        { type: 'context', elements: [plain(work
          ? 'If you allow it, the session works on this message with all its normal tools, for one turn.'
          : `If you allow it, the session can read its project's files and answer the sender, nothing more. "Always" covers every session on ${machine}.`, 2000)] },
        { type: 'actions', elements: [
          button('wake_once', work ? 'Allow' : 'Allow once', row.id, 'primary'),
          ...(work ? [] : [button('wake_always', 'Always allow', row.id)]),
          button('wake_reject', "Don't allow", row.id, 'danger'),
        ] },
      ] : [{ type: 'context', elements: [mrkdwn(outcome(row))] }]),
      ...(row.status === 'always' ? [{ type: 'actions', elements: [button('wake_revoke', 'Stop allowing', row.id)] }] : []),
    ],
  };
}

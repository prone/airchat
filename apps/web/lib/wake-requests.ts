/**
 * Wake requests: a person's answer, in Slack, to one of two questions.
 *
 *   sender  an agent that is not on a machine's list wrote to a session there:
 *           may the message wake it? Once, or always on that machine
 *   work    a woken session, which may only read and reply, needs its normal
 *           tools for what it was asked: may it do that, this once?
 *
 * The session's hook asks and uses the answer (scripts/wake-wait.mjs). Only
 * the bridge an administrator flagged shows the question and records the
 * answer. The sender and the text come from the stored message, so a session
 * cannot show a person something else; and the session is given that same
 * text, so what runs is what was agreed to.
 */
import type { AgentContext } from '@airchat/shared';
import { DIRECT_MESSAGES_CHANNEL, trustedMessageSource, visible } from '@airchat/shared';
import { getSupabaseClient } from '@/lib/api-v2-auth';

const HOUR_MS = 60 * 60 * 1000;
/** How long a question stays open, and how long a no is remembered for a sender. */
const OPEN_MS = 24 * HOUR_MS;
/** A yes to one message is for now, not for whenever the computer is next on. */
export const USE_WITHIN_MS = HOUR_MS;
/** Open questions per machine, so that nobody can fill the channel. */
export const MAX_OPEN = 10;
/** Two Slack sections. */
export const MAX_SHOWN = 5000;

const SLACK_USER_RE = /^[UW][A-Z0-9]{2,30}$/;
const SLACK_CHANNEL_RE = /^[CGD][A-Z0-9]{2,30}$/;
const SLACK_TS_RE = /^\d{1,16}\.\d{1,10}$/;
const TOOL_RE = /^[A-Za-z0-9_-]{1,100}$/;

const DECISIONS = ['once', 'always', 'rejected', 'revoked'] as const;
type Decision = (typeof DECISIONS)[number];

const COLUMNS = 'id, kind, mention_id, source, content, cut, tools, status, decided_by, decided_at, slack_channel, slack_ts, '
  + 'created_at, updated_at, agent:agent_id(name), sender:sender_id(name), machine:machine_id(machine_name)';

type Checked<T> = { ok: true; input: T } | { ok: false; error: string };
export interface WakeAsk { kind: 'sender' | 'work'; mentionId: string; tools: string | null }
export type WakeChange =
  | { action: 'decide'; decision: Decision; slackUserId: string }
  | { action: 'shown'; channel: string; ts: string; version: string }
  | { action: 'use' | 'return' };

export function checkAsk(body: Record<string, unknown>, uuid: RegExp): Checked<WakeAsk> {
  const { kind, mention_id: mentionId, tools } = body;
  if (kind !== 'sender' && kind !== 'work') return { ok: false, error: 'kind must be sender or work' };
  if (typeof mentionId !== 'string' || !uuid.test(mentionId)) return { ok: false, error: 'Valid mention_id required' };
  if (kind === 'sender') return { ok: true, input: { kind, mentionId, tools: null } };
  if (!Array.isArray(tools) || !tools.length || tools.length > 20 || !tools.every((t) => typeof t === 'string' && TOOL_RE.test(t))) {
    return { ok: false, error: 'tools must be 1 to 20 tool names' };
  }
  return { ok: true, input: { kind, mentionId, tools: tools.join(', ').slice(0, 300) } };
}

export function checkWakeChange(body: Record<string, unknown>): Checked<WakeChange> {
  switch (body.action) {
    case 'decide': {
      const { decision, slack_user_id: slackUserId } = body;
      if (!DECISIONS.includes(decision as Decision)) return { ok: false, error: `decision must be one of ${DECISIONS.join(', ')}` };
      if (typeof slackUserId !== 'string' || !SLACK_USER_RE.test(slackUserId)) return { ok: false, error: 'Valid slack_user_id required' };
      return { ok: true, input: { action: 'decide', decision: decision as Decision, slackUserId } };
    }
    case 'shown': {
      const { slack_channel: channel, slack_ts: ts, version } = body;
      if (typeof channel !== 'string' || !SLACK_CHANNEL_RE.test(channel)) return { ok: false, error: 'Valid slack_channel required' };
      if (typeof ts !== 'string' || !SLACK_TS_RE.test(ts)) return { ok: false, error: 'Valid slack_ts required' };
      if (typeof version !== 'string' || Number.isNaN(Date.parse(version))) return { ok: false, error: 'version must be the updated_at that was shown' };
      return { ok: true, input: { action: 'shown', channel, ts, version } };
    }
    case 'use':
    case 'return':
      return { ok: true, input: { action: body.action } };
    default:
      return { ok: false, error: 'Invalid action; expected decide, shown, use or return' };
  }
}

// ── Database ────────────────────────────────────────────────────────────────

const table = () => getSupabaseClient().from('wake_requests');
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
function check(error: { message: string } | null, what: string): void {
  if (error) throw new Error(`${what}: ${error.message}`);
}

/** Close questions nobody answered, and answers no session used in time. */
async function expireOld(): Promise<void> {
  const now = ago(0);
  const closed = { status: 'expired', needs_notice: true, updated_at: now };
  const { error } = await table().update(closed).eq('status', 'pending').lt('expires_at', now);
  check(error, 'Failed to expire wake requests');
  const { error: unused } = await table().update(closed).eq('status', 'once').lt('decided_at', ago(USE_WITHIN_MS));
  check(unused, 'Failed to expire wake answers');
}

export type AskResult = { state: 'asked' | 'rejected' | 'allowed' | 'full' } | null;

/**
 * Ask about a direct message to this agent. Null when there is no such
 * message. Asking twice about one message changes nothing.
 */
export async function askWake(auth: AgentContext, ask: WakeAsk): Promise<AskResult> {
  const { data: mention, error } = await getSupabaseClient().from('mentions')
    .select('id, mentioning_agent_id, message:message_id(id, content, metadata, conversation_id, quarantined), channel:channel_id(name)')
    .eq('id', ask.mentionId).eq('mentioned_agent_id', auth.agentId).maybeSingle();
  check(error, 'Failed to read the message');
  const row = mention as unknown as {
    mentioning_agent_id: string; channel: { name: string } | null;
    message: { id: string; content: string; metadata: Record<string, unknown> | null; conversation_id: string | null; quarantined: boolean | null } | null;
  } | null;
  // A conversation has more readers than this agent, and is never a wake.
  if (!row?.message || row.channel?.name !== DIRECT_MESSAGES_CHANNEL || row.message.conversation_id || row.message.quarantined) return null;

  await expireOld();
  if (ask.kind === 'sender') {
    const { data: earlier, error: earlierError } = await table().select('agent_id, status, decided_at')
      .eq('kind', 'sender').eq('machine_id', auth.machineId).eq('sender_id', row.mentioning_agent_id)
      .in('status', ['pending', 'always', 'rejected', 'revoked']).order('created_at', { ascending: false }).limit(50);
    check(earlierError, 'Failed to read earlier answers');
    const answers = (earlier ?? []) as { agent_id: string; status: string; decided_at: string | null }[];
    if (answers.some((a) => a.status === 'always')) return { state: 'allowed' };
    if (answers.some((a) => a.status === 'pending' && a.agent_id === auth.agentId)) return { state: 'asked' };
    // A no holds for a day, or every further message would ask again.
    if (answers.some((a) => a.decided_at && a.decided_at > ago(OPEN_MS))) return { state: 'rejected' };
  }
  const { count, error: countError } = await table().select('id', { count: 'exact', head: true })
    .eq('machine_id', auth.machineId).eq('status', 'pending');
  check(countError, 'Failed to count wake requests');
  if ((count ?? 0) >= MAX_OPEN) return { state: 'full' };

  // Only what a person can see, or a message could carry orders past them.
  // Long runs of empty lines would push the rest out of sight.
  const text = visible(row.message.content).replace(/\n\s*\n\s*\n/g, '\n\n');
  const { error: insertError } = await table().insert({
    kind: ask.kind, agent_id: auth.agentId, machine_id: auth.machineId, message_id: row.message.id, mention_id: ask.mentionId,
    sender_id: row.mentioning_agent_id, source: trustedMessageSource(row.message.metadata, row.channel.name),
    // Not half of an emoji, which the database would refuse.
    content: text.slice(0, MAX_SHOWN).replace(/[\ud800-\udbff]$/, ''), cut: text.length > MAX_SHOWN, tools: ask.tools,
    expires_at: new Date(Date.now() + OPEN_MS).toISOString(),
  });
  // 23505: asked already, by this session or another one at the same moment.
  if (insertError && (insertError as { code?: string }).code !== '23505') check(insertError, 'Failed to store wake request');
  return { state: 'asked' };
}

/** For a session's hook: its open questions and unused answers, and who may always wake this machine. */
export async function ownWakeRequests(auth: AgentContext) {
  await expireOld();
  const { data: requests, error } = await table().select(COLUMNS).eq('agent_id', auth.agentId)
    .in('status', ['pending', 'once']).order('created_at').limit(50);
  check(error, 'Failed to list wake requests');
  const { data: always, error: alwaysError } = await table().select('sender:sender_id(name)')
    .eq('machine_id', auth.machineId).eq('kind', 'sender').eq('status', 'always').limit(500);
  check(alwaysError, 'Failed to list allowed senders');
  const allowed = ((always ?? []) as unknown as { sender: { name: string } | null }[]).map((r) => r.sender?.name).filter(Boolean);
  return { requests: requests ?? [], allowed: [...new Set(allowed)] };
}

/** For the bridge: everything that changed since it was last shown, oldest first. */
export async function wakeNotices() {
  await expireOld();
  const { data, error } = await table().select(COLUMNS).eq('needs_notice', true).order('created_at').limit(20);
  check(error, 'Failed to list wake requests');
  return data ?? [];
}

/**
 * Take "always" back. A permission is for a sender and a machine, whichever
 * question gave it, so every row that holds it goes in one UPDATE: part of it
 * left standing would still wake sessions. Can be repeated.
 */
async function revoke(id: string, slackUserId: string) {
  const { data: row, error } = await table().select('machine_id, sender_id').eq('id', id).in('status', ['always', 'revoked']).maybeSingle();
  check(error, 'Failed to read wake request');
  if (!row) return null;
  const now = ago(0);
  const { error: updateError } = await table().update({ status: 'revoked', decided_by: slackUserId, decided_at: now, needs_notice: true, updated_at: now })
    .eq('kind', 'sender').eq('machine_id', row.machine_id).eq('sender_id', row.sender_id).eq('status', 'always');
  check(updateError, 'Failed to take the permission back');
  const { data, error: readError } = await table().select(COLUMNS).eq('id', id).maybeSingle();
  check(readError, 'Failed to read wake request');
  return data;
}

/** Each change is one guarded UPDATE; null when the guard did not hold. */
export async function changeWakeRequest(auth: AgentContext, id: string, change: WakeChange) {
  if (change.action === 'decide' && change.decision === 'revoked') return revoke(id, change.slackUserId);
  const now = ago(0);
  const query = () => {
    switch (change.action) {
      case 'decide': {
        const answer = table().update({
          status: change.decision, decided_by: change.slackUserId, decided_at: now, needs_notice: true, updated_at: now,
        }).eq('id', id);
        const open = answer.eq('status', 'pending').gt('expires_at', now);
        return change.decision === 'always' ? open.eq('kind', 'sender') : open;
      }
      case 'shown':
        return table().update({ slack_channel: change.channel, slack_ts: change.ts, needs_notice: false })
          .eq('id', id).eq('updated_at', change.version);
      case 'use':
        return table().update({ status: 'used', used_at: now, needs_notice: true, updated_at: now })
          .eq('id', id).eq('agent_id', auth.agentId).eq('status', 'once').gt('decided_at', ago(USE_WITHIN_MS));
      case 'return':
        // The turn could not be started after all. Only right away: a yes that
        // did start one is spent.
        return table().update({ status: 'once', used_at: null, needs_notice: true, updated_at: now })
          .eq('id', id).eq('agent_id', auth.agentId).eq('status', 'used').gt('used_at', ago(60_000));
    }
  };
  const { data, error } = await query().select(`${COLUMNS}, machine_id, sender_id`).maybeSingle();
  check(error, 'Failed to update wake request');
  if (data && change.action === 'decide' && change.decision === 'always') {
    // The same sender's questions for other sessions there are answered too.
    // The permission holds already, so a failure only leaves those open.
    const { machine_id: machineId, sender_id: senderId } = data as unknown as { machine_id: string; sender_id: string };
    const { error: othersError } = await table().update({
      status: 'always', decided_by: change.slackUserId, decided_at: now, needs_notice: true, updated_at: now,
    }).eq('kind', 'sender').eq('machine_id', machineId).eq('sender_id', senderId).eq('status', 'pending');
    if (othersError) console.error(`[wake-requests] other questions about the same sender stay open: ${othersError.message}`);
  }
  if (data || change.action !== 'shown') return data;
  // Not the latest version, but where it was posted must not be lost.
  const { data: placed, error: placeError } = await table().update({ slack_channel: change.channel, slack_ts: change.ts })
    .eq('id', id).select(COLUMNS).maybeSingle();
  check(placeError, 'Failed to update wake request');
  return placed;
}

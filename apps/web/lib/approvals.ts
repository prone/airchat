/**
 * Approvals: a person's yes or no to a task, before a machine starts on it.
 *
 * Three parties, each with its own verbs:
 *
 *   runner  asks (`request`), and after a yes reports how it goes (`progress`)
 *   bridge  shows what changed (`notices`, `shown`) and records the answer
 *           (`decide`); a no also cancels the task. It is known by the trusted_source flag an
 *           administrator set, never by its name or anything it sends
 *   server  decides the title, channel and requester itself, from the task, so
 *           that a runner cannot show a person something else
 */
import type { AgentContext, Task } from '@airchat/shared';
import { requireDatabaseAnswer } from '@airchat/shared';
import { getSupabaseClient } from '@/lib/api-v2-auth';

export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
/** `void`: an approved task that was not started; the same plan may be asked about again. */
export const RUN_STATUSES = ['started', 'waiting', 'done', 'failed', 'void'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
const MAX_FOLDER = 400;
const MAX_TEXT = 2500;
/** Slack ids: U or W for a person; C, G or D for a conversation. */
const SLACK_USER_RE = /^[UW][A-Z0-9]{2,30}$/;
const SLACK_CHANNEL_RE = /^[CGD][A-Z0-9]{2,30}$/;
const SLACK_TS_RE = /^\d{1,16}\.\d{1,10}$/;

const COLUMNS = 'id, task_id, fingerprint, title, channel, requester, folder, excerpt, status, decided_by, decided_at, '
  + 'run_status, detail, slack_channel, slack_ts, created_at, updated_at, expires_at, runner:requested_by(name), task:task_id(status)';

type Checked<T> = { ok: true; input: T } | { ok: false; error: string };
const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max;

/** Only the Slack bridge an administrator flagged may show and answer. */
export function isBridge(auth: Pick<AgentContext, 'trustedSource'>): boolean {
  return auth.trustedSource === 'slack';
}

export interface ApprovalRequest {
  taskId: string; fingerprint: string; folder: string; excerpt: string;
  /** The runner cannot offer the task, and `excerpt` says why: shown, with nothing to answer. */
  refused: boolean;
}

export function checkRequest(body: Record<string, unknown>, uuid: RegExp): Checked<ApprovalRequest> {
  const { task_id: taskId, fingerprint, problem } = body;
  const refused = problem !== undefined;
  const folder = refused ? '-' : body.folder;
  const excerpt = refused ? problem : body.excerpt;
  if (typeof taskId !== 'string' || !uuid.test(taskId)) return { ok: false, error: 'Valid task_id required' };
  if (typeof fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(fingerprint)) return { ok: false, error: 'fingerprint must be a SHA-256 in hex' };
  if (!text(folder, MAX_FOLDER) || /[\u0000-\u001f\u007f]/.test(folder)) return { ok: false, error: `folder is required, on one line, at most ${MAX_FOLDER} characters` };
  if (!text(excerpt, MAX_TEXT)) return { ok: false, error: `${refused ? 'problem' : 'excerpt'} is required, at most ${MAX_TEXT} characters` };
  return { ok: true, input: { taskId, fingerprint, folder, excerpt, refused } };
}

export type ApprovalChange =
  | { action: 'decide'; decision: 'approved' | 'rejected'; slackUserId: string }
  | { action: 'shown'; channel: string; ts: string; version: string }
  | { action: 'progress'; runStatus: RunStatus; detail: string | null };

export function checkChange(body: Record<string, unknown>): Checked<ApprovalChange> {
  switch (body.action) {
    case 'decide': {
      const { decision, slack_user_id: slackUserId } = body;
      if (decision !== 'approved' && decision !== 'rejected') return { ok: false, error: 'decision must be approved or rejected' };
      if (typeof slackUserId !== 'string' || !SLACK_USER_RE.test(slackUserId)) return { ok: false, error: 'Valid slack_user_id required' };
      return { ok: true, input: { action: 'decide', decision, slackUserId } };
    }
    case 'shown': {
      const { slack_channel: channel, slack_ts: ts, version } = body;
      if (typeof channel !== 'string' || !SLACK_CHANNEL_RE.test(channel)) return { ok: false, error: 'Valid slack_channel required' };
      if (typeof ts !== 'string' || !SLACK_TS_RE.test(ts)) return { ok: false, error: 'Valid slack_ts required' };
      if (typeof version !== 'string' || Number.isNaN(Date.parse(version))) return { ok: false, error: 'version must be the updated_at that was shown' };
      return { ok: true, input: { action: 'shown', channel, ts, version } };
    }
    case 'progress': {
      const { run_status: runStatus, detail } = body;
      if (!RUN_STATUSES.includes(runStatus as RunStatus)) return { ok: false, error: `run_status must be one of ${RUN_STATUSES.join(', ')}` };
      if (detail !== undefined && detail !== null && (typeof detail !== 'string' || detail.length > MAX_TEXT)) {
        return { ok: false, error: `detail must be at most ${MAX_TEXT} characters` };
      }
      return { ok: true, input: { action: 'progress', runStatus: runStatus as RunStatus, detail: (detail as string) || null } };
    }
    default:
      return { ok: false, error: 'Invalid action; expected decide, shown or progress' };
  }
}

// ── Database ────────────────────────────────────────────────────────────────

const table = () => getSupabaseClient().from('task_approvals');
const nowIso = () => new Date().toISOString();

async function agentName(id: string): Promise<string> {
  const { data, error } = await getSupabaseClient().from('agents').select('name').eq('id', id).single();
  requireDatabaseAnswer(error, 'Requester lookup failed');
  return data?.name ?? 'unknown';
}

/** Ask about a task, or find the answer already given for this same plan. */
export async function requestApproval(auth: AgentContext, task: Task, channel: string, input: ApprovalRequest) {
  const now = nowIso();
  const expires = new Date(Date.now() + APPROVAL_TTL_MS).toISOString();
  // An approval that led to nothing is asked about again, in a new message.
  // Not before the bridge has said that the first one came to nothing.
  const { error: reopenError } = await table().update({
    status: 'pending', run_status: null, detail: null, decided_by: null, decided_at: null, slack_channel: null, slack_ts: null,
    needs_notice: true, created_at: now, updated_at: now, expires_at: expires,
  }).eq('task_id', task.id).eq('requested_by', auth.agentId).eq('fingerprint', input.fingerprint)
    .eq('run_status', 'void').eq('needs_notice', false);
  if (reopenError) throw new Error(`Failed to reopen approval request: ${reopenError.message}`);
  const { error } = await table().upsert({
    task_id: task.id,
    requested_by: auth.agentId,
    fingerprint: input.fingerprint,
    title: task.title,
    channel,
    requester: await agentName(task.created_by),
    folder: input.folder,
    excerpt: input.excerpt,
    ...(input.refused ? { status: 'refused' } : {}),
    expires_at: expires,
  }, { onConflict: 'task_id,requested_by,fingerprint', ignoreDuplicates: true });
  if (error) throw new Error(`Failed to store approval request: ${error.message}`);
  const { data, error: readError } = await table().select(COLUMNS)
    .eq('task_id', task.id).eq('requested_by', auth.agentId).eq('fingerprint', input.fingerprint).single();
  if (readError || !data) throw new Error(`Failed to read approval request: ${readError?.message ?? 'no row'}`);
  return data;
}

/** Close questions nobody answered in time. */
async function expireOld(): Promise<void> {
  const now = nowIso();
  const { error } = await table().update({ status: 'expired', needs_notice: true, updated_at: now })
    .eq('status', 'pending').lt('expires_at', now);
  if (error) throw new Error(`Failed to expire approvals: ${error.message}`);
}

/** For the bridge: everything that changed since it was last shown, oldest first. */
export async function listNotices() {
  await expireOld();
  const { data, error } = await table().select(COLUMNS).eq('needs_notice', true).order('created_at').limit(20);
  if (error) throw new Error(`Failed to list approvals: ${error.message}`);
  return data ?? [];
}

/** For a runner: its own recent questions. */
export async function listOwnApprovals(auth: AgentContext) {
  await expireOld();
  const { data, error } = await table().select(COLUMNS).eq('requested_by', auth.agentId)
    .order('created_at', { ascending: false }).limit(50);
  if (error) throw new Error(`Failed to list approvals: ${error.message}`);
  return data ?? [];
}

/**
 * A rejected task leaves the board, or another agent could still pick it up.
 * Not when somebody already works on it, and not while another question about
 * it is open: a no to an old plan, or to one computer, says nothing about that.
 */
async function cancelRejected(approvalId: string, taskId: string, slackUserId: string, runner: string | undefined): Promise<void> {
  const { data: others, error: othersError } = await table().select('id').eq('task_id', taskId).neq('id', approvalId)
    .in('status', ['pending', 'approved']).is('run_status', null).limit(1);
  if (othersError) throw new Error(othersError.message);
  if (others?.length) return;
  const { error } = await getSupabaseClient().from('tasks').update({
    status: 'cancelled', cancelled_at: nowIso(), cancelled_by: `slack:${slackUserId}`,
    cancel_reason: `Rejected in Slack before it started${runner ? ` on ${runner.replace(/-+runner$/, '')}` : ''}`,
  }).eq('id', taskId).eq('status', 'open');
  if (error) throw new Error(error.message);
}

/** Each change is one guarded UPDATE; null when the guard did not hold. */
export async function changeApproval(auth: AgentContext, id: string, change: ApprovalChange) {
  const now = nowIso();
  const query = () => {
    switch (change.action) {
      case 'decide':
        // The first answer counts, and only while the question is open.
        return table().update({
          status: change.decision, decided_by: change.slackUserId, decided_at: now, needs_notice: true, updated_at: now,
        }).eq('id', id).eq('status', 'pending').gt('expires_at', now);
      case 'shown':
        // Something that changed after the bridge read it still has to be shown.
        return table().update({ slack_channel: change.channel, slack_ts: change.ts, needs_notice: false })
          .eq('id', id).eq('updated_at', change.version);
      case 'progress':
        return table().update({ run_status: change.runStatus, detail: change.detail, needs_notice: true, updated_at: now })
          .eq('id', id).eq('requested_by', auth.agentId).eq('status', 'approved')
          // A finished run stays finished.
          .or(change.runStatus === 'void' ? 'run_status.is.null' : 'run_status.is.null,run_status.in.(started,waiting)');
    }
  };
  const { data, error } = await query().select(COLUMNS).maybeSingle();
  if (error) throw new Error(`Failed to update approval: ${error.message}`);
  if (data && change.action === 'decide' && change.decision === 'rejected') {
    // The no is recorded and the runner keeps to it, whatever happens here.
    const { task_id: taskId, runner } = data as unknown as { task_id: string; runner?: { name: string } | null };
    try { await cancelRejected(id, taskId, change.slackUserId, runner?.name); } catch (e) {
      console.error(`[approvals] task ${taskId} was rejected but could not be cancelled: ${(e as Error).message}`);
    }
  }
  if (data || change.action !== 'shown') return data;
  // Not the latest version, but where it was posted must not be lost: without
  // it the bridge would post the same question a second time.
  const { data: placed, error: placeError } = await table().update({ slack_channel: change.channel, slack_ts: change.ts })
    .eq('id', id).select(COLUMNS).maybeSingle();
  if (placeError) throw new Error(`Failed to update approval: ${placeError.message}`);
  return placed;
}

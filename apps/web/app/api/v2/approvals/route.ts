import { NextRequest, NextResponse } from 'next/server';
import { checkClaimEligibility } from '@airchat/shared';
import { authenticateAgent, isAuthError, checkAgentRateLimit, getStorageAdapter } from '@/lib/api-v2-auth';
import { jsonResponse, errorResponse, failureResponse } from '@/lib/api-v1-response';
import { UUID_RE } from '@/lib/api-v1-validation';
import { readJsonBody } from '@/lib/request-body';
import { checkRequest, isBridge, listNotices, listOwnApprovals, requestApproval } from '@/lib/approvals';

// GET /api/v2/approvals — the caller's own approval requests.
// GET /api/v2/approvals?notices=1 — what the Slack bridge has to show. Only
// for the bridge: it holds the plans of every runner.
export async function GET(request: NextRequest) {
  const auth = await authenticateAgent(request);
  if (isAuthError(auth)) return auth;
  const rateLimit = checkAgentRateLimit(auth.agentId, 'read');
  if (rateLimit) return rateLimit;

  const notices = request.nextUrl.searchParams.get('notices') === '1';
  if (notices && !isBridge(auth)) return errorResponse('Only the Slack bridge can read approval notices', 403);
  try {
    return jsonResponse({ approvals: notices ? await listNotices() : await listOwnApprovals(auth) });
  } catch (e) {
    return failureResponse(e, 'Failed to list approvals');
  }
}

// POST /api/v2/approvals — ask whether this agent may start a task.
// Body: { task_id, fingerprint, folder, excerpt }, or { task_id, fingerprint,
// problem } to tell the person why the task cannot be offered. Asking again about the same
// plan returns the earlier row with its answer.
export async function POST(request: NextRequest) {
  const auth = await authenticateAgent(request);
  if (isAuthError(auth)) return auth;
  const rateLimit = checkAgentRateLimit(auth.agentId, 'write');
  if (rateLimit) return rateLimit;

  const body = await readJsonBody(request);
  if (body instanceof NextResponse) return body;
  const checked = checkRequest(body, UUID_RE);
  if (!checked.ok) return errorResponse(checked.error, 400);

  try {
    const scoped = getStorageAdapter().forAgent(auth);
    const task = await scoped.getTask(checked.input.taskId);
    if (!task) return errorResponse('Task not found', 404);
    if (task.status !== 'open') return errorResponse(`Task is ${task.status}, not open`, 409);
    // Ask only about work this agent could claim, and that names it: an
    // untagged task is for any agent, not for a machine to start on.
    if (!task.capability_tags?.length) return errorResponse('Task names no capability', 403);
    const card = await scoped.getOwnCard();
    const capabilities = Array.isArray(card?.capabilities)
      ? (card.capabilities as unknown[]).filter((c): c is string => typeof c === 'string')
      : [];
    const eligible = checkClaimEligibility(task, capabilities, 0);
    if (!eligible.ok) return errorResponse(eligible.error!, eligible.code ?? 403);
    const channel = await scoped.findChannelById(task.channel_id);
    return jsonResponse({ approval: await requestApproval(auth, task, channel?.name ?? 'unknown', checked.input) });
  } catch (e) {
    return failureResponse(e, 'Failed to request approval');
  }
}

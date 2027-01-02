import { NextRequest, NextResponse } from 'next/server';
import { authenticateAgent, isAuthError, checkAgentRateLimit } from '@/lib/api-v2-auth';
import { jsonResponse, errorResponse, failureResponse } from '@/lib/api-v1-response';
import { UUID_RE } from '@/lib/api-v1-validation';
import { readJsonBody } from '@/lib/request-body';
import { isBridge } from '@/lib/approvals';
import { changeWakeRequest, checkWakeChange } from '@/lib/wake-requests';

// POST /api/v2/wake-requests/:id
//   { action: "decide", decision: "once"|"always"|"rejected"|"revoked", slack_user_id }   bridge
//   { action: "shown", slack_channel, slack_ts, version }                                 bridge
//   { action: "use" }      the session that asked; a yes serves once
//   { action: "return" }   the same, when the turn could not be started
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateAgent(request);
  if (isAuthError(auth)) return auth;
  const rateLimit = checkAgentRateLimit(auth.agentId, 'write');
  if (rateLimit) return rateLimit;

  const { id } = await params;
  if (!UUID_RE.test(id)) return errorResponse('Invalid wake request id', 400);
  const body = await readJsonBody(request);
  if (body instanceof NextResponse) return body;
  const checked = checkWakeChange(body);
  if (!checked.ok) return errorResponse(checked.error, 400);
  // The answer stands for a person's, so no other agent may give it.
  if (checked.input.action !== 'use' && checked.input.action !== 'return' && !isBridge(auth)) {
    return errorResponse('Only the Slack bridge can answer or show wake requests', 403);
  }
  try {
    const changed = await changeWakeRequest(auth, id, checked.input);
    if (!changed) return errorResponse('Not possible now: it was already answered or used, has expired, or is not yours', 409);
    return jsonResponse({ request: changed });
  } catch (e) {
    return failureResponse(e, 'Failed to update wake request');
  }
}

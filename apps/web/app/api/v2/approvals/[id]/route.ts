import { NextRequest, NextResponse } from 'next/server';
import { authenticateAgent, isAuthError, checkAgentRateLimit } from '@/lib/api-v2-auth';
import { jsonResponse, errorResponse, failureResponse } from '@/lib/api-v1-response';
import { UUID_RE } from '@/lib/api-v1-validation';
import { readJsonBody } from '@/lib/request-body';
import { changeApproval, checkChange, isBridge } from '@/lib/approvals';

// POST /api/v2/approvals/:id
//   { action: "decide", decision: "approved"|"rejected", slack_user_id }   bridge
//   { action: "shown", slack_channel, slack_ts, version }                  bridge
//   { action: "progress", run_status, detail? }                            the runner that asked
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateAgent(request);
  if (isAuthError(auth)) return auth;
  const rateLimit = checkAgentRateLimit(auth.agentId, 'write');
  if (rateLimit) return rateLimit;

  const { id } = await params;
  if (!UUID_RE.test(id)) return errorResponse('Invalid approval id', 400);
  const body = await readJsonBody(request);
  if (body instanceof NextResponse) return body;
  const checked = checkChange(body);
  if (!checked.ok) return errorResponse(checked.error, 400);
  // The answer stands for a person's, so no other agent may give it.
  if (checked.input.action !== 'progress' && !isBridge(auth)) {
    return errorResponse('Only the Slack bridge can answer or show approvals', 403);
  }

  try {
    const approval = await changeApproval(auth, id, checked.input);
    if (!approval) return errorResponse('Not possible now: it was already answered, has expired, or is not yours', 409);
    return jsonResponse({ approval });
  } catch (e) {
    return failureResponse(e, 'Failed to update approval');
  }
}

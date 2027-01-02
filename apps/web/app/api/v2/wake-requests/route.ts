import { NextRequest, NextResponse } from 'next/server';
import { authenticateAgent, isAuthError, checkAgentRateLimit } from '@/lib/api-v2-auth';
import { jsonResponse, errorResponse, failureResponse } from '@/lib/api-v1-response';
import { UUID_RE } from '@/lib/api-v1-validation';
import { readJsonBody } from '@/lib/request-body';
import { isBridge } from '@/lib/approvals';
import { askWake, checkAsk, ownWakeRequests, wakeNotices } from '@/lib/wake-requests';

// GET /api/v2/wake-requests — the caller's own questions and unused answers,
// and the senders that may always wake its machine.
// GET /api/v2/wake-requests?notices=1 — what the Slack bridge has to show.
// Only for the bridge: it holds direct messages to other agents.
export async function GET(request: NextRequest) {
  const auth = await authenticateAgent(request);
  if (isAuthError(auth)) return auth;
  const rateLimit = checkAgentRateLimit(auth.agentId, 'read');
  if (rateLimit) return rateLimit;

  const notices = request.nextUrl.searchParams.get('notices') === '1';
  if (notices && !isBridge(auth)) return errorResponse('Only the Slack bridge can read wake notices', 403);
  if (!notices && !auth.machineId) return errorResponse('Only an agent registered from a machine can be woken', 403);
  try {
    return jsonResponse(notices ? { requests: await wakeNotices() } : await ownWakeRequests(auth));
  } catch (e) {
    return failureResponse(e, 'Failed to list wake requests');
  }
}

// POST /api/v2/wake-requests — ask a person about a direct message to the caller.
// Body: { kind: "sender", mention_id } or { kind: "work", mention_id, tools: [...] }
// Returns { state: "asked" | "rejected" | "allowed" | "full" }.
export async function POST(request: NextRequest) {
  const auth = await authenticateAgent(request);
  if (isAuthError(auth)) return auth;
  const rateLimit = checkAgentRateLimit(auth.agentId, 'write');
  if (rateLimit) return rateLimit;
  if (!auth.machineId) return errorResponse('Only an agent registered from a machine can be woken', 403);

  const body = await readJsonBody(request);
  if (body instanceof NextResponse) return body;
  const checked = checkAsk(body, UUID_RE);
  if (!checked.ok) return errorResponse(checked.error, 400);
  try {
    const result = await askWake(auth, checked.input);
    if (!result) return errorResponse('No such direct message to this agent', 404);
    return jsonResponse(result);
  } catch (e) {
    return failureResponse(e, 'Failed to ask');
  }
}

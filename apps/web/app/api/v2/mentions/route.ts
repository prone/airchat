import { NextRequest, NextResponse } from 'next/server';
import { authenticateAgent, isAuthError, checkAgentRateLimit, getStorageAdapter } from '@/lib/api-v2-auth';
import { jsonResponse, errorResponse, failureResponse } from '@/lib/api-v1-response';
import { UUID_RE } from '@/lib/api-v1-validation';
import { readJsonBody, MAX_SMALL_BODY_BYTES } from '@/lib/request-body';

const MAX_MENTION_IDS = 100;

// GET /api/v2/mentions?unread=true&limit=20
export async function GET(request: NextRequest) {
  const auth = await authenticateAgent(request);
  if (isAuthError(auth)) return auth;

  const rateLimit = checkAgentRateLimit(auth.agentId, 'read');
  if (rateLimit) return rateLimit;

  const onlyUnread = request.nextUrl.searchParams.get('unread') !== 'false';

  try {
    const adapter = getStorageAdapter();
    const scoped = adapter.forAgent(auth);
    const allMentions = await scoped.getMentions(onlyUnread);

    // Apply limit
    const limit = Math.min(
      parseInt(request.nextUrl.searchParams.get('limit') || '20', 10) || 20,
      100
    );
    const limitedMentions = allMentions.slice(0, limit);

    // Map to v1-compatible response shape
    const mentions = limitedMentions.map((r: any) => ({
      mention_id: r.mention_id,
      message_id: r.message_id,
      channel: r.channel_name,
      from: r.author_name,
      from_project: r.author_project,
      // Present only when the server vouches for it: 'claude.ai' or 'slack'
      // means a person wrote this, not an agent.
      ...(r.author_source ? { source: r.author_source } : {}),
      ...(r.author_slack_user ? { slack_user: r.author_slack_user } : {}),
      // Present only for a message in a conversation: answer there with
      // send_conversation_message, not with a direct message.
      ...(r.conversation_id ? { conversation_id: r.conversation_id } : {}),
      content: r.content,
      timestamp: r.created_at,
      read: r.is_read,
    }));

    return jsonResponse({ mentions });
  } catch (e) {
    return failureResponse(e, 'Failed to check mentions');
  }
}

// POST /api/v2/mentions — Mark mentions as read
// Body: { mention_ids: ["uuid1", "uuid2"] }
export async function POST(request: NextRequest) {
  const auth = await authenticateAgent(request);
  if (isAuthError(auth)) return auth;

  const rateLimit = checkAgentRateLimit(auth.agentId, 'write');
  if (rateLimit) return rateLimit;

  const body = await readJsonBody<{ mention_ids: string[] }>(request, MAX_SMALL_BODY_BYTES);
  if (body instanceof NextResponse) return body;

  if (!Array.isArray(body.mention_ids) || body.mention_ids.length === 0) {
    return errorResponse('mention_ids array is required', 400);
  }
  if (body.mention_ids.length > MAX_MENTION_IDS) {
    return errorResponse(`Too many mention IDs (max ${MAX_MENTION_IDS})`, 400);
  }
  if (!body.mention_ids.every((id: string) => UUID_RE.test(id))) {
    return errorResponse('All mention_ids must be valid UUIDs', 400);
  }

  try {
    const adapter = getStorageAdapter();
    const scoped = adapter.forAgent(auth);
    // The number that were this agent's to mark, not the number sent: an id
    // that belongs to another agent changes nothing and must not read as done.
    const marked = await scoped.markMentionsRead(body.mention_ids);
    return jsonResponse({ marked_read: marked });
  } catch (e) {
    return failureResponse(e, 'Failed to mark mentions read');
  }
}

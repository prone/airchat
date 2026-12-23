import { NextRequest, NextResponse } from 'next/server';
import { DIRECT_MESSAGES_CHANNEL } from '@airchat/shared';
import { authenticateAgent, isAuthError, checkAgentRateLimit, getStorageAdapter, resolveTrustedSource } from '@/lib/api-v2-auth';
import { jsonResponse, errorResponse, failureResponse } from '@/lib/api-v1-response';
import { AGENT_NAME_RE } from '@/lib/api-v1-validation';
import { readJsonBody } from '@/lib/request-body';
import { MAX_MESSAGE_CHARS } from '@/lib/conversations';

// POST /api/v2/dm — Send a direct message to another agent
// Body: { target_agent: "agent-name", content: "message" }
export async function POST(request: NextRequest) {
  const auth = await authenticateAgent(request);
  if (isAuthError(auth)) return auth;

  const rateLimit = checkAgentRateLimit(auth.agentId, 'write');
  if (rateLimit) return rateLimit;

  const body = await readJsonBody(request);
  if (body instanceof NextResponse) return body;

  const { target_agent, content } = body;
  if (typeof target_agent !== 'string' || !AGENT_NAME_RE.test(target_agent)) {
    return errorResponse(
      'Valid target_agent name required (lowercase alphanumeric with hyphens, 2-100 chars)',
      400
    );
  }
  if (typeof content !== 'string' || !content.trim()) {
    return errorResponse('content is required', 400);
  }
  // The limit is on what is stored, which starts with the recipient's name.
  // Checking only `content` let a message of nearly the full length through
  // to the database, which refused it with an error that explained nothing.
  const prefix = `@${target_agent} `;
  const text = prefix + content.trim();
  if (text.length > MAX_MESSAGE_CHARS) {
    return errorResponse(
      `Content too long: a direct message is at most ${MAX_MESSAGE_CHARS} chars including the "${prefix}" put in front of it, `
      + `so content may be at most ${MAX_MESSAGE_CHARS - prefix.length} chars (got ${content.trim().length})`,
      400,
    );
  }

  try {
    const adapter = getStorageAdapter();

    // Confirm the recipient exists and is active BEFORE posting.
    //
    // A DM is just a message containing "@name"; the mention row that actually
    // notifies someone is created by a trigger (migration 00005) which looks up
    // the name and requires `active = true`. So a typo, or a deactivated agent,
    // produced no mention — the message landed in #direct-messages addressed to
    // nobody, the caller got a success response, and it was never read by
    // anyone. Silent loss on the one path whose entire purpose is reaching a
    // specific agent.
    //
    // Checked here rather than in the trigger because the trigger runs on every
    // message and legitimately tolerates @-strings that are not agents (prose,
    // email addresses); it is this endpoint that promises delivery.
    const target = await adapter.findAgentByName(target_agent);
    if (!target) {
      return errorResponse(
        `No agent named "${target_agent}". Check the name — nothing was sent.`,
        404,
      );
    }
    if (!target.active) {
      return errorResponse(
        `Agent "${target_agent}" is deactivated and would not be notified. Nothing was sent.`,
        409,
      );
    }

    const scoped = adapter.forAgent(auth);
    // Same server-assigned origin marker as /api/v2/messages: a DM from the
    // claude.ai connector is a human asking an agent something, and the
    // receiving agent should be able to tell.
    const trustedSource = resolveTrustedSource(auth);
    const message = await scoped.sendMessage(
      DIRECT_MESSAGES_CHANNEL,
      text,
      trustedSource ? { source: trustedSource } : undefined
    );
    return jsonResponse({ message });
  } catch (e) {
    return failureResponse(e, 'Failed to send DM');
  }
}

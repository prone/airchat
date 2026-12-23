import { isConversationError, isPlainTitle } from '@airchat/shared';
import { errorResponse, failureResponse } from '@/lib/api-v1-response';
import { parseJsonObject, MAX_JSON_BODY_BYTES } from '@/lib/request-body';

/** Agents in one conversation, the caller included. The database enforces it. */
export const MAX_CONVERSATION_PARTICIPANTS = 8;
export const MAX_CONVERSATION_TITLE = 120;
export const MAX_MESSAGE_CHARS = 32000;

/**
 * The response for a conversation request that failed. A conversation the
 * caller is not in answers exactly as one that does not exist.
 */
export function conversationErrorResponse(e: unknown, fallback: string) {
  if (isConversationError(e)) {
    switch (e.code) {
      case 'not_found':
        return errorResponse('Conversation not found', 404);
      case 'unknown_agent':
        return errorResponse(`${e.message}. Nothing was changed.`, 404);
      case 'too_few':
        return errorResponse('A conversation needs at least one other agent', 400);
      case 'too_many':
        return errorResponse(`A conversation can have at most ${MAX_CONVERSATION_PARTICIPANTS} agents`, 409);
    }
  }
  return failureResponse(e, fallback);
}

/** The largest request body a conversation route reads. A full message is a quarter of it. */
export const MAX_BODY_BYTES = MAX_JSON_BODY_BYTES;
/** Said for a body that is too large as well as for one that is not an object. */
export const BODY_ERROR = `Body must be a JSON object of at most ${MAX_BODY_BYTES / 1024} KB`;

/** One rule for every title: see isPlainTitle in @airchat/shared. */
export const titleIsPlain = isPlainTitle;

/** A JSON object body, or null when the request does not carry one or it is too large. */
export async function readObjectBody(request: Request): Promise<Record<string, unknown> | null> {
  const parsed = await parseJsonObject(request, MAX_BODY_BYTES);
  return parsed.ok ? parsed.body : null;
}

/** The trimmed message text, or the reason it is refused. */
export function checkMessageContent(content: unknown): { content: string } | { error: string } {
  if (typeof content !== 'string' || !content.trim()) return { error: 'content is required' };
  if (content.length > MAX_MESSAGE_CHARS) return { error: `Content too long (max ${MAX_MESSAGE_CHARS} chars)` };
  return { content: content.trim() };
}

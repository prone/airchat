import { NextRequest, NextResponse } from 'next/server';
import {
  checkCancelReason,
  checkTransition,
  checkClaimEligibility,
  taskDoneAnnouncement,
  isDatabaseUnavailableError,
  MAX_CONCURRENT_CLAIMS,
  TASK_ACTIONS,
  type TaskAction,
} from '@airchat/shared';
import { authenticateAgent, isAuthError, checkAgentRateLimit, getStorageAdapter } from '@/lib/api-v2-auth';
import { jsonResponse, errorResponse, failureResponse } from '@/lib/api-v1-response';
import { UUID_RE } from '@/lib/api-v1-validation';
import { insertUsageEvent, parseUsagePayload, type UsagePayload } from '@/lib/usage';
import { readJsonBody } from '@/lib/request-body';

// GET /api/v2/tasks/:id — read one task.
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await authenticateAgent(request);
  if (isAuthError(auth)) return auth;

  const rateLimit = checkAgentRateLimit(auth.agentId, 'read');
  if (rateLimit) return rateLimit;

  const { id } = await params;
  if (!UUID_RE.test(id)) return errorResponse('Invalid task id', 400);

  try {
    const task = await getStorageAdapter().forAgent(auth).getTask(id);
    if (!task) return errorResponse('Task not found', 404);
    return jsonResponse({ task });
  } catch (e) {
    return failureResponse(e, 'Failed to read task');
  }
}

// POST /api/v2/tasks/:id — perform a transition.
// Body: { action: "claim" | "renew" | "complete" | "cancel", result?, usage?, reason? }
// On 'complete', optional usage {model, input_tokens, output_tokens,
// cache_read_tokens?, cache_creation_tokens?} ledgers the worker's spend for
// the task (estimates, attributed to the calling agent).
//
// The precondition check (checkTransition) gates who may attempt what; the
// claim race itself is settled by the adapter's conditional UPDATE, so two
// simultaneous claims produce exactly one winner regardless of what the
// precondition read saw.
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await authenticateAgent(request);
  if (isAuthError(auth)) return auth;

  const rateLimit = checkAgentRateLimit(auth.agentId, 'write');
  if (rateLimit) return rateLimit;

  const { id } = await params;
  if (!UUID_RE.test(id)) return errorResponse('Invalid task id', 400);

  const body = await readJsonBody(request);
  if (body instanceof NextResponse) return body;

  const action = body.action;
  if (typeof action !== 'string' || !TASK_ACTIONS.includes(action as TaskAction)) {
    return errorResponse(`Invalid action; expected one of ${TASK_ACTIONS.join(', ')}`, 400);
  }

  try {
    const scoped = getStorageAdapter().forAgent(auth);
    const task = await scoped.getTask(id);
    if (!task) return errorResponse('Task not found', 404);

    const check = checkTransition(task, action as TaskAction, auth.agentId, body.result);
    if (!check.ok) return errorResponse(check.error!, check.code ?? 400);

    switch (action as TaskAction) {
      case 'claim': {
        // Who may claim: an agent whose card lists one of the task's tags
        // (anyone, for an untagged task), and only while it holds fewer than
        // the allowed number of claims. The count is read just before the
        // claim, so two simultaneous claims by one agent can overshoot by
        // one; the limit is there to stop hoarding, not to be exact.
        const card = await scoped.getOwnCard();
        const capabilities = Array.isArray(card?.capabilities)
          ? (card.capabilities as unknown[]).filter((c): c is string => typeof c === 'string')
          : [];
        const held = await scoped.listTasks({ status: 'claimed', mine: 'claimed', limit: MAX_CONCURRENT_CLAIMS });
        const eligible = checkClaimEligibility(task, capabilities, held.length);
        if (!eligible.ok) return errorResponse(eligible.error!, eligible.code ?? 403);

        const claimed = await scoped.claimTask(id);
        if (!claimed) {
          // Guard failed after the precondition read: someone else won.
          return errorResponse('Task was claimed by another agent', 409);
        }
        return jsonResponse({ task: claimed });
      }

      case 'renew':
        return jsonResponse({ task: await scoped.renewClaim(id) });

      case 'complete': {
        const result = body.result as string;
        // Validate usage BEFORE completing: a malformed report must be a 400
        // the worker can fix and retry, not a completion that silently
        // dropped its token counts.
        let usage: UsagePayload | null = null;
        if (body.usage !== undefined && body.usage !== null) {
          const parsed = parseUsagePayload(body.usage);
          if (!parsed.ok) return errorResponse(`Invalid usage: ${parsed.error}`, 400);
          usage = parsed.usage;
        }
        // Store FIRST: the guarded UPDATE is what decides whether this worker
        // still owns the task — a janitor release (stale-claim timeout) can
        // strip ownership between the precondition read and here. Announcing
        // before the guard published false "done" messages for completions
        // that then 409'd with the result never stored.
        const done = await scoped.completeTask(id, result);
        if (usage) {
          // Fire-and-forget: the completion must not fail because the ledger did.
          insertUsageEvent({
            agent_id: auth.agentId,
            model: usage.model,
            source: 'native',
            purpose: 'model-task',
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            cache_read_tokens: usage.cache_read_tokens,
            cache_creation_tokens: usage.cache_creation_tokens,
            metadata: { task_id: task.id },
          });
        }
        try {
          const ch = await scoped.findChannelById(task.channel_id);
          if (ch) {
            const posted = await scoped.sendMessage(
              ch.name,
              taskDoneAnnouncement(task, result),
              { task_id: task.id, task_event: 'completed' },
            );
            const resultMessageId = (posted as { id?: string })?.id;
            if (resultMessageId) {
              await scoped.linkTaskResultMessage(id, resultMessageId);
              done.result_message_id = resultMessageId;
            }
          }
        } catch {
          // The stored completion must not fail because the announcement did.
        }
        return jsonResponse({ task: done });
      }

      case 'cancel': {
        const given = checkCancelReason(body.reason);
        if (!given.ok) return errorResponse(given.error, 400);
        const cancelled = await scoped.cancelTask(id, given.reason);
        return jsonResponse({ task: cancelled });
      }
    }
  } catch (e) {
    // The worker still holds the task and its result: it must try again, not
    // conclude that somebody else has the task.
    if (isDatabaseUnavailableError(e)) return failureResponse(e, 'Task transition failed');
    const message = e instanceof Error ? e.message : 'Task transition failed';
    // Adapter guard failures surface as 409s (state changed underfoot).
    return errorResponse(message, 409);
  }
}

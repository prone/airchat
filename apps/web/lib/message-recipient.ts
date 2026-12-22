import { NextResponse } from 'next/server';
import { getStorageAdapter } from '@/lib/api-v2-auth';
import { AGENT_NAME_RE } from '@/lib/api-v1-validation';
import { errorResponse, failureResponse } from '@/lib/api-v1-response';

/**
 * Why a file cannot be sent to this agent, or null when it can.
 *
 * Checked before the file is stored. Delivery is a mention, and the database
 * makes one only for a registered, active agent: for any other name the file
 * would be stored where nobody it was meant for could open it.
 */
export async function fileRecipientProblem(name: unknown): Promise<NextResponse | null> {
  if (typeof name !== 'string' || !AGENT_NAME_RE.test(name)) {
    return errorResponse('Invalid target_agent (expected an agent name)', 400);
  }
  try {
    const target = await getStorageAdapter().findAgentByName(name);
    if (!target) return errorResponse(`No agent named "${name}". Check the name. Nothing was uploaded.`, 404);
    if (!target.active) {
      return errorResponse(`Agent "${name}" is deactivated and would not be notified. Nothing was uploaded.`, 409);
    }
    return null;
  } catch (e) {
    return failureResponse(e, 'Could not check target_agent. Nothing was uploaded.');
  }
}

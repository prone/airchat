import type { NextRequest, NextResponse } from 'next/server';
import { UUID_RE } from '@/lib/api-v1-validation';
import { dashboardError } from './guard';

/** Parse the `{ id, active }` body shared by the agent and machine switches. */
export async function readActiveToggle(
  request: NextRequest,
): Promise<{ id: string; active: boolean } | NextResponse> {
  const body = (await request.json().catch(() => null)) as { id?: unknown; active?: unknown } | null;
  if (typeof body?.id !== 'string' || !UUID_RE.test(body.id)) {
    return dashboardError('id must be a UUID', 400);
  }
  if (typeof body.active !== 'boolean') return dashboardError('active must be true or false', 400);
  return { id: body.id, active: body.active };
}

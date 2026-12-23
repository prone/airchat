import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseClient } from '@/lib/api-v2-auth';
import { createSupabaseServer } from '@/lib/supabase-server';
import { publicOrigin } from '@/lib/oauth-metadata';

const NO_STORE = { 'Cache-Control': 'no-store' };

export function dashboardJson(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

export function dashboardError(message: string, status: number): NextResponse {
  return dashboardJson({ error: message }, status);
}

/**
 * Whether a state-changing request came from this dashboard's own pages.
 *
 * Browsers send Origin on every POST and page script cannot forge it. Three
 * addresses count as this site: the configured public one, the one Next.js
 * sees, and the Host the browser asked for. The last matters because one
 * instance is often reached by several names (a tailnet address for people, a
 * public one for connectors) while the container itself only knows its bind
 * address. As in the OAuth approval route, a missing Origin is allowed.
 */
export function isSameOrigin(request: NextRequest): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  if (origin === publicOrigin(request) || origin === request.nextUrl.origin) return true;
  const host = request.headers.get('host');
  try {
    return host !== null && new URL(origin).host === host.toLowerCase();
  } catch {
    // 'null', which a sandboxed frame sends.
    return false;
  }
}

/**
 * The check every /api/dashboard route starts with: a signed-in dashboard
 * admin, and for anything but a read, a request from this site. Returns null
 * when allowed, otherwise the response to send.
 *
 * A database that does not answer is 503, not 403, so an outage is never
 * reported as a missing permission.
 */
export async function requireDashboardAdmin(request: NextRequest): Promise<NextResponse | null> {
  if (request.method !== 'GET' && !isSameOrigin(request)) {
    return dashboardError('Cross-origin request refused', 403);
  }
  const supabase = await createSupabaseServer();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return dashboardError('Your session has ended. Sign in again.', 401);

  const { data, error } = await getSupabaseClient()
    .from('admin_users')
    .select('user_id')
    .eq('user_id', user.id)
    .maybeSingle();
  if (error) return databaseFailure('admin check', error);
  if (!data) return dashboardError('This account is not an admin on this instance.', 403);
  return null;
}

/** Log the real reason, and tell the browser only that the database failed. */
export function databaseFailure(what: string, error: { message?: string }): NextResponse {
  console.error(`[dashboard] ${what} failed: ${error.message ?? 'no reason given'}`);
  return dashboardError('The database did not answer. Nothing was confirmed; try again in a moment.', 503);
}

import { NextRequest, NextResponse } from 'next/server';
import { forgetCachedAgent, getSupabaseClient } from '@/lib/api-v2-auth';
import { databaseFailure, dashboardError, dashboardJson, requireDashboardAdmin } from '../_lib/guard';
import { readActiveToggle } from '../_lib/active-toggle';

export const dynamic = 'force-dynamic';

// POST /api/dashboard/agents {id, active}: switch one agent on or off.
//
// A route rather than a write from the browser for two reasons: a write that
// row-level security filters out changes nothing and reports success, and
// only the server can drop the agent's cached sign-in, which would otherwise
// keep a deactivated agent working for up to 30 seconds.
export async function POST(request: NextRequest) {
  const denied = await requireDashboardAdmin(request);
  if (denied) return denied;
  const toggle = await readActiveToggle(request);
  if (toggle instanceof NextResponse) return toggle;

  const { data, error } = await getSupabaseClient()
    .from('agents')
    .update({ active: toggle.active })
    .eq('id', toggle.id)
    .select('id, name, active')
    .maybeSingle();
  if (error) return databaseFailure('agent update', error);
  if (!data) return dashboardError('No such agent', 404);
  forgetCachedAgent(toggle.id);
  return dashboardJson({ agent: data });
}

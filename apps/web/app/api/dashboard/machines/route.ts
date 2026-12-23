import { NextRequest, NextResponse } from 'next/server';
import { forgetCachedAgent, getSupabaseClient } from '@/lib/api-v2-auth';
import { databaseFailure, dashboardError, dashboardJson, requireDashboardAdmin } from '../_lib/guard';
import { readActiveToggle } from '../_lib/active-toggle';

export const dynamic = 'force-dynamic';

// POST /api/dashboard/machines {id, active}: disable or enable a machine key.
//
// Authentication refuses every agent whose machine is inactive, and
// registration refuses the machine itself, so this one switch stops the whole
// machine. The agents' own rows are left alone: enabling the machine brings
// back exactly the agents that were on before.
export async function POST(request: NextRequest) {
  const denied = await requireDashboardAdmin(request);
  if (denied) return denied;
  const toggle = await readActiveToggle(request);
  if (toggle instanceof NextResponse) return toggle;

  const db = getSupabaseClient();
  const { data, error } = await db
    .from('machine_keys')
    .update({ active: toggle.active })
    .eq('id', toggle.id)
    .select('id, machine_name, active')
    .maybeSingle();
  if (error) return databaseFailure('machine update', error);
  if (!data) return dashboardError('No such machine', 404);

  // Drop cached sign-ins so it takes effect now. If this lookup fails the
  // change is still saved, and the cache runs out within 30 seconds.
  const { data: agents } = await db.from('agents').select('id').eq('machine_id', toggle.id).limit(1000);
  for (const agent of (agents ?? []) as Array<{ id: string }>) forgetCachedAgent(agent.id);

  return dashboardJson({ machine: data });
}

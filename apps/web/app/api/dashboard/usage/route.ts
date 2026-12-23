import { NextRequest } from 'next/server';
import { BILLING_PLANS, type BillingPlan } from '@airchat/shared';
import { getSupabaseClient } from '@/lib/api-v2-auth';
import { getModelPrices } from '@/lib/usage-cache';
import { fetchAll } from '@/lib/fetch-all';
import { buildUsageReport, type UsageEvent } from '@/lib/dashboard-usage';
import { databaseFailure, dashboardError, dashboardJson, requireDashboardAdmin } from '../_lib/guard';

export const dynamic = 'force-dynamic';

/** 90 is as far back as the default retention keeps usage rows. */
const PERIODS = [7, 30, 90];

// GET /api/dashboard/usage?days=7|30|90: totals for the usage page.
//
// Added up here, over every row. The page used to add up what one query
// returned, which stops at 1000 rows without saying so.
export async function GET(request: NextRequest) {
  const denied = await requireDashboardAdmin(request);
  if (denied) return denied;

  const days = Number(request.nextUrl.searchParams.get('days') ?? '30');
  if (!PERIODS.includes(days)) return dashboardError(`days must be one of ${PERIODS.join(', ')}`, 400);

  const until = new Date();
  // Whole UTC days, so the first bar of the chart is not a partial one.
  const since = new Date(Date.UTC(until.getUTCFullYear(), until.getUTCMonth(), until.getUTCDate() - (days - 1)));

  const db = getSupabaseClient();
  const [events, agents, channels] = await Promise.all([
    fetchAll<UsageEvent>((from, to) =>
      db.from('llm_usage')
        .select('agent_id, channel_id, model, source, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, created_at')
        .gte('created_at', since.toISOString())
        .lt('created_at', until.toISOString())
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to)),
    fetchAll<{ id: string; name: string; metadata: { card?: { plan?: unknown } } | null }>((from, to) =>
      db.from('agents').select('id, name, metadata').order('id').range(from, to)),
    fetchAll<{ id: string; name: string }>((from, to) =>
      db.from('channels').select('id, name').order('id').range(from, to)),
  ]);
  const failed = events.error ?? agents.error ?? channels.error;
  if (failed?.message?.startsWith('more than ')) {
    return dashboardError(`Too much usage to add up: ${failed.message}.`, 400);
  }
  if (failed) return databaseFailure('usage query', failed);

  let prices;
  try {
    prices = await getModelPrices(db);
  } catch (e) {
    return databaseFailure('price lookup', { message: e instanceof Error ? e.message : String(e) });
  }

  return dashboardJson({
    days,
    ...buildUsageReport(events.data, {
      prices,
      agents: new Map(agents.data.map((a) => {
        const plan = a.metadata?.card?.plan;
        return [a.id, { name: a.name, plan: BILLING_PLANS.includes(plan as BillingPlan) ? (plan as BillingPlan) : undefined }];
      })),
      channels: new Map(channels.data.map((c) => [c.id, c.name])),
    }),
  });
}

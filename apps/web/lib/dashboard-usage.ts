/**
 * Adding up llm_usage for the dashboard, by the same rule the API uses
 * (lib/usage.ts): once an agent has exact ('native') or self-reported rows,
 * its 'served' rows estimate the same tokens a second time and are left out
 * of every total and cost.
 */

import { ZERO_COUNTS, addCounts, marginalCostUsd, totalTokens } from '@airchat/shared';
import type { BillingPlan, ModelPrice, TokenCounts, UsageSource } from '@airchat/shared';

interface SourcedRow {
  agent_id: string | null;
  source: UsageSource;
}

/** Agents with at least one exact or self-reported row. */
export function agentsWithDirectUsage(rows: readonly SourcedRow[]): Set<string> {
  const direct = new Set<string>();
  for (const row of rows) {
    if (row.agent_id !== null && row.source !== 'served') direct.add(row.agent_id);
  }
  return direct;
}

/** Whether a row measures tokens already counted by another row. */
export function isDoubleCounted(row: SourcedRow, direct: ReadonlySet<string>): boolean {
  return row.source === 'served' && row.agent_id !== null && direct.has(row.agent_id);
}

/** Counts arrive as strings when a bigint is too large for JSON; always numbers here. */
function counts(row: Record<keyof TokenCounts, number | string | null>): TokenCounts {
  return {
    input_tokens: Number(row.input_tokens ?? 0),
    output_tokens: Number(row.output_tokens ?? 0),
    cache_read_tokens: Number(row.cache_read_tokens ?? 0),
    cache_creation_tokens: Number(row.cache_creation_tokens ?? 0),
  };
}

// ── Usage page ──────────────────────────────────────────────────────────────

export interface UsageEvent extends SourcedRow, TokenCounts {
  channel_id: string | null;
  model: string;
  created_at: string;
}

export interface UsageGroup extends TokenCounts {
  id: string | null;
  name: string;
  calls: number;
  /** The model, or 'mixed' when the group used several. */
  model: string;
  cost: number;
  /** False when some rows use a model with no known price: `cost` is then a minimum. */
  cost_complete: boolean;
}

export interface UsageReportView {
  totals: UsageGroup;
  by_day: Array<{ day: string; input: number; output: number }>;
  by_channel: UsageGroup[];
  by_agent: UsageGroup[];
}

export interface UsageLookups {
  prices: Map<string, ModelPrice>;
  agents: Map<string, { name: string; plan?: BillingPlan }>;
  channels: Map<string, string>;
}

function emptyGroup(id: string | null, name: string): UsageGroup {
  return { id, name, ...ZERO_COUNTS, calls: 0, model: '', cost: 0, cost_complete: true };
}

function addTo(group: UsageGroup, tokens: TokenCounts, model: string, cost: number | null): void {
  Object.assign(group, addCounts(group, tokens));
  group.calls += 1;
  if (group.model === '') group.model = model;
  else if (group.model !== model) group.model = 'mixed';
  if (cost === null) group.cost_complete = false;
  else group.cost += cost;
}

export function buildUsageReport(events: readonly UsageEvent[], lookups: UsageLookups): UsageReportView {
  const direct = agentsWithDirectUsage(events);
  const totals = emptyGroup(null, 'total');
  const days = new Map<string, { input: number; output: number }>();
  const channels = new Map<string | null, UsageGroup>();
  const agents = new Map<string | null, UsageGroup>();

  const groupIn = (map: Map<string | null, UsageGroup>, id: string | null, name: string): UsageGroup => {
    let group = map.get(id);
    if (!group) {
      group = emptyGroup(id, name);
      map.set(id, group);
    }
    return group;
  };

  for (const event of events) {
    if (isDoubleCounted(event, direct)) continue;
    const tokens = counts(event);
    const agent = event.agent_id === null ? undefined : lookups.agents.get(event.agent_id);
    // Priced per event: a group can span models, and one price for its sum
    // would be wrong.
    const cost = marginalCostUsd(tokens, event.model, agent?.plan, lookups.prices);

    addTo(totals, tokens, event.model, cost);
    addTo(
      groupIn(channels, event.channel_id, event.channel_id === null
        ? 'no channel'
        : lookups.channels.get(event.channel_id) ?? '(deleted channel)'),
      tokens, event.model, cost,
    );
    addTo(
      // Rows without an agent are the server's own calls (digests, summaries).
      groupIn(agents, event.agent_id, event.agent_id === null ? 'server' : agent?.name ?? '(deleted agent)'),
      tokens, event.model, cost,
    );

    const day = event.created_at.slice(0, 10);
    const bar = days.get(day) ?? { input: 0, output: 0 };
    bar.input += tokens.input_tokens;
    bar.output += tokens.output_tokens;
    days.set(day, bar);
  }

  const largestFirst = (map: Map<string | null, UsageGroup>) =>
    [...map.values()].sort((a, b) => totalTokens(b) - totalTokens(a));

  return {
    totals,
    by_day: [...days.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, v]) => ({ day, ...v })),
    by_channel: largestFirst(channels),
    by_agent: largestFirst(agents),
  };
}

// ── Fleet page ──────────────────────────────────────────────────────────────

/** One row of agent_usage_rollup(p_days): per (agent, day, model, source). */
export interface RollupRow extends TokenCounts {
  agent_id: string;
  day: string;
  model: string;
  source: UsageSource;
}

export interface FleetBreakdownRow extends TokenCounts {
  model: string;
  source: UsageSource;
  est: number | null;
  /** Shown, but not part of the totals. */
  excluded: boolean;
}

export interface FleetAgentUsage {
  tokensToday: number;
  tokens7d: number;
  /** Null when no row could be priced (unknown is not free). */
  cost7d: number | null;
  breakdown: FleetBreakdownRow[];
}

export function buildFleetUsage(
  rollup: readonly RollupRow[],
  planById: ReadonlyMap<string, BillingPlan | undefined>,
  prices: Map<string, ModelPrice>,
  today: string,
): Map<string, FleetAgentUsage> {
  const direct = agentsWithDirectUsage(rollup);
  const byAgent = new Map<string, FleetAgentUsage>();

  for (const row of rollup) {
    let usage = byAgent.get(row.agent_id);
    if (!usage) {
      usage = { tokensToday: 0, tokens7d: 0, cost7d: null, breakdown: [] };
      byAgent.set(row.agent_id, usage);
    }
    const tokens = counts(row);
    const excluded = isDoubleCounted(row, direct);
    if (!excluded) {
      usage.tokens7d += totalTokens(tokens);
      if (row.day === today) usage.tokensToday += totalTokens(tokens);
    }
    const existing = usage.breakdown.find((b) => b.model === row.model && b.source === row.source);
    if (existing) Object.assign(existing, addCounts(existing, tokens));
    else usage.breakdown.push({ model: row.model, source: row.source, ...tokens, est: null, excluded });
  }

  for (const [agentId, usage] of byAgent) {
    usage.breakdown.sort((a, b) => totalTokens(b) - totalTokens(a));
    for (const row of usage.breakdown) {
      row.est = marginalCostUsd(row, row.model, planById.get(agentId), prices);
      if (row.est !== null && !row.excluded) usage.cost7d = (usage.cost7d ?? 0) + row.est;
    }
  }
  return byAgent;
}

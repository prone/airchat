import { describe, expect, it } from 'vitest';
import type { ModelPrice } from '@airchat/shared';
import { buildFleetUsage, buildUsageReport, type RollupRow, type UsageEvent } from '@/lib/dashboard-usage';

const price: ModelPrice = {
  model: 'm', input_per_mtok: 1, output_per_mtok: 10, cache_read_per_mtok: 0, cache_write_per_mtok: 0,
};
const prices = new Map([['m', price]]);

const event = (over: Partial<UsageEvent>): UsageEvent => ({
  agent_id: 'a', channel_id: null, model: 'm', source: 'self', created_at: '2026-12-01T10:00:00Z',
  input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, ...over,
});
const lookups = {
  prices,
  agents: new Map([['a', { name: 'alpha' }], ['b', { name: 'beta' }], ['l', { name: 'local', plan: 'local' as const }]]),
  channels: new Map([['c', 'general']]),
};

describe('buildUsageReport', () => {
  it('leaves out served rows of an agent that has direct ones, and keeps them otherwise', () => {
    const report = buildUsageReport([
      event({ input_tokens: 1000 }),
      event({ source: 'served', input_tokens: 900 }),
      event({ agent_id: 'b', source: 'served', input_tokens: 70 }),
    ], lookups);
    expect(report.totals.input_tokens).toBe(1070);
    expect(report.totals.calls).toBe(2);
    expect(report.by_agent.map((g) => [g.name, g.input_tokens])).toEqual([['alpha', 1000], ['beta', 70]]);
    expect(report.by_day).toEqual([{ day: '2026-12-01', input: 1070, output: 0 }]);
  });

  it('names the server, deleted agents and deleted channels', () => {
    const report = buildUsageReport([
      event({ agent_id: null, source: 'native', channel_id: 'c', input_tokens: 3 }),
      event({ agent_id: 'gone', channel_id: 'gone', input_tokens: 2 }),
      event({ input_tokens: 1 }),
    ], lookups);
    expect(report.by_agent.map((g) => g.name)).toEqual(['server', '(deleted agent)', 'alpha']);
    expect(report.by_channel.map((g) => g.name)).toEqual(['general', '(deleted channel)', 'no channel']);
  });

  it('prices each row, counts a local plan as free, and marks a cost it cannot complete', () => {
    const report = buildUsageReport([
      event({ input_tokens: 1_000_000 }),
      event({ agent_id: 'l', model: 'unpriced', input_tokens: 1_000_000 }),
    ], lookups);
    expect(report.totals.cost).toBeCloseTo(1);
    expect(report.totals.cost_complete).toBe(true);
    expect(report.totals.model).toBe('mixed');
    const partial = buildUsageReport([event({ model: 'unpriced', input_tokens: 5 })], lookups);
    expect(partial.totals.cost_complete).toBe(false);
  });
});

describe('buildFleetUsage', () => {
  const row = (over: Partial<RollupRow>): RollupRow => ({
    agent_id: 'a', day: '2026-12-01', model: 'm', source: 'self',
    input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, ...over,
  });

  it('shows served rows but does not add them to totals or cost', () => {
    const usage = buildFleetUsage([
      row({ input_tokens: 1_000_000 }),
      row({ day: '2026-12-02', input_tokens: 500_000 }),
      row({ source: 'served', input_tokens: 9_000_000 }),
    ], new Map(), prices, '2026-12-02').get('a')!;
    expect(usage.tokens7d).toBe(1_500_000);
    expect(usage.tokensToday).toBe(500_000);
    expect(usage.cost7d).toBeCloseTo(1.5);
    expect(usage.breakdown.map((b) => [b.source, b.excluded])).toEqual([['served', true], ['self', false]]);
  });

  it('adds up counts that arrive as strings', () => {
    const usage = buildFleetUsage(
      [row({ input_tokens: '12' as unknown as number }), row({ input_tokens: '3' as unknown as number })],
      new Map(), prices, '2026-12-01',
    ).get('a')!;
    expect(usage.tokens7d).toBe(15);
    expect(usage.breakdown[0].input_tokens).toBe(15);
  });
});

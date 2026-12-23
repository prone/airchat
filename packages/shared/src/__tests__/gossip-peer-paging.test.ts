import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { SupabaseGossipAdapter } from '../supabase-gossip-adapter.js';

/**
 * Suspending a peer hides everything it delivered. The database API returns at
 * most 1,000 rows per request and does not say when it left some out.
 */

const MAX_ROWS = 1000;
const id = (n: number) => `m${String(n).padStart(6, '0')}`;

function clientWith(count: number, failUpdates = false) {
  const origins = Array.from({ length: count }, (_, i) => ({ message_id: id(i), peer_id: 'p' }));
  const quarantined = new Set<string>();
  const from = (table: string) => {
    let rows = origins;
    let limit = MAX_ROWS;
    let updating = false;
    let ids: string[] = [];
    const builder: Record<string, unknown> = {
      select: () => builder,
      update: () => { updating = true; return builder; },
      eq: () => builder,
      in: (_col: string, values: string[]) => { ids = values; return builder; },
      gt: (col: string, value: string) => { if (col === 'message_id') rows = rows.filter((r) => r.message_id > value); return builder; },
      order: () => builder,
      limit: (n: number) => { limit = Math.min(n, MAX_ROWS); return builder; },
      then: (resolve: (v: unknown) => unknown) => {
        if (table === 'messages' && updating) {
          if (failUpdates) return Promise.resolve({ error: { message: 'timeout' } }).then(resolve);
          ids.forEach((x) => quarantined.add(x));
          return Promise.resolve({ error: null }).then(resolve);
        }
        return Promise.resolve({ data: rows.slice(0, limit), error: null }).then(resolve);
      },
    };
    return builder;
  };
  return { adapter: new SupabaseGossipAdapter({ from } as unknown as SupabaseClient), quarantined };
}

describe('a peer that delivered more than one page of messages', () => {
  it('has all of them quarantined', async () => {
    const { adapter, quarantined } = clientWith(2350);
    await adapter.quarantineAllFromPeer('p');
    expect(quarantined.size).toBe(2350);
  });

  it('has all of them counted', async () => {
    const { adapter } = clientWith(2350);
    expect(await adapter.getMessageIdsFromPeer('p', '2026-01-01T00:00:00Z')).toHaveLength(2350);
  });

  it('is not reported as quarantined when the database refused', async () => {
    const { adapter } = clientWith(5, true);
    await expect(adapter.quarantineAllFromPeer('p')).rejects.toThrow(/timeout/);
  });
});

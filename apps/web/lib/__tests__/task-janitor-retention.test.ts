import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * The janitor loop also keeps the usage table from growing without end —
 * events older than 90 days are deleted, in batches, at most once a day — and
 * never starts a sweep while the previous one is still running.
 */

type Result = { data: unknown; error: { code?: string; message: string } | null };

const purge = vi.fn<(args: Record<string, unknown>) => Promise<Result>>();
const purgeStale = vi.fn<(args: Record<string, unknown>) => Promise<Result>>();
const pruneRevisions = vi.fn<() => Promise<Result>>();
const releaseStaleClaims = vi.fn();
const listOpenTasksCreatedBetween = vi.fn();

vi.mock('@/lib/api-v2-auth', () => ({
  getSupabaseClient: () => ({
    rpc: (fn: string, args: Record<string, unknown>) => {
      if (fn === 'purge_llm_usage') return purge(args);
      if (fn === 'purge_stale_records') return purgeStale(args);
      if (fn === 'prune_note_revisions') return pruneRevisions();
      throw new Error(`unexpected function ${fn}`);
    },
  }),
  getStorageAdapter: () => ({
    releaseStaleClaims,
    listOpenTasksCreatedBetween,
    getActiveCapabilities: async () => ({ capabilities: new Set<string>(), anyActiveAgents: false }),
  }),
}));

const {
  purgeOldUsage, resetUsagePurgeClock, purgeStaleRecords, resetStalePurgeClock, guardedSweep, USAGE_RETENTION_DAYS,
} = await import('@/lib/task-janitor');

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-11-10T00:00:00Z');

beforeEach(() => {
  vi.clearAllMocks();
  resetUsagePurgeClock();
  resetStalePurgeClock();
  purgeStale.mockResolvedValue({ data: { mentions: 0, oauth_clients: 0 }, error: null });
  pruneRevisions.mockResolvedValue({ data: 0, error: null });
  purge.mockResolvedValue({ data: 0, error: null });
  releaseStaleClaims.mockResolvedValue([]);
  listOpenTasksCreatedBetween.mockResolvedValue([]);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());

describe('usage retention', () => {
  it('keeps 90 days and deletes 5000 rows per request', async () => {
    await purgeOldUsage(T0);
    expect(USAGE_RETENTION_DAYS).toBe(90);
    expect(purge).toHaveBeenCalledWith({ p_keep_days: 90, p_batch: 5000 });
  });

  it('runs at most once a day', async () => {
    await purgeOldUsage(T0);
    // The janitor sweeps every five minutes.
    for (let t = T0 + 5 * 60_000; t < T0 + DAY; t += 5 * 60_000) await purgeOldUsage(t);
    expect(purge).toHaveBeenCalledTimes(1);

    await purgeOldUsage(T0 + DAY);
    expect(purge).toHaveBeenCalledTimes(2);
  });

  it('keeps deleting while batches come back full, and stops at the first short one', async () => {
    purge
      .mockResolvedValueOnce({ data: 5000, error: null })
      .mockResolvedValueOnce({ data: 5000, error: null })
      .mockResolvedValueOnce({ data: 120, error: null });
    expect(await purgeOldUsage(T0)).toBe(10_120);
    expect(purge).toHaveBeenCalledTimes(3);
  });

  it('stops after 20 batches in one run, leaving the rest for the next day', async () => {
    purge.mockResolvedValue({ data: 5000, error: null });
    expect(await purgeOldUsage(T0)).toBe(100_000);
    expect(purge).toHaveBeenCalledTimes(20);
  });

  it('does nothing, quietly, on a database without the function', async () => {
    purge.mockResolvedValue({ data: null, error: { code: 'PGRST202', message: 'function not found' } });
    expect(await purgeOldUsage(T0)).toBe(0);
    expect(console.error).not.toHaveBeenCalled();
    // And does not ask again every five minutes.
    await purgeOldUsage(T0 + 5 * 60_000);
    expect(purge).toHaveBeenCalledTimes(1);
  });

  it('logs a failure, never throws, and tries again on the next sweep', async () => {
    purge.mockResolvedValueOnce({ data: null, error: { message: 'statement timeout' } });
    await expect(purgeOldUsage(T0)).resolves.toBe(0);
    expect(console.error).toHaveBeenCalledTimes(1);

    await purgeOldUsage(T0 + 5 * 60_000);
    expect(purge).toHaveBeenCalledTimes(2);
  });
});

describe('retention of other records', () => {
  it('runs at most once a day and reports what went', async () => {
    purgeStale.mockResolvedValue({ data: { mentions: 3, oauth_clients: 0 }, error: null });
    pruneRevisions.mockResolvedValue({ data: 2, error: null });
    expect(await purgeStaleRecords(T0)).toEqual({ mentions: 3, note_revisions: 2 });
    expect(await purgeStaleRecords(T0 + DAY - 1)).toEqual({});
    expect(purgeStale).toHaveBeenCalledTimes(1);
    await purgeStaleRecords(T0 + DAY);
    expect(purgeStale).toHaveBeenCalledTimes(2);
  });

  it('repeats while any table fills its batch, up to 20 times', async () => {
    purgeStale
      .mockResolvedValueOnce({ data: { mentions: 2000, oauth_clients: 1 }, error: null })
      .mockResolvedValueOnce({ data: { mentions: 5, oauth_clients: 0 }, error: null });
    expect(await purgeStaleRecords(T0)).toEqual({ mentions: 2005, oauth_clients: 1 });
    expect(purgeStale).toHaveBeenCalledTimes(2);

    resetStalePurgeClock();
    purgeStale.mockClear();
    purgeStale.mockResolvedValue({ data: { mentions: 2000 }, error: null });
    await purgeStaleRecords(T0);
    expect(purgeStale).toHaveBeenCalledTimes(20);
  });

  it('does nothing, quietly, on a database without the functions', async () => {
    const missing = { data: null, error: { code: 'PGRST202', message: 'function not found' } };
    purgeStale.mockResolvedValue(missing);
    pruneRevisions.mockResolvedValue(missing);
    expect(await purgeStaleRecords(T0)).toEqual({});
    expect(console.error).not.toHaveBeenCalled();
    await purgeStaleRecords(T0 + 5 * 60_000);
    expect(purgeStale).toHaveBeenCalledTimes(1);
  });

  it('prunes note revisions even when the rest fails, and tries again on the next sweep', async () => {
    purgeStale.mockResolvedValueOnce({ data: null, error: { message: 'statement timeout' } });
    await expect(purgeStaleRecords(T0)).resolves.toEqual({});
    expect(pruneRevisions).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledTimes(1);
    await purgeStaleRecords(T0 + 5 * 60_000);
    expect(purgeStale).toHaveBeenCalledTimes(2);
  });

  it('is part of the sweep', async () => {
    await guardedSweep();
    expect(purgeStale).toHaveBeenCalledTimes(1);
    expect(pruneRevisions).toHaveBeenCalledTimes(1);
  });
});

describe('sweeps do not overlap', () => {
  it('skips a sweep that would start while the previous one is still running', async () => {
    let finish!: (rows: unknown[]) => void;
    releaseStaleClaims.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));

    const first = guardedSweep();
    // The interval fires again before the first sweep is done.
    await guardedSweep();
    await guardedSweep();
    expect(releaseStaleClaims).toHaveBeenCalledTimes(1);

    finish([]);
    await first;

    await guardedSweep();
    expect(releaseStaleClaims).toHaveBeenCalledTimes(2);
  });

  it('purges after the queue work of the same sweep', async () => {
    const order: string[] = [];
    releaseStaleClaims.mockImplementation(async () => { order.push('queue'); return []; });
    purge.mockImplementation(async () => { order.push('purge'); return { data: 0, error: null }; });
    await guardedSweep();
    expect(order).toEqual(['queue', 'purge']);
  });

  // Last in the file: a failed sweep opens the janitor's backoff window, which
  // is module state and would make later sweeps in this file skip.
  it('still runs retention, and releases the guard, when the queue work fails', async () => {
    listOpenTasksCreatedBetween.mockRejectedValueOnce(new Error('boom'));
    await guardedSweep();
    expect(purge).toHaveBeenCalledTimes(1);

    // Not stuck "running": the next tick gets as far as the backoff check
    // rather than being turned away by the guard, and returns normally.
    await expect(guardedSweep()).resolves.toBeUndefined();
  });
});

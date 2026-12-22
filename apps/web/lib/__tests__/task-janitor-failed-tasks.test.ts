import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The database closes a task on its third unfinished claim; the janitor must
 *  say so rather than announce that it is open again. */
const sendMessage = vi.fn(async (..._args: unknown[]) => ({ id: 'm' }));
const releaseStaleClaims = vi.fn();
const janitorRow = { select: () => ({ eq: () => ({ single: async () => ({ data: { id: 'j', name: 'janitor' } }) }) }) };

vi.mock('@/lib/api-v2-auth', () => ({
  getSupabaseClient: () => ({ rpc: async () => ({ data: 0, error: null }), from: () => janitorRow }),
  getStorageAdapter: () => ({
    releaseStaleClaims,
    listOpenTasksCreatedBetween: async () => [],
    getActiveCapabilities: async () => ({ capabilities: new Set<string>(), anyActiveAgents: false }),
    forAgent: () => ({ findChannelById: async () => ({ name: 'model-tasks' }), sendMessage }),
  }),
}));

const { guardedSweep } = await import('@/lib/task-janitor');

beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => vi.restoreAllMocks());

describe('stale claims', () => {
  it('announces a reopened task and a given-up task differently', async () => {
    releaseStaleClaims.mockResolvedValue([
      { id: 'aaaaaaaa-1', title: 'again', channel_id: 'c', status: 'open' },
      { id: 'bbbbbbbb-2', title: 'hopeless', channel_id: 'c', status: 'done' },
    ]);
    await guardedSweep();
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage.mock.calls[0]).toMatchObject(['model-tasks', expect.stringContaining('released back to open'), { task_event: 'released' }]);
    expect(sendMessage.mock.calls[1]).toMatchObject(['model-tasks', expect.stringMatching(/^\[task bbbbbbbb failed\] hopeless/), { task_event: 'failed' }]);
  });
});

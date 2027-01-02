import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/** Who may ask, answer and report: an answer stands for a person's. */
const ID = '11111111-1111-4111-8111-111111111111';
const state: { auth: any; task: any; card: any; others: any[]; found: boolean; cancelError: any } = { auth: null, task: null, card: null, others: [], found: true, cancelError: null };
const writes: any[] = [];

/** Enough of the query builder to see which table write a request leads to. */
function query(table: string) {
  const q: any = { filters: {} };
  for (const name of ['select', 'order', 'limit', 'gt', 'lt', 'or', 'in', 'is', 'neq']) q[name] = () => q;
  q.eq = (k: string, v: unknown) => { q.filters[k] = v; return q; };
  q.update = (values: any) => { writes.push({ table, update: values, filters: q.filters }); return q; };
  q.upsert = (values: any, options: any) => { writes.push({ upsert: values, options }); return q; };
  q.single = q.maybeSingle = async () => ({ data: state.found ? { id: ID, task_id: 't-1', name: 'phone', runner: { name: 'home-pc--runner' } } : null, error: null });
  q.then = (done: any) => done(table === 'tasks' ? { data: null, error: state.cancelError } : { data: state.others, error: null });
  return q;
}
vi.mock('@/lib/api-v2-auth', () => ({
  authenticateAgent: async () => state.auth,
  isAuthError: () => false,
  checkAgentRateLimit: () => null,
  getSupabaseClient: () => ({ from: (table: string) => query(table) }),
  getStorageAdapter: () => ({ forAgent: () => ({
    getTask: async () => state.task, getOwnCard: async () => state.card, findChannelById: async () => ({ name: 'project-x' }),
  }) }),
}));
const list = await import('@/app/api/v2/approvals/route');
const one = await import('@/app/api/v2/approvals/[id]/route');

const req = (body?: unknown, search = '') => new NextRequest(`http://localhost/api/v2/approvals${search}`, body === undefined ? {} : {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const ask = (over = {}) => list.POST(req({ task_id: ID, fingerprint: 'a'.repeat(64), folder: 'C:\\p\\x', excerpt: 'plan', title: 'Forged', requester: 'forged', ...over }));
const change = (body: unknown) => one.POST(req(body), { params: Promise.resolve({ id: ID }) });
const runner = { agentId: 'r-1', agentName: 'pc-runner', machineId: 'm' };
const bridge = { agentId: 'b-1', agentName: 'nas-slack-bridge', machineId: 'n', trustedSource: 'slack' };

beforeEach(() => {
  writes.length = 0;
  Object.assign(state, { others: [], found: true, cancelError: null });
  state.auth = runner;
  state.card = { capabilities: ['pc'] };
  state.task = { id: ID, title: 'Real title', status: 'open', capability_tags: ['pc'], created_by: 'p-1', channel_id: 'c' };
});

describe('asking', () => {
  it('takes title and requester from the task, not from the runner', async () => {
    expect((await ask()).status).toBe(200);
    const { upsert, options } = writes.find((w) => w.upsert);
    expect(upsert).toMatchObject({ title: 'Real title', requester: 'phone', requested_by: 'r-1' });
    expect(upsert).not.toHaveProperty('status');
    expect(options).toMatchObject({ ignoreDuplicates: true });
  });
  it('reopens only an approval that came to nothing, and only once that was shown', async () => {
    await ask();
    expect(writes[0]).toMatchObject({
      update: { status: 'pending', run_status: null, decided_by: null, slack_ts: null },
      filters: { requested_by: 'r-1', fingerprint: 'a'.repeat(64), run_status: 'void', needs_notice: false },
    });
  });
  it('can say why a task is not offered, which nobody can approve', async () => {
    expect((await list.POST(req({ task_id: ID, fingerprint: 'b'.repeat(64), problem: 'No such note' }))).status).toBe(200);
    expect(writes.find((w) => w.upsert).upsert).toMatchObject({ status: 'refused', excerpt: 'No such note' });
    expect((await list.POST(req({ task_id: ID, fingerprint: 'b'.repeat(64), problem: '' }))).status).toBe(400);
  });
  it('is refused for a task that is not open, not tagged or for another machine', async () => {
    state.task.status = 'claimed';
    expect((await ask()).status).toBe(409);
    state.task = { ...state.task, status: 'open', capability_tags: [] };
    expect((await ask()).status).toBe(403);
    state.task.capability_tags = ['mac'];
    expect((await ask()).status).toBe(403);
    state.task = null;
    expect((await ask()).status).toBe(404);
    expect(writes).toEqual([]);
  });
  it('checks what it is sent', async () => {
    for (const bad of [{ task_id: 'x' }, { fingerprint: 'x' }, { folder: 'a\nb' }, { folder: '' }, { excerpt: 'x'.repeat(2501) }]) {
      expect((await ask(bad)).status, JSON.stringify(bad).slice(0, 40)).toBe(400);
    }
  });
});

describe('answering', () => {
  const yes = { action: 'decide', decision: 'approved', slack_user_id: 'U012AB3CD' };
  it('is for the flagged bridge only, whatever an agent is called', async () => {
    for (const auth of [runner, { ...runner, agentName: 'nas-slack-bridge' }, { ...runner, trustedSource: 'claude.ai' }]) {
      state.auth = auth;
      expect((await change(yes)).status).toBe(403);
      expect((await change({ action: 'shown', slack_channel: 'C012', slack_ts: '1.2', version: '2027-01-01T00:00:00Z' })).status).toBe(403);
      expect((await list.GET(req(undefined, '?notices=1'))).status).toBe(403);
    }
    expect(writes).toEqual([]);
  });
  it('counts only while the question is open', async () => {
    state.auth = bridge;
    expect((await change(yes)).status).toBe(200);
    expect(writes[0]).toMatchObject({ update: { status: 'approved', decided_by: 'U012AB3CD' }, filters: { id: ID, status: 'pending' } });
  });
  describe('with a no', () => {
    const no = { ...yes, decision: 'rejected' };
    const cancels = () => writes.filter((w) => w.table === 'tasks');
    beforeEach(() => { state.auth = bridge; });
    it('cancels the task, unless somebody already works on it', async () => {
      expect((await change(no)).status).toBe(200);
      expect(cancels()).toEqual([{ table: 'tasks', update: {
        status: 'cancelled', cancelled_at: expect.any(String), cancelled_by: `slack:${no.slack_user_id}`,
        cancel_reason: 'Rejected in Slack before it started on home-pc',
      }, filters: { id: 't-1', status: 'open' } }]);
    });
    it('leaves the task while another question about it is open', async () => {
      state.others = [{ id: 'a-2' }];
      expect((await change(no)).status).toBe(200);
      expect(cancels()).toEqual([]);
    });
    it('cancels nothing when the answer did not count, or was a yes', async () => {
      expect((await change(yes)).status).toBe(200);
      state.found = false;
      expect((await change(no)).status).toBe(409);
      expect(cancels()).toEqual([]);
    });
    it('stands even when the task could not be cancelled', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      state.cancelError = { message: 'down' };
      expect((await change(no)).status).toBe(200);
      expect(log).toHaveBeenCalledOnce();
      log.mockRestore();
    });
  });
  it('checks what it is sent', async () => {
    state.auth = bridge;
    for (const bad of [{ ...yes, decision: 'maybe' }, { ...yes, slack_user_id: 'someone' }, { action: 'approve' }, {}]) expect((await change(bad)).status).toBe(400);
  });
});

it('progress is for the runner that asked, and only after a yes', async () => {
  expect((await change({ action: 'progress', run_status: 'started' })).status).toBe(200);
  expect(writes[0].filters).toMatchObject({ requested_by: 'r-1', status: 'approved' });
  expect((await change({ action: 'progress', run_status: 'approved' })).status).toBe(400);
});

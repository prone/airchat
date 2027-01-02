import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/** Who may ask, answer and use an answer, and what a person is shown. */
const ID = '11111111-1111-4111-8111-111111111111';
let auth: any; let mention: any; let earlier: any[]; let open: number; let found: boolean;
const calls: any[] = [];

function query(table: string) {
  const q: any = { table, filters: {} };
  q.select = (_c: string, options?: any) => { q.head = options?.head; return q; };
  for (const name of ['order', 'limit', 'lt']) q[name] = () => q;
  q.eq = q.gt = (k: string, v: unknown) => { q.filters[k] = v; return q; };
  q.in = (k: string, v: unknown) => { q.filters[k] = v; return q; };
  q.update = (values: any) => { q.values = values; calls.push(q); return q; };
  q.insert = (values: any) => { calls.push({ table, insert: values }); return Promise.resolve({ error: null }); };
  q.maybeSingle = async () => ({ data: table === 'mentions' ? (q.filters.mentioned_agent_id === 'pc-1' ? mention : null) : found ? { id: ID, machine_id: 'm-1', sender_id: 's-1' } : null, error: null });
  q.then = (done: any) => done(q.head ? { count: open, error: null } : { data: q.values ? null : earlier, error: null });
  return q;
}
vi.mock('@/lib/api-v2-auth', () => ({
  authenticateAgent: async () => auth, isAuthError: () => false, checkAgentRateLimit: () => null,
  getSupabaseClient: () => ({ from: query }),
}));
const list = await import('@/app/api/v2/wake-requests/route');
const one = await import('@/app/api/v2/wake-requests/[id]/route');

const req = (body?: unknown, search = '') => new NextRequest(`http://localhost/api/v2/wake-requests${search}`, body === undefined ? {} : {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const ask = async (over = {}) => { const res = await list.POST(req({ kind: 'sender', mention_id: ID, ...over })); return { status: res.status, state: (await res.json()).data?.state }; };
const change = async (body: unknown) => (await one.POST(req(body), { params: Promise.resolve({ id: ID }) })).status;
const inserted = () => calls.find((c) => typeof c.insert === 'object')?.insert;
const session = { agentId: 'pc-1', agentName: 'pc-docs', machineId: 'm-1' };
const bridge = { agentId: 'b-1', agentName: 'bridge', machineId: 'n', trustedSource: 'slack' };

beforeEach(() => {
  calls.length = 0; earlier = []; open = 0; found = true; auth = session;
  mention = { id: ID, mentioning_agent_id: 's-1', channel: { name: 'direct-messages' }, message: { id: 'msg', content: '@pc-docs hi', metadata: null, conversation_id: null, quarantined: false } };
});

describe('asking', () => {
  it('takes the sender and the text from the message, not from the session', async () => {
    expect(await ask({ content: 'forged', sender_id: 'forged' })).toEqual({ status: 200, state: 'asked' });
    expect(inserted()).toMatchObject({ content: '@pc-docs hi', sender_id: 's-1', agent_id: 'pc-1', machine_id: 'm-1', cut: false });
  });
  it('says when the message is longer than what is shown', async () => {
    mention.message.content = 'x'.repeat(5001);
    await ask();
    expect(inserted()).toMatchObject({ cut: true });
    expect(inserted().content).toHaveLength(5000);
  });
  it('stores only what a person can see, and no half of an emoji', async () => {
    mention.message.content = 'run the tests\u{e0064}\u{e0065}\u200b\u202e\n\n\n\n\nthanks';
    await ask();
    expect(inserted().content).toBe('run the tests\n\nthanks');
    calls.length = 0;
    mention.message.content = `${'x'.repeat(4999)}\u{1f600}`;
    await ask();
    expect(inserted()).toMatchObject({ content: 'x'.repeat(4999), cut: true });
  });
  it('is only about a direct message to the caller', async () => {
    auth = { ...session, agentId: 'pc-2' };
    expect((await ask()).status).toBe(404);
    auth = session;
    for (const over of [{ channel: { name: 'general' } }, { message: { ...mention.message, conversation_id: ID } }, { message: { ...mention.message, quarantined: true } }]) {
      mention = { ...mention, ...over };
      expect((await ask()).status).toBe(404);
    }
    auth = { ...session, machineId: '' };
    expect((await ask()).status).toBe(403);
    expect(inserted()).toBeUndefined();
  });
  it('does not ask again while a question is open, after "always", or within a day of a no', async () => {
    const now = new Date().toISOString();
    for (const [row, state] of [
      [{ status: 'pending', agent_id: 'pc-1', decided_at: null }, 'asked'], [{ status: 'always', agent_id: 'pc-3', decided_at: now }, 'allowed'],
      [{ status: 'rejected', agent_id: 'pc-3', decided_at: now }, 'rejected'], [{ status: 'revoked', agent_id: 'pc-3', decided_at: now }, 'rejected'],
    ] as const) { earlier = [row]; expect((await ask()).state).toBe(state); }
    expect(inserted()).toBeUndefined();
    earlier = [{ status: 'rejected', agent_id: 'pc-1', decided_at: '2020-01-01T00:00:00Z' }];
    expect((await ask()).state).toBe('asked');
    expect(inserted()).toBeDefined();
  });
  it('stops at ten open questions for a machine', async () => {
    open = 10;
    expect((await ask()).state).toBe('full');
    expect(inserted()).toBeUndefined();
  });
  it('checks what it is sent', async () => {
    for (const bad of [{ kind: 'x' }, { mention_id: 'x' }, { kind: 'work' }, { kind: 'work', tools: [] }, { kind: 'work', tools: ['<!channel>'] }]) expect((await ask(bad)).status).toBe(400);
  });
});

describe('answering', () => {
  const yes = { action: 'decide', decision: 'once', slack_user_id: 'U012AB3CD' };
  const decided = () => calls.filter((c) => c.values && c.filters.id === ID);
  it('is for the flagged bridge only', async () => {
    for (const decision of ['once', 'always', 'rejected', 'revoked']) expect(await change({ ...yes, decision })).toBe(403);
    expect(await change({ action: 'shown', slack_channel: 'C012', slack_ts: '1.2', version: '2027-01-01T00:00:00Z' })).toBe(403);
    expect((await list.GET(req(undefined, '?notices=1'))).status).toBe(403);
    expect(calls).toEqual([]);
  });
  it('counts only while the question is open, and "always" only for a sender', async () => {
    auth = bridge;
    expect(await change(yes)).toBe(200);
    expect(decided()[0].filters).toMatchObject({ status: 'pending' });
    expect(await change({ ...yes, decision: 'always' })).toBe(200);
    expect(decided()[1].filters).toMatchObject({ status: 'pending', kind: 'sender' });
    found = false;
    expect(await change(yes)).toBe(409);
  });
  it('takes back every "always" for that sender on that machine, and nothing else', async () => {
    auth = bridge;
    expect(await change({ ...yes, decision: 'revoked' })).toBe(200);
    // One UPDATE, so that no part of it can be left standing; and it can be repeated.
    expect(calls).toHaveLength(1);
    expect(await change({ ...yes, decision: 'revoked' })).toBe(200);
    expect(calls.at(-1)).toMatchObject({ values: { status: 'revoked' }, filters: { machine_id: 'm-1', sender_id: 's-1', status: 'always' } });
  });
});

it('a yes is used once, by the agent it was for, while it is fresh', async () => {
  expect(await change({ action: 'use' })).toBe(200);
  expect(calls[0]).toMatchObject({ values: { status: 'used' }, filters: { id: ID, agent_id: 'pc-1', status: 'once' } });
  expect(Date.now() - Date.parse(calls[0].filters.decided_at)).toBeGreaterThan(59 * 60_000);
  expect(await change({ action: 'return' })).toBe(200);
  expect(calls[1]).toMatchObject({ values: { status: 'once' }, filters: { agent_id: 'pc-1', status: 'used' } });
  expect(Date.now() - Date.parse(calls[1].filters.used_at)).toBeLessThan(2 * 60_000);
});

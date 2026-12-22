import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { AGENT, db, installFakeDatabase, type DbReply } from './helpers/fake-postgrest';

/**
 * A database that does not answer is not a bad credential and not a missing
 * row. Each route is run with the real client: first against a database that
 * says there is no such row, then against one that fails.
 */

installFakeDatabase();
process.env.AIRCHAT_PUBLIC_URL = 'https://mcp.test';
vi.spyOn(console, 'error').mockImplementation(() => {});
afterAll(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const { clearAgentAuthCache } = await import('@/lib/api-v2-auth');
const board = await import('@/app/api/v2/board/route');
const messages = await import('@/app/api/v2/messages/route');
const search = await import('@/app/api/v2/search/route');
const task = await import('@/app/api/v2/tasks/[id]/route');
const register = await import('@/app/api/v2/register/route');
const token = await import('@/app/api/oauth/token/route');
const mcp = await import('@/app/mcp/route');
const { resetAdapterCaches } = await import('../../../../../packages/shared/src/supabase-adapter');

const TASK_ID = 'b0000000-0000-4000-8000-000000000001';
const req = (path: string, body?: unknown) => new NextRequest(`http://x${path}`, {
  method: body === undefined ? 'GET' : 'POST',
  headers: { 'x-agent-api-key': 'key', 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
/** Everything works except `table`, which gives `reply`. */
const only = (table: string, reply: DbReply, others: Record<string, DbReply> = {}) =>
  db.on((c) => (c.table === table ? reply : others[c.table] ?? (c.table === 'agents' ? [AGENT] : [])));

async function expectUnavailable(res: Response) {
  expect(res.status).toBe(503);
  expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
  expect(await res.text()).not.toMatch(/terminating connection|invalid/i);
}

beforeEach(() => { clearAgentAuthCache(); resetAdapterCaches(); });

describe('agent key', () => {
  it('is refused with 401 when no agent has it, and answered 503 when the database fails', async () => {
    only('agents', []);
    expect((await board.GET(req('/api/v2/board'))).status).toBe(401);
    only('agents', 'down');
    await expectUnavailable(await board.GET(req('/api/v2/board')));
  });

  it('works again on the next request after a failure', async () => {
    only('agents', 'down');
    await expectUnavailable(await search.GET(req('/api/v2/search?q=x')));
    only('agents', [AGENT]);
    expect((await search.GET(req('/api/v2/search?q=x'))).status).toBe(200);
  });
});

describe('machine registration', () => {
  const body = () => ({
    machine_name: 'laptop', agent_name: 'alice', derived_key_hash: 'h', signature: 's',
    timestamp: new Date().toISOString(), nonce: Math.random().toString(),
  });
  it('is 403 for an unknown machine and 503 when the database fails', async () => {
    only('machine_keys', []);
    expect((await register.POST(req('/api/v2/register', body()))).status).toBe(403);
    only('machine_keys', 'down');
    await expectUnavailable(await register.POST(req('/api/v2/register', body())));
  });
});

describe('connector token', () => {
  const call = () => mcp.POST(new NextRequest('http://x/mcp', {
    method: 'POST', headers: { authorization: 'Bearer acx_token' }, body: '{}',
  }));
  const live = [{ id: 't1', agent_id: AGENT.id, scope: 'read', audience: null }];

  it('is 401 when there is none, 503 when the token lookup fails', async () => {
    only('connector_tokens', []);
    expect((await call()).status).toBe(401);
    only('connector_tokens', 'down');
    const res = await call();
    expect(res.headers.get('www-authenticate')).toBeNull();
    await expectUnavailable(res);
  });

  it('is 401 when its agent is gone, 503 when the agent lookup fails', async () => {
    only('agents', [], { connector_tokens: live });
    expect((await call()).status).toBe(401);
    only('agents', 'down', { connector_tokens: live });
    await expectUnavailable(await call());
  });
});

describe('authorization code', () => {
  const exchange = () => token.POST(new NextRequest('http://x/api/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=authorization_code&code=c&code_verifier=v&redirect_uri=https://a.test&client_id=z',
  }));
  it('is invalid_grant when unknown, 503 when the lookup or the consume fails', async () => {
    only('oauth_authorization_codes', []);
    const unknown = await exchange();
    expect(unknown.status).toBe(400);
    expect((await unknown.json()).error).toBe('invalid_grant');

    only('oauth_authorization_codes', 'down');
    await expectUnavailable(await exchange());

    db.on((c) => (c.method === 'PATCH' ? 'down' : [{ id: 'code-1' }]));
    await expectUnavailable(await exchange());
  });
});

describe('tasks', () => {
  const read = () => task.GET(req(`/api/v2/tasks/${TASK_ID}`), { params: Promise.resolve({ id: TASK_ID }) });
  const act = (action: string) => task.POST(
    req(`/api/v2/tasks/${TASK_ID}`, { action, result: 'done' }), { params: Promise.resolve({ id: TASK_ID }) });
  const row = { id: TASK_ID, title: 't', channel_id: 'c1', capability_tags: [], created_by: AGENT.id, claimed_by: AGENT.id };

  it('are 404 when missing, 503 when the lookup fails', async () => {
    only('tasks', []);
    expect((await read()).status).toBe(404);
    only('tasks', 'down');
    await expectUnavailable(await read());
    await expectUnavailable(await act('complete'));
  });

  for (const [action, status] of [['claim', 'open'], ['complete', 'claimed'], ['cancel', 'open']] as const) {
    it(`${action}: 409 when the state changed, 503 when the write fails`, async () => {
      const table = (onWrite: DbReply) => db.on((c) => {
        if (c.table === 'agents') return [AGENT];
        if (c.table !== 'tasks') return [];
        if (c.method === 'PATCH') return onWrite;
        // The claim count is a list read; the precondition read is by id.
        return c.query.includes('id=eq.' + TASK_ID) ? [{ ...row, status }] : [];
      });
      table([]);
      expect((await act(action)).status).toBe(409);
      table('down');
      await expectUnavailable(await act(action));
    });
  }
});

describe('reading a channel', () => {
  const read = () => messages.GET(req('/api/v2/messages?channel=general'));
  it('is 404 when there is no such channel, 503 when either lookup fails', async () => {
    only('channels', []);
    expect((await read()).status).toBe(404);
    only('channels', 'down');
    await expectUnavailable(await read());
    only('messages', 'down', { channels: [{ id: 'c1', name: 'general' }] });
    await expectUnavailable(await read());
  });
});

describe('searching one channel', () => {
  const run = () => search.GET(req('/api/v2/search?q=hello&channel=genral'));
  const searched = () => db.calls.filter((c) => c.table === 'rpc/search_messages');

  it('names a channel that does not exist instead of searching everything', async () => {
    only('channels', []);
    const res = await run();
    expect(res.status).toBe(404);
    expect((await res.json()).error).toContain('"genral"');
    expect(searched()).toHaveLength(0);
  });

  it('is 503 when the channel lookup fails', async () => {
    only('channels', 'down');
    await expectUnavailable(await run());
    expect(searched()).toHaveLength(0);
  });

  it('passes the channel on when it exists', async () => {
    only('channels', [{ id: 'c1' }]);
    expect((await run()).status).toBe(200);
    expect(JSON.parse(searched()[0].body).channel_filter).toBe('c1');
  });
});

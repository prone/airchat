import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * The dashboard-only routes: who may call them, that an outage is not
 * reported as a missing permission, and that revoking ends the whole grant.
 */

const ID = '77777777-0000-4000-8000-000000000001';
const NEWER = '77777777-0000-4000-8000-000000000002';

type Row = Record<string, unknown>;
const state: { user: { id: string } | null; tables: Record<string, Row[]>; down: Set<string>; forgotten: string[] } = {
  user: null, tables: {}, down: new Set(), forgotten: [],
};

/** Just enough of the query builder to run the routes against arrays. */
function query(table: string) {
  let rows = state.tables[table] ?? [];
  let patch: Row | null = null;
  let single = false;
  let range: [number, number] | null = null;
  const q = {
    select: () => q,
    order: () => q,
    limit: () => q,
    range: (from: number, to: number) => { range = [from, to]; return q; },
    update: (p: Row) => { patch = p; return q; },
    eq: (k: string, v: unknown) => { rows = rows.filter((r) => r[k] === v); return q; },
    in: (k: string, v: unknown[]) => { rows = rows.filter((r) => v.includes(r[k])); return q; },
    is: (k: string, v: unknown) => { rows = rows.filter((r) => (r[k] ?? null) === v); return q; },
    not: (k: string) => { rows = rows.filter((r) => r[k] != null); return q; },
    gte: () => q,
    lt: () => q,
    maybeSingle: () => { single = true; return q; },
    then: (ok: (v: unknown) => unknown) => {
      if (state.down.has(table)) return Promise.resolve({ data: null, error: { message: 'secret detail' } }).then(ok);
      if (patch) rows.forEach((r) => Object.assign(r, patch));
      const out = range ? rows.slice(range[0], range[1] + 1) : rows;
      return Promise.resolve({ data: single ? out[0] ?? null : out, error: null }).then(ok);
    },
  };
  return q;
}

vi.mock('@/lib/supabase-server', () => ({
  createSupabaseServer: async () => ({ auth: { getUser: async () => ({ data: { user: state.user } }) } }),
}));
vi.mock('@/lib/api-v2-auth', () => ({
  getSupabaseClient: () => ({ from: query }),
  forgetCachedAgent: (id: string) => state.forgotten.push(id),
}));

const machines = await import('@/app/api/dashboard/machines/route');
const agents = await import('@/app/api/dashboard/agents/route');
const apps = await import('@/app/api/dashboard/connected-apps/route');
const usage = await import('@/app/api/dashboard/usage/route');

const HOST = 'board.tailnet.example';
function request(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) {
  // The container's own address differs from the one people open.
  return new NextRequest(`http://0.0.0.0:3002${path}`, {
    method,
    headers: { host: HOST, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const off = (headers?: Record<string, string>) => request('/api/dashboard/machines', 'POST', { id: ID, active: false }, headers);

beforeEach(() => {
  vi.stubEnv('AIRCHAT_PUBLIC_URL', 'https://mcp.example.com');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  state.user = { id: 'u-1' };
  state.down = new Set();
  state.forgotten = [];
  state.tables = {
    admin_users: [{ user_id: 'u-1' }],
    machine_keys: [{ id: ID, machine_name: 'laptop', active: true }],
    agents: [{ id: ID, name: 'laptop-x', machine_id: ID, active: true }, { id: NEWER, name: 'other', machine_id: null, active: true }],
    connector_tokens: [{ id: ID, revoked_at: null }],
    oauth_refresh_tokens: [],
    oauth_clients: [],
  };
});

describe('access', () => {
  it('refuses a request from another site before anything else', async () => {
    const res = await machines.POST(off({ origin: 'https://evil.example' }));
    expect(res.status).toBe(403);
    expect(state.tables.machine_keys[0].active).toBe(true);
    expect((await machines.POST(off({ origin: 'null' }))).status).toBe(403);
  });

  it.each([`https://${HOST}`, 'https://mcp.example.com', 'http://0.0.0.0:3002'])('accepts its own address %s', async (origin) => {
    expect((await machines.POST(off({ origin }))).status).toBe(200);
  });

  it('needs a session (401) that belongs to an admin (403)', async () => {
    state.tables.admin_users = [];
    expect((await machines.POST(off())).status).toBe(403);
    expect((await apps.GET(request('/api/dashboard/connected-apps'))).status).toBe(403);
    expect((await usage.GET(request('/api/dashboard/usage'))).status).toBe(403);
    state.user = null;
    expect((await agents.POST(off())).status).toBe(401);
  });

  it('answers 503 when the database is down, without its message', async () => {
    state.down.add('admin_users');
    const res = await machines.POST(off());
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).not.toContain('secret detail');
  });
});

describe('switching machines and agents', () => {
  it('disables a machine, leaves its agents\' rows alone and drops their cached sign-ins', async () => {
    expect((await machines.POST(off())).status).toBe(200);
    expect(state.tables.machine_keys[0].active).toBe(false);
    expect(state.tables.agents[0].active).toBe(true);
    expect(state.forgotten).toEqual([ID]);
  });

  it('deactivates one agent at once', async () => {
    expect((await agents.POST(off())).status).toBe(200);
    expect(state.tables.agents.map((a) => a.active)).toEqual([false, true]);
    expect(state.forgotten).toEqual([ID]);
  });

  it('reports an unknown id and a malformed body', async () => {
    const send = (body: unknown) => machines.POST(request('/api/dashboard/machines', 'POST', body));
    expect((await send({ id: NEWER, active: true })).status).toBe(404);
    expect((await send({ id: 'x', active: true })).status).toBe(400);
    expect((await send({ id: ID, active: 'no' })).status).toBe(400);
  });
});

describe('revoking a connected app', () => {
  const revoke = (id = ID) => apps.DELETE(request(`/api/dashboard/connected-apps?id=${id}`, 'DELETE'));

  it('revokes a command-line token once', async () => {
    expect((await revoke()).status).toBe(200);
    expect(state.tables.connector_tokens[0].revoked_at).toBeTruthy();
    expect((await revoke()).status).toBe(404);
  });

  it('ends the refresh token too', async () => {
    state.tables.oauth_refresh_tokens = [{ family_id: 'f', access_token_id: ID, consumed_at: null, revoked_at: null }];
    expect((await revoke()).status).toBe(200);
    expect(state.tables.oauth_refresh_tokens[0].revoked_at).toBeTruthy();
  });

  it('ends the token that replaced the one on the page, and no other grant', async () => {
    const other = { id: 'other', revoked_at: null };
    state.tables.connector_tokens = [{ id: ID, revoked_at: '2026-12-01' }, { id: NEWER, revoked_at: null }, other];
    state.tables.oauth_refresh_tokens = [
      { family_id: 'f', access_token_id: ID, consumed_at: '2026-12-01', revoked_at: null },
      { family_id: 'f', access_token_id: NEWER, consumed_at: null, revoked_at: null },
      { family_id: 'g', access_token_id: 'other', consumed_at: null, revoked_at: null },
    ];
    expect((await revoke()).status).toBe(200);
    expect(state.tables.connector_tokens[1].revoked_at).toBeTruthy();
    expect(state.tables.oauth_refresh_tokens[1].revoked_at).toBeTruthy();
    expect(other.revoked_at).toBeNull();
    expect(state.tables.oauth_refresh_tokens[2].revoked_at).toBeNull();
  });

  it('does not claim success when the database fails part way', async () => {
    state.down.add('oauth_refresh_tokens');
    expect((await revoke()).status).toBe(503);
  });
});

describe('listing connected apps', () => {
  it('keeps an expired token that can still renew, and marks one that cannot', async () => {
    const past = '2020-01-01T00:00:00Z';
    state.tables.connector_tokens = [
      { id: ID, name: 'x', client_id: 'c1', scope: 'read', expires_at: past, revoked_at: null, agents: { name: 'claude-ai-x' } },
      { id: NEWER, name: 'cli', client_id: null, scope: 'read', expires_at: past, revoked_at: null, agents: null },
    ];
    state.tables.oauth_clients = [{ client_id: 'c1', client_name: 'Claude' }];
    state.tables.oauth_refresh_tokens = [{ family_id: 'f', access_token_id: ID, expires_at: '2999-01-01', consumed_at: null, revoked_at: null }];
    const { apps: list } = await (await apps.GET(request('/api/dashboard/connected-apps'))).json();
    expect(list.map((a: Row) => [a.name, a.kind, a.status, a.renews])).toEqual([
      ['Claude', 'oauth', 'active', true],
      ['cli', 'cli', 'expired', false],
    ]);
  });
});

describe('usage', () => {
  it('counts every row past the first 1000 and refuses an odd period', async () => {
    state.tables.model_prices = [];
    state.tables.channels = [];
    state.tables.llm_usage = Array.from({ length: 2500 }, () => ({
      agent_id: ID, channel_id: null, model: 'm', source: 'self', created_at: '2026-12-01T00:00:00Z',
      input_tokens: 1, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0,
    }));
    const body = await (await usage.GET(request('/api/dashboard/usage?days=7'))).json();
    expect(body.totals.input_tokens).toBe(2500);
    expect((await usage.GET(request('/api/dashboard/usage?days=5'))).status).toBe(400);
  });
});

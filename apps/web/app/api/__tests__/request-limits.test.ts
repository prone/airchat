import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { AGENT, db, installFakeDatabase } from './helpers/fake-postgrest';

installFakeDatabase();
process.env.AIRCHAT_PUBLIC_URL = 'https://mcp.test';
afterAll(() => vi.unstubAllGlobals());

const { clearAgentAuthCache } = await import('@/lib/api-v2-auth');
const messages = await import('@/app/api/v2/messages/route');
const notes = await import('@/app/api/v2/notes/route');
const dm = await import('@/app/api/v2/dm/route');
const tasks = await import('@/app/api/v2/tasks/route');
const taskById = await import('@/app/api/v2/tasks/[id]/route');
const files = await import('@/app/api/files/route');
const machineRegister = await import('@/app/api/v2/register/route');
const register = await import('@/app/api/oauth/register/route');
const token = await import('@/app/api/oauth/token/route');
const mcp = await import('@/app/mcp/route');

const BOB = { ...AGENT, id: 'a0000000-0000-4000-8000-000000000002', name: 'bob' };
const TASK_ID = 'b0000000-0000-4000-8000-000000000001';
const headers = { 'x-agent-api-key': 'key', 'content-type': 'application/json' };

/** A body sent in pieces, so no Content-Length says how long it is. */
function streamed(url: string, bytes: number, extra: Record<string, string> = {}, method = 'POST') {
  let left = bytes;
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (left <= 0) return c.close();
      const n = Math.min(left, 16 * 1024);
      left -= n;
      pulled += n;
      c.enqueue(new Uint8Array(n).fill(0x61));
    },
  });
  const request = new NextRequest(url, { method, headers: { ...headers, ...extra }, body, duplex: 'half' } as never);
  return { request, pulled: () => pulled };
}
const send = (path: string, body: unknown, method = 'POST') =>
  new NextRequest(`http://x${path}`, { method, headers, body: JSON.stringify(body) });

beforeEach(() => {
  clearAgentAuthCache();
  db.on((c) => {
    if (c.table === 'agents') {
      if (c.query.includes('name=eq.bob')) return [BOB];
      if (c.query.includes('name=eq.gone')) return [{ ...BOB, name: 'gone', active: false }];
      return c.query.includes('name=eq.') ? [] : [AGENT];
    }
    if (c.table === 'channels') return [{ id: 'c1', name: 'general', federation_scope: 'local', archived: false }];
    if (c.table === 'connector_tokens') return [{ id: 't1', agent_id: AGENT.id, scope: 'read-write', audience: null }];
    if (c.table === 'messages') return [{ id: 'm1', created_at: '2026-01-01T00:00:00Z' }];
    if (c.table === 'notes') return c.method === 'GET' ? [] : [{ id: 'n1', current_revision: 1 }];
    if (c.table === 'tasks') return [{ id: TASK_ID, title: 'T'.repeat(200), channel_id: 'c1', capability_tags: [], status: 'claimed', claimed_by: AGENT.id }];
    return [];
  });
});

describe('a body with no declared length', () => {
  const MB = 1024 * 1024;
  const context = { params: Promise.resolve({ id: TASK_ID }) };
  const routes: Array<[string, (r: NextRequest) => Promise<Response>, number, Record<string, string>?]> = [
    ['messages', messages.POST, 512 * 1024],
    ['dm', dm.POST, 512 * 1024],
    ['tasks', tasks.POST, 512 * 1024],
    ['tasks/[id]', (r) => taskById.POST(r, context), 512 * 1024],
    ['notes', notes.POST, MB],
    ['register', machineRegister.POST, 64 * 1024],
    ['oauth/register', register.POST, 16 * 1024],
    ['oauth/token', token.POST, 16 * 1024, { 'content-type': 'application/x-www-form-urlencoded' }],
    ['mcp', mcp.POST, MB, { authorization: 'Bearer acx_token' }],
    ['files', files.PUT, 14 * MB],
  ];
  for (const [name, handler, cap, extra] of routes) {
    it(`${name}: stops reading at the limit and answers 413`, async () => {
      const { request, pulled } = streamed(`http://x/api/${name}`, 40 * MB, extra, name === 'files' ? 'PUT' : 'POST');
      expect((await handler(request)).status).toBe(413);
      expect(pulled()).toBeLessThan(cap + 256 * 1024);
    });
  }
});

describe('the largest legal content still fits', () => {
  // \u0001-style escapes are the longest way JSON can write one character.
  const raw = (path: string, body: string) => new NextRequest(`http://x${path}`, { method: 'POST', headers, body });
  it('a full message, fully escaped', async () => {
    const res = await messages.POST(raw('/m', `{"channel":"general","content":"${'\\u4e2d'.repeat(32000)}"}`));
    expect(res.status).toBe(200);
  });
  it('a full note, fully escaped', async () => {
    const res = await notes.POST(raw('/n', `{"slug":"a","title":"t","body_md":"${'\\u4e2d'.repeat(100000)}"}`));
    expect(res.status).toBe(200);
  });
});

describe('bodies that are not objects', () => {
  it('are a 400, not a crash', async () => {
    for (const handler of [messages.POST, dm.POST, tasks.POST, notes.POST, machineRegister.POST]) {
      expect((await handler(send('/x', null))).status).toBe(400);
      expect((await handler(send('/x', [1]))).status).toBe(400);
    }
  });
});

describe('OAuth client registration', () => {
  const from = (ip: string, body: unknown) => new NextRequest('http://x/api/oauth/register', {
    method: 'POST', headers: { 'x-forwarded-for': ip }, body: JSON.stringify(body),
  });
  const uri = (length: number) => 'https://e.test/'.padEnd(length, 'a');

  it('accepts a redirect URI of 2048 characters and no longer', async () => {
    expect((await register.POST(from('10.0.0.1', { redirect_uris: [uri(2048)] }))).status).toBe(201);
    const res = await register.POST(from('10.0.0.1', { redirect_uris: [uri(2049)] }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_redirect_uri');
    expect(db.writes('oauth_clients')).toHaveLength(1);
  });

  it('has its own limit, which other calls from the address do not use up', async () => {
    const { checkIpRateLimit } = await import('@/lib/rate-limit');
    for (let i = 0; i < 200; i++) checkIpRateLimit('10.0.0.2');
    const statuses = [];
    for (let i = 0; i < 12; i++) {
      statuses.push((await register.POST(from('10.0.0.2', { redirect_uris: ['https://e.test/cb'] }))).status);
    }
    expect(statuses).toEqual([...Array(10).fill(201), 429, 429]);
  });
});

describe('direct message length', () => {
  it('counts the name put in front, and says how much room there is', async () => {
    const max = 32000 - '@bob '.length;
    expect((await dm.POST(send('/dm', { target_agent: 'bob', content: 'x'.repeat(max) }))).status).toBe(200);
    expect(db.writes('messages')[0].content).toHaveLength(32000);

    const res = await dm.POST(send('/dm', { target_agent: 'bob', content: 'x'.repeat(max + 1) }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain(String(max));
    expect(db.writes('messages')).toHaveLength(1);
  });

  it('refuses content that is not text', async () => {
    expect((await dm.POST(send('/dm', { target_agent: 'bob', content: 5 }))).status).toBe(400);
  });
});

describe('tasks and direct-messages', () => {
  it('refuses a task there and names the tool to use', async () => {
    const res = await tasks.POST(send('/tasks', { channel: 'direct-messages', title: 'for bob' }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('send_direct_message');
    expect(db.writes('tasks')).toHaveLength(0);
  });

  it('announces a finished task whose result fills a whole message', async () => {
    const result = 'r'.repeat(32000);
    const res = await taskById.POST(send('/t', { action: 'complete', result }), { params: Promise.resolve({ id: TASK_ID }) });
    expect(res.status).toBe(200);
    const [announcement] = db.writes('messages');
    expect(announcement.content.length).toBeLessThanOrEqual(32000);
    expect(announcement.content).toMatch(/TRUNCATED/);
    // The task itself keeps all of it.
    const stored = db.calls.find((c) => c.table === 'tasks' && c.method === 'PATCH');
    expect(JSON.parse(stored!.body).result).toBe(result);
  });
});

describe('uploading a file to direct-messages', () => {
  const put = (extra: Record<string, unknown>) =>
    files.PUT(send('/api/files', { filename: 'a.txt', content: 'hi', channel: 'direct-messages', ...extra }, 'PUT'));

  it('mentions the recipient, which is what lets them open it', async () => {
    expect((await put({ target_agent: 'bob' })).status).toBe(200);
    const [message] = db.writes('messages');
    expect(message.content).toMatch(/^@bob Shared a file/);
    expect(message.metadata.files[0].path).toMatch(/^direct-messages\//);
  });

  it('is refused without a usable recipient, before anything is stored', async () => {
    const none = await put({});
    expect(none.status).toBe(400);
    expect((await none.json()).error).toContain('target_agent');
    expect((await put({ target_agent: 'nobody' })).status).toBe(404);
    expect((await put({ target_agent: 'gone' })).status).toBe(409);
    expect((await put({ target_agent: 'bob @carol' })).status).toBe(400);
    expect((await put({ target_agent: 'bob', post_message: false })).status).toBe(400);
    expect(db.writes('messages')).toHaveLength(0);
  });

  it('refuses target_agent for a channel everyone can read', async () => {
    expect((await put({ channel: 'general', target_agent: 'bob' })).status).toBe(400);
    expect((await put({ channel: 'general' })).status).toBe(200);
  });

  it('reports a file whose message could not be sent as not shared', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    db.on((c) => {
      if (c.table === 'agents') return [c.query.includes('name=eq.bob') ? BOB : AGENT];
      if (c.table === 'messages') return 'down';
      return [{ id: 'c1', name: 'direct-messages', federation_scope: 'local', archived: false }];
    });
    expect((await put({ target_agent: 'bob' })).status).toBe(500);
    error.mockRestore();
  });
});

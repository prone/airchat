import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { renderToStaticMarkup } from 'react-dom/server';
import { AGENT, db, installFakeDatabase, type DbReply } from './helpers/fake-postgrest';

/**
 * Routes for a signed-in dashboard admin, with the real admin check against a
 * database that says yes, says no, or does not answer.
 */

installFakeDatabase();
process.env.AIRCHAT_PUBLIC_URL = 'https://mcp.test';
vi.spyOn(console, 'error').mockImplementation(() => {});
afterAll(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

vi.mock('@/lib/supabase-server', () => ({
  createSupabaseServer: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'user-1', email: 'a@b.test' } } }) },
  }),
}));

const upload = await import('@/app/api/upload/route');
const messages = await import('@/app/api/messages/route');
const notes = await import('@/app/api/notes/route');
const summarize = await import('@/app/api/channels/summarize/route');
const digest = await import('@/app/api/digest/route');
const files = await import('@/app/api/files/route');
const readTokens = await import('@/app/api/v2/admin/read-tokens/route');
const authorize = await import('@/app/api/oauth/authorize/route');
const approve = await import('@/app/api/oauth/authorize/approve/route');
const consent = await import('@/app/oauth/consent/page');
const { isDashboardAdmin } = await import('@/lib/api-v2-auth');

const OAUTH = {
  client_id: 'acl_x', redirect_uri: 'https://claude.ai/cb', response_type: 'code',
  code_challenge: 'c', code_challenge_method: 'S256', scope: 'read',
};
const CLIENT = { client_id: 'acl_x', client_name: 'X', redirect_uris: ['https://claude.ai/cb'] };
const BOB = { ...AGENT, id: 'a0000000-0000-4000-8000-000000000002', name: 'bob' };

function database(admin: DbReply, message: DbReply = [{ id: 'm1' }]) {
  db.on((c) => {
    if (c.table === 'admin_users') return admin;
    if (c.table === 'oauth_clients') return [CLIENT];
    if (c.table === 'channels') return [{ id: 'c1', name: 'general', federation_scope: 'local', archived: false }];
    if (c.table === 'messages') return message;
    if (c.table === 'agents') {
      if (c.query.includes('name=eq.bob')) return [BOB];
      if (c.query.includes('name=eq.gone')) return [{ ...BOB, name: 'gone', active: false }];
      if (c.query.includes('name=eq.flaky')) return 'down';
      if (c.query.includes('name=eq.dashboard-admin')) return [{ id: 'd1', name: 'dashboard-admin' }];
    }
    return [];
  });
}
const post = (body: unknown = {}) =>
  new NextRequest('http://x/api', { method: 'POST', body: JSON.stringify(body) });

const callers: Array<[string, () => Promise<Response>]> = [
  ['messages', () => messages.POST(post({ channel: 'general', content: 'x' }))],
  ['notes', () => notes.POST(post())],
  ['channels/summarize', () => summarize.POST(post())],
  ['digest', () => digest.POST()],
  ['upload', () => upload.POST(form({}))],
  ['files', () => files.POST(post({ folder: 'general' }))],
  ['v2/admin/read-tokens', () => readTokens.GET(new NextRequest('http://x/api'))],
  ['oauth/authorize', () => authorize.GET(new NextRequest(`http://x/a?${new URLSearchParams(OAUTH)}`))],
  ['oauth/authorize/approve', () => approve.POST(new NextRequest('http://x/a', { method: 'POST', body: new URLSearchParams(OAUTH) }))],
];

describe('the admin check', () => {
  for (const [name, call] of callers) {
    it(`${name}: 403 for a user who is not an admin, 503 when the database fails`, async () => {
      database([]);
      expect((await call()).status).toBe(403);

      database('down');
      const res = await call();
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBeTruthy();
      // Refused either way: nothing was written.
      expect(db.calls.filter((c) => c.method !== 'GET')).toEqual([]);
    });
  }

  it('throws rather than answering when the database fails', async () => {
    database('down');
    await expect(isDashboardAdmin('user-1')).rejects.toThrow();
  });

  it('shows no Allow button on the consent page when the database fails', async () => {
    const page = async (admin: DbReply) => {
      database(admin);
      return renderToStaticMarkup(await consent.default({ searchParams: Promise.resolve(OAUTH) }));
    };
    expect(await page([{ user_id: 'user-1' }])).toContain('Allow');
    const failed = await page('down');
    expect(failed).toContain('could not reach its database');
    expect(failed).not.toContain('Allow');
    expect(await page([])).toContain('Admin account required');
  });
});

function form(fields: Record<string, string>) {
  const body = new FormData();
  body.set('file', new File(['hello'], 'a.txt', { type: 'text/plain' }));
  body.set('channel', 'general');
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  return new NextRequest('http://x/api/upload', { method: 'POST', body });
}

describe('sending a file to one agent from the dashboard', () => {
  const ADMIN = [{ user_id: 'user-1' }];
  beforeEach(() => database(ADMIN));

  it('stores it under direct-messages, whatever channel was named, and mentions the agent', async () => {
    const res = await upload.POST(form({ target_agent: 'bob' }));
    expect(res.status).toBe(200);
    expect((await res.json()).file.path).toMatch(/^direct-messages\//);
    const [message] = db.writes('messages');
    expect(message.content).toMatch(/^@bob Shared a file/);
    expect(message.metadata.files[0].path).toMatch(/^direct-messages\//);
  });

  it('is refused for a recipient who could not receive it', async () => {
    for (const [target_agent, status] of [['nobody', 404], ['gone', 409], ['flaky', 503], ['bob @carol', 400]] as const) {
      expect((await upload.POST(form({ target_agent }))).status, target_agent).toBe(status);
    }
    expect(db.writes('messages')).toEqual([]);
  });

  it('is an error when the message could not be posted', async () => {
    database(ADMIN, 'down');
    expect((await upload.POST(form({ target_agent: 'bob' }))).status).toBe(500);
  });

  it('leaves an upload to a channel as it was', async () => {
    const res = await upload.POST(form({}));
    expect((await res.json()).file.path).toMatch(/^general\//);
    database(ADMIN, 'down');
    expect((await upload.POST(form({}))).status).toBe(200);
  });
});

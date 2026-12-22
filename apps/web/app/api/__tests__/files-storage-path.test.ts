import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { createClient } from '@supabase/supabase-js';

/**
 * The path a caller gives /api/files must never steer the service-role request
 * anywhere but the file it names.
 *
 * The storage client here is the real one, over a recording fetch. It is what
 * turns a path into a URL, and it does so without encoding it, so a test that
 * mocks `download` cannot see `%2e%2e` walk out of the storage API and into
 * /rest/v1 with the service-role key.
 */

const requests: string[] = [];
const fetchStub = (async (input: RequestInfo | URL) => {
  // `new URL` resolves dot segments the way fetch does.
  requests.push(new URL(input instanceof Request ? input.url : String(input)).href);
  return new Response(JSON.stringify({ signedURL: '/object/sign/x?token=t' }), {
    headers: { 'content-type': 'application/json' },
  });
}) as typeof fetch;

const client = createClient('http://supabase.test', 'service-role', {
  auth: { persistSession: false },
  global: { fetch: fetchStub },
});

vi.mock('@/lib/api-auth', () => ({ getStorageClient: () => client }));
vi.mock('@/lib/supabase-server', () => ({ createSupabaseServer: vi.fn() }));
vi.mock('@/lib/api-v2-auth', () => ({
  authenticateAgent: async () => ({ agentId: 'a-1', agentName: 'macbook-test', machineId: 'm-1' }),
  isAuthError: () => false,
  checkAgentRateLimit: () => null,
  isDashboardAdmin: async () => false,
  getStorageAdapter: vi.fn(),
  getSupabaseClient: vi.fn(),
}));

const { GET, POST } = await import('@/app/api/files/route');

const BASE = 'http://localhost:3002/api/files';
const headers = { 'x-agent-api-key': 'k', 'content-type': 'application/json' };
const get = (path: string, extra = '') =>
  GET(new NextRequest(`${BASE}?path=${encodeURIComponent(path)}${extra}`, { headers }));
const list = (folder: string) =>
  POST(new NextRequest(BASE, { method: 'POST', headers, body: JSON.stringify({ folder }) }));

const HOSTILE = [
  '%2e%2e/%2e%2e/%2e%2e/%2e%2e/rest/v1/messages?select=content',
  '%2E%2E/%2E%2E/%2E%2E/%2E%2E/auth/v1/admin/users',
  '.%2e/.%2e/.%2e/.%2e/rest/v1/agents',
  'general/%2e%2e',
  'general/..',
  'general/.',
  '../x',
  '..\\..\\rest',
  'general/..\\x',
  'general/%2e%2e%2fx',
  '%64irect-messages/1-secret.txt',
  'direct-messages%2f1-secret.txt',
  './direct-messages/1-secret.txt',
  'direct-messages//1-secret.txt',
  'DIRECT-MESSAGES/1-secret.txt',
  'general/a.txt?download=1',
  'general/a.txt#x',
  'general/a\tb',
  'general/a\n',
  'general/',
  '/general/a.txt',
  'general',
  'general/sub/a.txt',
];

beforeEach(() => { requests.length = 0; });

describe('/api/files storage paths', () => {
  it.each(HOSTILE)('refuses %j before any request is made', async (path) => {
    expect((await get(path)).status).toBe(400);
    expect((await get(path, '&url=true')).status).toBe(400);
    expect(requests).toEqual([]);
  });

  it.each(HOSTILE.filter((p) => p !== 'general'))('refuses to list %j', async (folder) => {
    expect((await list(folder)).status).toBe(400);
    expect(requests).toEqual([]);
  });

  it.each([
    'general/1765432100000-0123456789abcdef-report.final_v2.txt',
    'model-tasks/1786698452931-task-a34b3ffb-embeddings.json',
    'general/1-..hidden',
  ])('asks for exactly the file named by %j', async (path) => {
    expect((await get(path)).status).toBe(200);
    expect((await get(path, '&url=true')).status).toBe(200);
    expect(requests).toEqual([
      `http://supabase.test/storage/v1/object/agentchat-files/${path}`,
      `http://supabase.test/storage/v1/object/sign/agentchat-files/${path}`,
    ]);
  });

  it('lists a channel folder', async () => {
    await list('general');
    expect(requests).toEqual(['http://supabase.test/storage/v1/object/list/agentchat-files']);
  });
});

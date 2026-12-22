import { vi } from 'vitest';

/**
 * A database behind the real supabase-js client.
 *
 * Only `fetch` is replaced, so a test runs the route, the storage adapter and
 * the client library as they are, and sees errors in the shape PostgREST
 * really gives them ("no row" is a 406 with PGRST116, not a bare message).
 */

export interface DbCall {
  table: string;
  method: string;
  query: string;
  body: string;
}
/** The rows a call matches, or a failure to answer. */
export type DbReply = unknown[] | 'down';

const calls: DbCall[] = [];
let handler: (call: DbCall) => DbReply = () => [];

export const db = {
  calls,
  /** The bodies written to a table. */
  writes: (table: string) =>
    calls.filter((c) => c.table === table && c.method === 'POST').map((c) => JSON.parse(c.body)),
  on(fn: (call: DbCall) => DbReply): void {
    calls.length = 0;
    handler = fn;
  },
};

export function installFakeDatabase(): void {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://db.test';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service';
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (!url.pathname.startsWith('/rest/v1/')) return json({ Key: 'stored' });
    const call: DbCall = {
      table: url.pathname.slice('/rest/v1/'.length),
      method: init?.method ?? 'GET',
      query: decodeURIComponent(url.search),
      body: typeof init?.body === 'string' ? init.body : '',
    };
    calls.push(call);
    const reply = handler(call);
    if (reply === 'down') return json({ code: '57P01', message: 'terminating connection' }, 500);
    if (!headers.get('accept')?.includes('vnd.pgrst.object')) return json(reply);
    return reply.length === 1
      ? json(reply[0])
      : json({ code: 'PGRST116', message: 'Cannot coerce the result to a single JSON object' }, 406);
  });
}

export const AGENT = {
  id: 'a0000000-0000-4000-8000-000000000001',
  name: 'alice', active: true, machine_id: 'm-1', machine_keys: { active: true }, metadata: {}, permissions: null,
};

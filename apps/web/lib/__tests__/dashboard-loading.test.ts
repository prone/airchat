import { afterEach, describe, expect, it, vi } from 'vitest';
import { callApi, firstError, queryError } from '@/lib/load-error';
import { fetchAll, ROW_LIMIT } from '@/lib/fetch-all';
import { interpretHealth } from '@/lib/db-health';
import { grantAdminSql, resolveAccess } from '@/lib/dashboard-access';

afterEach(() => vi.unstubAllGlobals());

describe('a failed load is told apart from an empty one', () => {
  it('reports no error for an empty result', () => {
    expect(queryError({ error: null })).toBeNull();
    expect(firstError({ error: null }, { error: null })).toBeNull();
  });

  it('reports the first failure, and still reports one without a message', () => {
    expect(firstError({ error: null }, { error: { message: 'down' } }, { error: { message: 'later' } })).toBe('down');
    expect(queryError({ error: { message: '' } })).toBe('the server gave no reason');
  });
});

describe('callApi', () => {
  it('returns the server\'s reason', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ error: 'Forbidden' }, { status: 403 }));
    expect(await callApi('/x')).toEqual({ data: null, error: 'Forbidden' });
  });

  it('survives an HTML error page and a dead network', async () => {
    vi.stubGlobal('fetch', async () => new Response('<html>', { status: 502 }));
    expect((await callApi('/x')).error).toBe('The server answered HTTP 502.');
    vi.stubGlobal('fetch', async () => { throw new TypeError('Failed to fetch'); });
    expect((await callApi('/x')).error).toBe('Could not reach the AirChat server.');
  });

  it('treats an unreadable 200 as a failure', async () => {
    vi.stubGlobal('fetch', async () => new Response('<html>', { status: 200 }));
    expect((await callApi('/x')).error).not.toBeNull();
  });
});

describe('fetchAll', () => {
  const table = (size: number) => (from: number, to: number) =>
    Promise.resolve({ data: Array.from({ length: Math.max(0, Math.min(size, to + 1) - from) }, (_, i) => from + i), error: null });

  it.each([0, 1, ROW_LIMIT, ROW_LIMIT + 1, 2 * ROW_LIMIT + 400])('returns all %i rows once each', async (size) => {
    const { data, error } = await fetchAll<number>(table(size));
    expect(error).toBeNull();
    expect(new Set(data).size).toBe(size);
    expect(data).toHaveLength(size);
  });

  it('gives an error, not a partial list, when a later page fails or the cap is hit', async () => {
    const failing = (from: number, to: number) =>
      from === 0 ? table(5000)(from, to) : Promise.resolve({ data: null, error: { message: 'timeout' } });
    expect(await fetchAll(failing)).toEqual({ data: [], error: { message: 'timeout' } });
    expect((await fetchAll(table(5000), 2000)).error?.message).toMatch(/more than 2,000 rows/);
  });
});

describe('interpretHealth', () => {
  it('follows the /api/health contract', () => {
    expect(interpretHealth(200, { status: 'ok', database: 'ok' })).toBe('ok');
    expect(interpretHealth(503, { status: 'degraded', database: 'unreachable' })).toBe('unreachable');
  });

  it('claims nothing when the route is missing or a proxy answers', () => {
    expect(interpretHealth(404, null)).toBe('unknown');
    expect(interpretHealth(503, null)).toBe('unknown');
  });
});

describe('resolveAccess', () => {
  it('separates not an admin from could not tell', async () => {
    expect(await resolveAccess(Promise.resolve({ data: { user_id: 'u' }, error: null }))).toBe('admin');
    expect(await resolveAccess(Promise.resolve({ data: null, error: null }))).toBe('not-admin');
    expect(await resolveAccess(Promise.resolve({ data: null, error: { message: 'down' } }))).toBe('unknown');
    expect(await resolveAccess(Promise.reject(new Error('network')))).toBe('unknown');
    expect(await resolveAccess(new Promise(() => {}), 5)).toBe('unknown');
  });

  it('puts only a UUID into the SQL shown', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    expect(grantAdminSql(id)).toContain(`values ('${id}')`);
    expect(grantAdminSql("x'); drop table agents; --")).not.toContain('drop');
  });
});

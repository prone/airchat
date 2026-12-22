import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { db, installFakeDatabase } from './helpers/fake-postgrest';

beforeEach(() => { vi.resetModules(); installFakeDatabase(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const load = async () => (await import('@/app/api/health/route')).GET;

describe('GET /api/health', () => {
  it('says ok when the database answers, and nothing else', async () => {
    db.on(() => []);
    const res = await (await load())();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok', database: 'ok' });
  });

  it('says degraded when the database fails', async () => {
    db.on(() => 'down');
    const res = await (await load())();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: 'degraded', database: 'unreachable' });
  });

  it('says degraded when the server has no database configured', async () => {
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    expect((await (await load())()).status).toBe(503);
  });

  it('gives up after about three seconds on a database that never answers', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', () => new Promise(() => {}));
    const pending = (await load())();
    await vi.advanceTimersByTimeAsync(3100);
    expect((await pending).status).toBe(503);
  });

  it('asks the database once however many callers there are, and again later', async () => {
    db.on(() => []);
    const GET = await load();
    await Promise.all(Array.from({ length: 20 }, () => GET()));
    await GET();
    expect(db.calls).toHaveLength(1);
    vi.useFakeTimers({ now: Date.now() + 10_000, toFake: ['Date'] });
    await GET();
    expect(db.calls).toHaveLength(2);
  });
});

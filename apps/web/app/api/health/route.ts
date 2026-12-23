import { NextResponse } from 'next/server';
import { getSupabaseClient } from '@/lib/api-v2-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const QUERY_TIMEOUT_MS = 3000;
/**
 * How long one answer is reused. Anyone who can reach the server may call
 * this, so callers share one query per five seconds however often they ask.
 */
const RESULT_TTL_MS = 5000;

let last: { reachable: boolean; at: number } | null = null;
let running: Promise<boolean> | null = null;

/** Whether the database answers one small read within the time limit. */
async function queryDatabase(): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abort = new AbortController();
  try {
    const answered = Promise.resolve(
      getSupabaseClient().from('agents').select('id').limit(1).abortSignal(abort.signal),
    ).then(({ error }) => !error, () => false);
    // Raced as well as aborted: the client may retry a failed read, and the
    // caller must have an answer in time whatever it does.
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => { resolve(false); abort.abort(); }, QUERY_TIMEOUT_MS);
    });
    return await Promise.race([answered, timedOut]);
  } catch {
    return false; // not configured
  } finally {
    clearTimeout(timer);
  }
}

async function databaseReachable(): Promise<boolean> {
  if (last && Date.now() - last.at < RESULT_TTL_MS) return last.reachable;
  running ??= queryDatabase()
    .then((reachable) => {
      last = { reachable, at: Date.now() };
      return reachable;
    })
    .finally(() => { running = null; });
  return running;
}

// GET /api/health — for a container health check or an uptime monitor.
// No authentication, so it says nothing beyond up or down.
export async function GET() {
  const ok = await databaseReachable();
  return NextResponse.json(
    ok ? { status: 'ok', database: 'ok' } : { status: 'degraded', database: 'unreachable' },
    { status: ok ? 200 : 503, headers: { 'Cache-Control': 'no-store' } },
  );
}

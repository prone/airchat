/**
 * Reading GET /api/health from the browser.
 *
 *   200 {"status":"ok","database":"ok"}
 *   503 {"status":"degraded","database":"unreachable"}
 *
 * Anything else (an older server without the route, a proxy's own error page)
 * is 'unknown': it says nothing about the database, so nothing is claimed.
 */
export type DbHealth = 'ok' | 'unreachable' | 'unknown';

export function interpretHealth(status: number, body: unknown): DbHealth {
  const database = (body as { database?: unknown } | null)?.database;
  if (status === 200 && database === 'ok') return 'ok';
  if (database === 'unreachable') return 'unreachable';
  return 'unknown';
}

export async function checkHealth(): Promise<DbHealth> {
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    return interpretHealth(res.status, await res.json().catch(() => null));
  } catch {
    return 'unknown';
  }
}

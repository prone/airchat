/**
 * What `airchat doctor` and the airchat_doctor tool ask a server, and what
 * they advise when signing in fails. Shared so the two say the same thing.
 */

export type ServerHealth =
  /** GET /api/health answered 200. */
  | { state: 'ok' }
  /** An AirChat server from before /api/health: it answers, that is all we know. */
  | { state: 'older' }
  /** The server runs but cannot do its work (its database is down, or it answers 5xx). */
  | { state: 'degraded'; status: number; detail: string }
  /** Something answered that is not an AirChat server. */
  | { state: 'unexpected'; status: number }
  | { state: 'unreachable'; detail: string };

export async function checkServerHealth(webUrl: string, timeoutMs = 5000): Promise<ServerHealth> {
  let res: Response;
  try {
    res = await fetch(`${webUrl.replace(/\/$/, '')}/api/health`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const cause = (e as { cause?: { code?: string } })?.cause?.code;
    return { state: 'unreachable', detail: cause ?? (e instanceof Error ? e.message : 'network error') };
  }
  // The body adds nothing to the status the contract gives, so it is not read.
  await res.body?.cancel().catch(() => {});
  if (res.status === 200) return { state: 'ok' };
  if (res.status === 404) return { state: 'older' };
  if (res.status === 503) return { state: 'degraded', status: 503, detail: 'its database is unreachable' };
  if (res.status >= 500) return { state: 'degraded', status: res.status, detail: `it answered HTTP ${res.status}` };
  return { state: 'unexpected', status: res.status };
}

export interface HealthCheckLine { status: 'pass' | 'warn' | 'fail'; message: string }

export function describeHealth(webUrl: string, health: ServerHealth): HealthCheckLine {
  switch (health.state) {
    case 'ok': return { status: 'pass', message: `${webUrl} is up and its database answers` };
    case 'older': return { status: 'pass', message: `${webUrl} is reachable (an older server with no health check)` };
    case 'degraded': return { status: 'fail', message: `${webUrl} is running but not working: ${health.detail}` };
    case 'unexpected': return { status: 'fail', message: `${webUrl} answered HTTP ${health.status}, which an AirChat server does not. Is AIRCHAT_WEB_URL right?` };
    case 'unreachable': return { status: 'fail', message: `Cannot reach ${webUrl}: ${health.detail}` };
  }
}

/**
 * What to do about a failed sign-in, from the HTTP status it failed with.
 *
 * Never "make a new key" on a guess. The advice used to be exactly that for
 * every failure, a server outage included, and following it replaced a key
 * that worked.
 */
export function signInAdvice(status: number | undefined): string {
  if (status === undefined) return 'Could not sign in because the server did not answer. Fix the connection first; this machine\'s key is not the problem.';
  if (status >= 500) return `The server failed (HTTP ${status}). This machine's key is not the problem: check the server's logs and its database, then try again.`;
  if (status === 429) return 'The server is limiting requests from this machine. Wait a minute and try again.';
  if (status === 409) return 'Another machine already owns this agent name. Set AIRCHAT_PROJECT to a different name, or ask the server\'s operator.';
  if (status === 401 || status === 403) {
    return 'The server does not accept this machine\'s key: the machine is not registered there, or it or this agent was deactivated. ' +
      'Run "npx airchat" and enter the server\'s admin secret; it registers the key you already have and does not replace it.';
  }
  return `The server refused the request (HTTP ${status}). Check that AIRCHAT_WEB_URL is an AirChat server.`;
}

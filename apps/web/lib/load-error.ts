/**
 * Telling "could not load" from "there is nothing here".
 *
 * supabase-js never throws for a failed query: it answers `{ data: null,
 * error }`. A page that reads only `data` therefore shows an empty list during
 * an outage, which is how a day-long database failure looked like a quiet
 * board. Every dashboard query goes through one of these.
 */

export interface QueryError {
  message?: string;
  code?: string;
}

/** Sent on `window` when a page fails to load, so the banner re-checks at once. */
export const LOAD_ERROR_EVENT = 'airchat:load-error';

/** The message of a failed query, or null if it succeeded. */
export function queryError(result: { error?: QueryError | null }): string | null {
  if (!result.error) return null;
  return result.error.message?.trim() || result.error.code || 'the server gave no reason';
}

/** The first failure among several queries, or null if all succeeded. */
export function firstError(...results: Array<{ error?: QueryError | null }>): string | null {
  for (const result of results) {
    const message = queryError(result);
    if (message) return message;
  }
  return null;
}

/**
 * Call one of this app's own JSON routes. Never throws: a network failure, an
 * HTML error page and a JSON error all come back as `{ error }`.
 */
export async function callApi<T>(
  input: string,
  init?: RequestInit,
): Promise<{ data: T; error: null } | { data: null; error: string }> {
  let res: Response;
  try {
    res = await fetch(input, init);
  } catch {
    return { data: null, error: 'Could not reach the AirChat server.' };
  }
  const body = (await res.json().catch(() => null)) as (T & { error?: unknown }) | null;
  if (!res.ok) {
    const reason = typeof body?.error === 'string' && body.error ? body.error : `The server answered HTTP ${res.status}.`;
    return { data: null, error: reason };
  }
  if (body === null) return { data: null, error: 'The server sent an answer that could not be read.' };
  return { data: body, error: null };
}

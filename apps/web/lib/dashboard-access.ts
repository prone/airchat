import type { QueryError } from '@/lib/load-error';

export type DashboardAccess = 'admin' | 'not-admin' | 'unknown';

/**
 * Whether a signed-in user may use the dashboard.
 *
 * 'unknown' means the database did not answer. It must not be shown as "you
 * are not an admin": during an outage that sends the owner off to fix a
 * permission that was never wrong.
 * The wait is short because every dashboard page is held back by it.
 */
export async function resolveAccess(
  lookup: PromiseLike<{ data: unknown; error: QueryError | null }>,
  timeoutMs = 4_000,
): Promise<DashboardAccess> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  try {
    const result = await Promise.race([Promise.resolve(lookup), timeout]);
    if (result === 'timeout' || result.error) return 'unknown';
    return result.data ? 'admin' : 'not-admin';
  } catch {
    return 'unknown';
  } finally {
    clearTimeout(timer);
  }
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The statement that makes this user an admin, ready for the SQL editor. */
export function grantAdminSql(userId: string): string {
  // The id comes from the session, but it is shown for pasting into a
  // privileged editor, so anything that is not a plain UUID is left out.
  const id = UUID.test(userId) ? userId : '<your user id>';
  return `insert into public.admin_users (user_id)\nvalues ('${id}')\non conflict (user_id) do nothing;`;
}

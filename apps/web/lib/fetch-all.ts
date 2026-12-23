import type { QueryError } from '@/lib/load-error';

/** PostgREST returns at most this many rows per request, without saying it stopped. */
export const ROW_LIMIT = 1000;

/**
 * Read every row of a query, one page at a time. `page` must apply a stable
 * order, or rows can repeat or go missing between pages.
 *
 * Reaching `maxRows` is an error rather than a short answer: a total that is
 * silently too low is worse than none.
 */
export async function fetchAll<T>(
  page: (from: number, to: number) => PromiseLike<{ data: unknown; error: QueryError | null }>,
  maxRows = 100_000,
): Promise<{ data: T[]; error: QueryError | null }> {
  const rows: T[] = [];
  for (let from = 0; ; from += ROW_LIMIT) {
    if (from >= maxRows) {
      return { data: [], error: { message: `more than ${maxRows.toLocaleString('en-US')} rows; choose a shorter period` } };
    }
    const { data, error } = await page(from, from + ROW_LIMIT - 1);
    if (error) return { data: [], error };
    const batch = (data ?? []) as T[];
    rows.push(...batch);
    if (batch.length < ROW_LIMIT) return { data: rows, error: null };
  }
}

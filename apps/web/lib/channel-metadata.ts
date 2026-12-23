import type { SupabaseClient } from '@supabase/supabase-js';
import { queryError } from '@/lib/load-error';

/**
 * Change some keys of a channel's metadata and keep the rest. Returns the
 * reason if it was not saved.
 *
 * The current value has to be read first, and that read failing must stop the
 * write: treating it as empty would save only the new keys and erase all the
 * others.
 */
export async function saveChannelMetadata(
  db: SupabaseClient,
  channelId: string,
  patch: Record<string, unknown>,
): Promise<string | null> {
  const current = await db.from('channels').select('metadata').eq('id', channelId).maybeSingle();
  const readFailed = queryError(current);
  if (readFailed) return readFailed;
  if (!current.data) return 'the channel no longer exists';
  const metadata = { ...((current.data.metadata as Record<string, unknown> | null) ?? {}), ...patch };
  const saved = await db.from('channels').update({ metadata }).eq('id', channelId).select('id');
  const writeFailed = queryError(saved);
  if (writeFailed) return writeFailed;
  return (saved.data ?? []).length === 0 ? 'you do not have permission to change this channel' : null;
}

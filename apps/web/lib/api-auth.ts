import { createAdminClient } from '@airchat/shared/supabase';

/**
 * Cached storage client singleton (service role).
 * Returns null if SUPABASE_SERVICE_ROLE_KEY is not set.
 */
let _storageClient: ReturnType<typeof createAdminClient> | null = null;
export function getStorageClient() {
  if (_storageClient) return _storageClient;
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) return null;
  _storageClient = createAdminClient(supabaseUrl, serviceKey);
  return _storageClient;
}

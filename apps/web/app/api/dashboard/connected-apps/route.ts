import { NextRequest } from 'next/server';
import { getSupabaseClient } from '@/lib/api-v2-auth';
import { UUID_RE } from '@/lib/api-v1-validation';
import { toConnectedApps, type ConnectorTokenRow, type RefreshTokenRow } from '@/lib/connected-apps';
import { databaseFailure, dashboardError, dashboardJson, requireDashboardAdmin } from '../_lib/guard';

export const dynamic = 'force-dynamic';

const MAX_CONNECTIONS = 200;

// GET /api/dashboard/connected-apps: the live connector tokens, newest first.
// Hashes are never selected.
export async function GET(request: NextRequest) {
  const denied = await requireDashboardAdmin(request);
  if (denied) return denied;

  const db = getSupabaseClient();
  const { data: tokens, error } = await db
    .from('connector_tokens')
    .select('id, name, scope, client_id, created_at, expires_at, last_used_at, agents:agent_id(name)')
    .is('revoked_at', null)
    .order('created_at', { ascending: false })
    .limit(MAX_CONNECTIONS);
  if (error) return databaseFailure('connector token list', error);

  const rows = (tokens ?? []) as unknown as ConnectorTokenRow[];
  if (rows.length === 0) return dashboardJson({ apps: [], truncated: false });

  const clientIds = [...new Set(rows.map((r) => r.client_id).filter((id): id is string => id !== null))];
  const [refresh, clients] = await Promise.all([
    db.from('oauth_refresh_tokens')
      .select('access_token_id, expires_at')
      .in('access_token_id', rows.map((r) => r.id))
      .is('consumed_at', null)
      .is('revoked_at', null),
    db.from('oauth_clients').select('client_id, client_name').in('client_id', clientIds),
  ]);
  if (refresh.error) return databaseFailure('refresh token list', refresh.error);
  if (clients.error) return databaseFailure('OAuth client list', clients.error);

  const names = new Map(
    ((clients.data ?? []) as Array<{ client_id: string; client_name: string | null }>).map((c) => [c.client_id, c.client_name]),
  );
  return dashboardJson({
    apps: toConnectedApps(rows, (refresh.data ?? []) as RefreshTokenRow[], names, Date.now()),
    truncated: rows.length === MAX_CONNECTIONS,
  });
}

// DELETE /api/dashboard/connected-apps?id=<token id>: end one connection.
//
// Same write as `issue-connector-token.ts --revoke`: revoking the access token
// ends the grant, because the token endpoint refuses to refresh a grant whose
// access token was revoked. The page may be a few minutes old, though, and a
// refresh replaces the access token, so the id shown can already have been
// superseded. Every token descending from the same consent is therefore
// revoked as well; otherwise the app would carry on with the newer one while
// this page said it was disconnected.
export async function DELETE(request: NextRequest) {
  const denied = await requireDashboardAdmin(request);
  if (denied) return denied;
  const id = request.nextUrl.searchParams.get('id') ?? '';
  if (!UUID_RE.test(id)) return dashboardError('id must be a UUID', 400);

  const db = getSupabaseClient();
  const stamp = new Date().toISOString();

  const { data: revoked, error } = await db
    .from('connector_tokens')
    .update({ revoked_at: stamp })
    .eq('id', id)
    .is('revoked_at', null)
    .select('id');
  if (error) return databaseFailure('connector token revoke', error);

  const { data: grants, error: grantError } = await db
    .from('oauth_refresh_tokens')
    .select('family_id')
    .eq('access_token_id', id);
  if (grantError) return databaseFailure('grant lookup', grantError);
  const families = [...new Set(((grants ?? []) as Array<{ family_id: string }>).map((g) => g.family_id))];

  if (families.length === 0) {
    if ((revoked ?? []).length === 0) return dashboardError('No such active connection. It may already be revoked.', 404);
    return dashboardJson({ revoked: true });
  }

  // Refresh tokens first, so nothing new can be issued while the access
  // tokens are being ended.
  const { error: refreshError } = await db
    .from('oauth_refresh_tokens')
    .update({ revoked_at: stamp })
    .in('family_id', families)
    .is('revoked_at', null);
  if (refreshError) return databaseFailure('refresh token revoke', refreshError);

  const { data: members, error: memberError } = await db
    .from('oauth_refresh_tokens')
    .select('access_token_id')
    .in('family_id', families)
    .not('access_token_id', 'is', null)
    .order('created_at', { ascending: false })
    .limit(100);
  if (memberError) return databaseFailure('grant members lookup', memberError);
  const { error: accessError } = await db
    .from('connector_tokens')
    .update({ revoked_at: stamp })
    .in('id', ((members ?? []) as Array<{ access_token_id: string }>).map((m) => m.access_token_id))
    .is('revoked_at', null);
  if (accessError) return databaseFailure('access token revoke', accessError);

  return dashboardJson({ revoked: true });
}

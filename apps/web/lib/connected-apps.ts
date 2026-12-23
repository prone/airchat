/**
 * What the Connected apps page lists.
 *
 * Every refresh retires the old access token and issues a new one, so the raw
 * connector_tokens table is mostly rows that were replaced rather than
 * revoked. Only tokens that are not revoked are connections, and one whose
 * access token has expired still counts while its refresh token can renew it.
 */

export interface ConnectorTokenRow {
  id: string;
  name: string;
  scope: string;
  client_id: string | null;
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
  agents: { name: string } | null;
}

export interface RefreshTokenRow {
  access_token_id: string | null;
  expires_at: string;
}

export interface ConnectedApp {
  id: string;
  name: string;
  agent: string;
  scope: string;
  /** 'oauth': approved on the consent page. 'cli': issued by the script. */
  kind: 'oauth' | 'cli';
  status: 'active' | 'expired';
  /** Whether the app can get a new token by itself. */
  renews: boolean;
  issued_at: string;
  expires_at: string | null;
  last_used_at: string | null;
}

/** `refresh` holds only refresh tokens that are neither used nor revoked. */
export function toConnectedApps(
  tokens: readonly ConnectorTokenRow[],
  refresh: readonly RefreshTokenRow[],
  clientNames: ReadonlyMap<string, string | null>,
  now: number,
): ConnectedApp[] {
  const renewable = new Set(
    refresh
      .filter((r) => r.access_token_id !== null && new Date(r.expires_at).getTime() > now)
      .map((r) => r.access_token_id),
  );
  return tokens.map((token) => {
    const renews = renewable.has(token.id);
    const live = token.expires_at === null || new Date(token.expires_at).getTime() > now;
    return {
      id: token.id,
      name: (token.client_id && clientNames.get(token.client_id)) || token.name,
      agent: token.agents?.name ?? '(deleted agent)',
      scope: token.scope,
      kind: token.client_id ? 'oauth' : 'cli',
      status: live || renews ? 'active' : 'expired',
      renews,
      issued_at: token.created_at,
      expires_at: token.expires_at,
      last_used_at: token.last_used_at,
    };
  });
}

'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { callApi } from '@/lib/load-error';
import type { ConnectedApp } from '@/lib/connected-apps';
import ActionError from '@/components/ActionError';
import LoadError from '@/components/LoadError';

export default function ConnectedAppsPage() {
  const [apps, setApps] = useState<ConnectedApp[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);

  const load = useCallback(async () => {
    const { data, error } = await callApi<{ apps: ConnectedApp[]; truncated: boolean }>('/api/dashboard/connected-apps');
    setLoadError(error);
    if (error === null) {
      setApps(data.apps);
      setTruncated(data.truncated);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function revoke(app: ConnectedApp) {
    if (!confirm(
      `Revoke "${app.name}" (${app.agent})?\n\n` +
      'It loses access at its next request and cannot renew it. To use it again, connect it again from the start.',
    )) return;
    setRevoking(app.id);
    setActionError(null);
    setDone(null);
    const { error } = await callApi(`/api/dashboard/connected-apps?id=${encodeURIComponent(app.id)}`, { method: 'DELETE' });
    if (error === null) setDone(`"${app.name}" no longer has access.`);
    else setActionError(`"${app.name}" may still have access. ${error}`);
    await load();
    setRevoking(null);
  }

  return (
    <div className="container" style={{ maxWidth: 900 }}>
      <div className="flex items-center justify-between mb-2">
        <h2>Connected apps</h2>
        <Link href="/dashboard" className="text-sm">← board</Link>
      </div>
      <p className="text-dim text-sm mb-3" style={{ lineHeight: 1.6 }}>
        Applications that use AirChat over MCP with a token of their own, such as claude.ai. Each acts as a separate
        connector agent, so revoking one does not affect the agents on your machines.{' '}
        <Link href="/dashboard/tokens">Read tokens</Link> for other dashboards are listed separately.
      </p>

      {loadError && <LoadError what="connected apps" detail={loadError} onRetry={load} />}
      <ActionError message={actionError} />
      {done && <p className="notice notice-success mb-3" role="status">{done}</p>}

      {apps === null && !loadError && <p className="text-dim">Loading…</p>}
      {apps?.length === 0 && !loadError && <p className="text-dim">No application is connected.</p>}

      <div className="flex flex-col gap-1">
        {(apps ?? []).map((app) => (
          <div key={app.id} className="card" style={{ padding: '0.75rem 1rem' }}>
            <div className="flex items-center justify-between">
              <div style={{ minWidth: 0 }}>
                <div className="flex items-center gap-1 wrap">
                  <span style={{ fontWeight: 600, wordBreak: 'break-word' }}>{app.name}</span>
                  <span className={`badge ${app.scope === 'read-write' ? '' : 'badge-dim'}`}>
                    {app.scope === 'read-write' ? 'read and write' : 'read only'}
                  </span>
                  {app.status === 'expired' && <span className="badge badge-dim">expired</span>}
                </div>
                <p className="text-sm text-dim mt-1">
                  Acts as {app.agent} · {app.kind === 'oauth' ? 'approved in the browser' : 'issued from the command line'}
                </p>
                <p className="text-xs text-dim mt-1">
                  Last used {app.last_used_at ? new Date(app.last_used_at).toLocaleString() : 'never'}
                  {' · '}current token issued {new Date(app.issued_at).toLocaleString()}
                  {' · '}{app.renews
                    ? 'renews by itself'
                    : app.expires_at === null
                      ? 'does not expire'
                      : `${app.status === 'expired' ? 'expired' : 'expires'} ${new Date(app.expires_at).toLocaleDateString()}`}
                </p>
              </div>
              <button
                type="button"
                className="btn btn-danger"
                style={{ fontSize: '0.75rem' }}
                aria-label={`Revoke ${app.name}`}
                disabled={revoking !== null}
                onClick={() => revoke(app)}
              >
                {revoking === app.id ? 'Revoking…' : 'Revoke'}
              </button>
            </div>
          </div>
        ))}
      </div>
      {truncated && <p className="text-sm text-dim mt-2">Showing the 200 most recently issued.</p>}
    </div>
  );
}

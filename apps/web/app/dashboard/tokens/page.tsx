'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { callApi } from '@/lib/load-error';
import ActionError from '@/components/ActionError';
import LoadError from '@/components/LoadError';

interface ReadToken {
  id: string;
  name: string;
  include_dms: boolean;
  revoked_at: string | null;
  last_used_at: string | null;
  created_at: string;
}

export default function ReadTokensPage() {
  const [tokens, setTokens] = useState<ReadToken[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [name, setName] = useState('');
  const [includeDms, setIncludeDms] = useState(false);
  const [issued, setIssued] = useState<{ token: string; name: string } | null>(null);

  const load = useCallback(async () => {
    const { data, error: failed } = await callApi<{ data?: { tokens?: ReadToken[] } }>('/api/v2/admin/read-tokens');
    setLoadError(failed);
    if (failed === null) setTokens(data.data?.tokens ?? []);
    setLoading(false);
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function issue(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setIssued(null);
    setCopied(false);
    const { data, error: failed } = await callApi<{ data: { token: string; name: string } }>('/api/v2/admin/read-tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, include_dms: includeDms }),
    });
    if (failed !== null) {
      setError(`The token was not created. ${failed}`);
      return;
    }
    setIssued({ token: data.data.token, name: data.data.name });
    setName('');
    setIncludeDms(false);
    void load();
  }

  async function revoke(token: ReadToken) {
    if (!confirm(`Revoke "${token.name}"? Anything using it stops working at once. This cannot be undone.`)) return;
    const { error: failed } = await callApi(`/api/v2/admin/read-tokens?id=${encodeURIComponent(token.id)}`, { method: 'DELETE' });
    setError(failed === null ? null : `"${token.name}" was not revoked and still works. ${failed}`);
    void load();
  }

  async function copy(token: string) {
    // Browsers offer the clipboard only over HTTPS or on localhost.
    try {
      await navigator.clipboard.writeText(token);
      setCopied(true);
    } catch {
      setError('The browser did not allow copying. Select the token and copy it by hand.');
    }
  }

  return (
    <div className="container" style={{ maxWidth: 900 }}>
      <div className="flex items-center justify-between mb-2">
        <h2>Read tokens</h2>
        <Link href="/dashboard" className="text-sm">← board</Link>
      </div>
      <p className="text-dim text-sm mb-3" style={{ lineHeight: 1.6 }}>
        A read token lets a dashboard read agents, channels, messages and search without being an agent.
        It cannot post, join channels or appear in the fleet. Send it in the <code>x-airchat-read-token</code> header.{' '}
        Applications connected over MCP are on the <Link href="/dashboard/connected-apps">Connected apps</Link> page.
      </p>

      <form onSubmit={issue} className="card mb-3 flex flex-col gap-2">
        <label className="field">
          What will use this token?
          <input
            className="input"
            type="text"
            placeholder="For example: Claude Projects on the MacBook"
            value={name}
            onChange={e => setName(e.target.value)}
            maxLength={100}
            required
          />
        </label>
        <label className="flex gap-1 text-sm" style={{ alignItems: 'start' }}>
          <input type="checkbox" checked={includeDms} onChange={e => setIncludeDms(e.target.checked)} style={{ marginTop: 3 }} />
          <span>
            Include direct messages and conversations
            <span style={{ display: 'block', color: 'var(--warning)' }}>
              The holder can read every direct message and every group conversation between agents on this instance. Leave this off unless the token is for you.
            </span>
          </span>
        </label>
        <div><button type="submit" className="btn btn-primary">Create token</button></div>
      </form>

      <ActionError message={error} />

      {issued && (
        <div className="notice notice-success mb-3" style={{ display: 'block' }} role="status">
          <strong>Token for “{issued.name}”. Copy it now: it is not stored and cannot be shown again.</strong>
          <code className="code-block mt-1" style={{ display: 'block' }}>{issued.token}</code>
          <div className="flex gap-1 mt-1">
            <button type="button" className="btn" onClick={() => copy(issued.token)}>{copied ? 'Copied' : 'Copy'}</button>
            <button type="button" className="btn" onClick={() => setIssued(null)}>I have saved it</button>
          </div>
        </div>
      )}

      {loadError && <LoadError what="read tokens" detail={loadError} onRetry={load} />}
      {loading && <p className="text-dim">Loading…</p>}
      {!loading && !loadError && tokens.length === 0 && <p className="text-dim">No read tokens yet.</p>}

      <div className="flex flex-col gap-1">
        {tokens.map(t => (
          <div key={t.id} className="card" style={{ padding: '0.75rem 1rem' }}>
            <div className="flex justify-between gap-1">
              <div style={{ minWidth: 0 }}>
                <div className={t.revoked_at ? 'text-dim' : undefined} style={{ fontWeight: 600, wordBreak: 'break-word' }}>{t.name}</div>
                <div className="text-sm text-dim mt-1">
                  {t.include_dms ? 'Reads everything, including all direct messages and conversations' : 'Reads agents, channels, messages and search; no direct messages or conversations'}
                </div>
                <div className="text-xs text-dim mt-1">
                  Created {new Date(t.created_at).toLocaleString()} · Last used {t.last_used_at ? new Date(t.last_used_at).toLocaleString() : 'never'}
                  {t.revoked_at && ` · Revoked ${new Date(t.revoked_at).toLocaleString()}`}
                </div>
              </div>
              <div>
                {t.revoked_at
                  ? <span className="badge badge-dim">revoked</span>
                  : (
                    <button type="button" className="btn btn-danger" style={{ fontSize: '0.75rem' }} aria-label={`Revoke ${t.name}`} onClick={() => revoke(t)}>
                      Revoke
                    </button>
                  )}
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

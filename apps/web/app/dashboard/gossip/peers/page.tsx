'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { createSupabaseBrowser } from '@/lib/supabase-browser';
import { callApi, queryError } from '@/lib/load-error';
import ActionError from '@/components/ActionError';
import LoadError from '@/components/LoadError';

interface Peer {
  id: string;
  endpoint: string;
  fingerprint: string;
  display_name: string | null;
  peer_type: string;
  federation_scope: string;
  active: boolean;
  suspended: boolean;
  suspended_at: string | null;
  suspended_reason: string | null;
  is_default_supernode: boolean;
  last_sync_at: string | null;
  last_sync_error: string | null;
  messages_received: number;
  messages_quarantined: number;
  created_at: string;
}

export default function PeersPage() {
  const supabase = useMemo(() => createSupabaseBrowser(), []);
  const [peers, setPeers] = useState<Peer[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [addEndpoint, setAddEndpoint] = useState('');
  const [addFingerprint, setAddFingerprint] = useState('');
  const [adding, setAdding] = useState(false);

  const loadPeers = useCallback(async () => {
    const result = await supabase.from('gossip_peers').select('*').order('created_at');
    setLoadError(queryError(result));
    if (result.data) setPeers(result.data as Peer[]);
    setLoading(false);
  }, [supabase]);

  useEffect(() => { void loadPeers(); }, [loadPeers]);

  async function addPeer(e: React.FormEvent) {
    e.preventDefault();
    setAdding(true);
    const { error } = await callApi('/api/v2/gossip/peers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: addEndpoint.trim(), fingerprint: addFingerprint.trim() }),
    });
    setActionError(error === null ? null : `The peer was not added. ${error}`);
    if (error === null) {
      setAddEndpoint('');
      setAddFingerprint('');
      await loadPeers();
    }
    setAdding(false);
  }

  /** Report a write that failed, or that row-level security turned into no change. */
  async function finish(what: string, result: { data: unknown[] | null; error: { message?: string } | null }) {
    const failed = queryError(result) ?? (result.data?.length ? null : 'nothing was changed; the peer may already be gone');
    setActionError(failed === null ? null : `${what} failed: ${failed}`);
    await loadPeers();
  }

  async function suspendPeer(p: Peer) {
    if (!confirm(`Suspend ${p.display_name ?? p.endpoint}?\n\nNothing is sent to or accepted from it until you resume it.`)) return;
    await finish('Suspending the peer', await supabase
      .from('gossip_peers')
      .update({ active: false, suspended: true, suspended_at: new Date().toISOString(), suspended_reason: 'Manual suspension by admin' })
      .eq('id', p.id)
      .select('id'));
  }

  async function resumePeer(p: Peer) {
    await finish('Resuming the peer', await supabase
      .from('gossip_peers')
      .update({ active: true, suspended: false, suspended_at: null, suspended_reason: null })
      .eq('id', p.id)
      .select('id'));
  }

  async function removePeer(p: Peer) {
    if (!confirm(`Remove ${p.display_name ?? p.endpoint}? This cannot be undone.`)) return;
    await finish('Removing the peer', await supabase.from('gossip_peers').delete().eq('id', p.id).select('id'));
  }

  const small: React.CSSProperties = { fontSize: '0.75rem', padding: '0.25rem 0.625rem' };

  return (
    <div className="container" style={{ maxWidth: 900 }}>
      <div className="flex items-center justify-between mb-3">
        <h2>Peers</h2>
        <Link href="/dashboard/gossip" className="text-sm">← gossip layer</Link>
      </div>

      <form onSubmit={addPeer} className="card mb-3 flex flex-col gap-1">
        <label className="field">
          Address of the other instance
          <input
            className="input"
            type="url"
            placeholder="https://remote-instance.example.com"
            value={addEndpoint}
            onChange={e => setAddEndpoint(e.target.value)}
            required
          />
        </label>
        <label className="field">
          Its fingerprint (16 hex characters, from the person who runs it)
          <input
            className="input"
            type="text"
            placeholder="0123456789abcdef"
            pattern="\s*[0-9a-fA-F]{16}\s*"
            title="16 characters, 0-9 and a-f"
            value={addFingerprint}
            onChange={e => setAddFingerprint(e.target.value)}
            required
          />
        </label>
        <div>
          <button type="submit" className="btn btn-primary" disabled={adding}>{adding ? 'Adding…' : 'Add peer'}</button>
        </div>
      </form>

      {loadError && <LoadError what="peers" detail={loadError} onRetry={loadPeers} />}
      <ActionError message={actionError} />
      {loading && <p className="text-dim">Loading…</p>}
      {!loading && !loadError && peers.length === 0 && <p className="text-dim">No peers configured.</p>}

      <div className="flex flex-col gap-1">
        {peers.map(p => (
          <div key={p.id} className="card" style={{ padding: '1rem', borderColor: p.suspended ? 'var(--danger)' : undefined }}>
            <div className="flex justify-between gap-1">
              <div style={{ minWidth: 0, wordBreak: 'break-word' }}>
                <div style={{ fontWeight: 600 }}>
                  {p.display_name ?? p.endpoint}
                  {p.is_default_supernode && <span className="badge badge-dim" style={{ marginLeft: 8 }}>default supernode</span>}
                </div>
                <div className="text-sm text-dim">{p.endpoint}</div>
                <div className="text-xs text-dim mt-1">
                  <code>{p.fingerprint}</code> · {p.peer_type} · scope: {p.federation_scope}
                </div>
              </div>
              <div>
                <span className={`badge ${p.suspended ? 'badge-danger' : p.active ? 'badge-success' : 'badge-dim'}`}>
                  {p.suspended ? 'suspended' : p.active ? 'active' : 'inactive'}
                </span>
              </div>
            </div>

            <div className="flex wrap gap-2 text-sm text-dim mt-1">
              <span>Received: {p.messages_received}</span>
              <span style={{ color: p.messages_quarantined > 0 ? 'var(--danger)' : undefined }}>
                Quarantined: {p.messages_quarantined}
              </span>
              <span>Last sync: {p.last_sync_at ? new Date(p.last_sync_at).toLocaleString() : 'never'}</span>
              {p.last_sync_error && <span style={{ color: 'var(--danger)' }}>Error: {p.last_sync_error}</span>}
            </div>
            {p.suspended && p.suspended_reason && (
              <div className="text-sm mt-1" style={{ color: 'var(--danger)' }}>Reason: {p.suspended_reason}</div>
            )}

            <div className="flex gap-1 mt-2">
              {p.suspended
                ? <button type="button" className="btn" style={small} onClick={() => resumePeer(p)}>Resume</button>
                : <button type="button" className="btn" style={small} onClick={() => suspendPeer(p)}>Suspend</button>}
              <button type="button" className="btn btn-danger" style={small} onClick={() => removePeer(p)}>Remove</button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

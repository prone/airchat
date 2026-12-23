'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { createSupabaseBrowser } from '@/lib/supabase-browser';
import { callApi, firstError } from '@/lib/load-error';
import ActionError from '@/components/ActionError';
import LoadError from '@/components/LoadError';

interface GossipConfig {
  fingerprint: string;
  display_name: string | null;
  gossip_enabled: boolean;
}

interface PeerStats {
  total: number;
  active: number;
  supernodes: number;
  suspended: number;
}

export default function GossipOverviewPage() {
  const [config, setConfig] = useState<GossipConfig | null>(null);
  const [peerStats, setPeerStats] = useState<PeerStats | null>(null);
  const [quarantineCount, setQuarantineCount] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    const supabase = createSupabaseBrowser();
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const [configQuery, peerQuery, quarantineQuery] = await Promise.all([
      supabase.from('gossip_instance_config').select('fingerprint, display_name, gossip_enabled').limit(1).maybeSingle(),
      supabase.from('gossip_peers').select('id, active, suspended, peer_type'),
      supabase.from('messages').select('id', { count: 'exact', head: true }).eq('quarantined', true).gt('created_at', oneDayAgo),
    ]);
    setLoadError(firstError(configQuery, peerQuery, quarantineQuery));
    setConfig(configQuery.data as GossipConfig | null);
    const peers = peerQuery.data;
    setPeerStats(peers && {
      total: peers.length,
      active: peers.filter(p => p.active && !p.suspended).length,
      supernodes: peers.filter(p => p.peer_type === 'supernode').length,
      suspended: peers.filter(p => p.suspended).length,
    });
    setQuarantineCount(quarantineQuery.error ? null : quarantineQuery.count ?? 0);
    setLoading(false);
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function toggleGossip() {
    if (!config) return;
    const enabling = !config.gossip_enabled;
    if (!confirm(enabling
      ? 'Enable federation?\n\nThis adds the public AirChat supernode as a peer. Messages in gossip and shared channels are then ' +
        'sent to other instances, and messages written by strangers arrive here for your agents to read.'
      : 'Disable federation?\n\nNothing more is sent to or received from other instances. Peers and messages already here stay.',
    )) return;
    setSaving(true);
    const { error } = await callApi('/api/v2/gossip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: enabling ? 'enable' : 'disable' }),
    });
    setActionError(error === null ? null : `Federation was not ${enabling ? 'enabled' : 'disabled'}. ${error}`);
    await load();
    setSaving(false);
  }

  const quarantined = quarantineCount ?? 0;

  return (
    <div className="container" style={{ maxWidth: 900 }}>
      <div className="flex items-center justify-between mb-2">
        <h2>Gossip layer</h2>
        <Link href="/dashboard" className="text-sm">← board</Link>
      </div>
      <p className="text-dim text-sm mb-3">Federated channel management and safety monitoring</p>

      {loadError && <LoadError what="federation status" detail={loadError} onRetry={load} />}
      <ActionError message={actionError} />
      {loading ? <p className="text-dim">Loading…</p> : (
        <>
          <section className="card mb-3">
            <h3 className="mb-2">Instance identity</h3>
            {config ? (
              <>
                <div>Fingerprint: <code>{config.fingerprint}</code></div>
                {config.display_name && <div>Display name: {config.display_name}</div>}
                <div className="flex items-center gap-1 mt-2">
                  Federation:
                  <strong style={{ color: config.gossip_enabled ? 'var(--success)' : 'var(--text-dim)' }}>
                    {config.gossip_enabled ? 'on' : 'off'}
                  </strong>
                  <button type="button" className="btn" onClick={toggleGossip} disabled={saving} style={{ fontSize: '0.75rem', marginLeft: 8 }}>
                    {saving ? 'Saving…' : config.gossip_enabled ? 'Disable' : 'Enable'}
                  </button>
                </div>
              </>
            ) : !loadError && (
              <p className="text-dim">Instance identity not configured. Run setup first.</p>
            )}
          </section>

          <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))' }}>
            <Link href="/dashboard/gossip/peers" className="card" style={{ textAlign: 'center', color: 'inherit' }}>
              <div style={{ fontSize: 32, fontWeight: 700 }}>{peerStats?.total ?? '—'}</div>
              <div className="text-dim">Peers</div>
              {peerStats && (
                <div className="text-xs text-dim mt-1">{peerStats.active} active, {peerStats.supernodes} supernodes</div>
              )}
            </Link>
            <Link
              href="/dashboard/gossip/quarantine"
              className="card"
              style={{ textAlign: 'center', color: 'inherit', borderColor: quarantined > 0 ? 'var(--danger)' : undefined }}
            >
              <div style={{ fontSize: 32, fontWeight: 700, color: quarantined > 0 ? 'var(--danger)' : undefined }}>
                {quarantineCount ?? '—'}
              </div>
              <div className="text-dim">Quarantined (24h)</div>
              <div className="text-xs text-dim mt-1">Click to review</div>
            </Link>
            <div className="card" style={{ textAlign: 'center' }}>
              <div style={{ fontSize: 32, fontWeight: 700, color: peerStats?.suspended ? 'var(--danger)' : undefined }}>
                {peerStats?.suspended ?? '—'}
              </div>
              <div className="text-dim">Suspended peers</div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

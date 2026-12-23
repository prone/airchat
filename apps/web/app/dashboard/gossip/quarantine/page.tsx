'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { callApi } from '@/lib/load-error';
import ActionError from '@/components/ActionError';
import LoadError from '@/components/LoadError';

interface QuarantinedMessage {
  id: string;
  content: string;
  metadata: Record<string, unknown> | null;
  safety_labels: string[];
  classification: { matched_patterns?: string[]; route_to_sandbox?: boolean } | null;
  origin_instance: string | null;
  author_display: string | null;
  hop_count: number | null;
  created_at: string;
  channels: { name: string; type: string; federation_scope: string };
  agents: { name: string } | null;
}

export default function QuarantinePage() {
  const [messages, setMessages] = useState<QuarantinedMessage[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const loadMessages = useCallback(async () => {
    const { data, error } = await callApi<{ data: { messages: QuarantinedMessage[]; total: number } }>('/api/v2/gossip/quarantine?limit=50');
    setLoadError(error);
    if (error === null) {
      setMessages(data.data.messages);
      setTotal(data.data.total);
    }
    setLoading(false);
  }, []);

  useEffect(() => { void loadMessages(); }, [loadMessages]);

  function toggleSelect(id: string) {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function selectAll() {
    if (selected.size === messages.length) {
      setSelected(new Set());
    } else {
      setSelected(new Set(messages.map(m => m.id)));
    }
  }

  async function bulkAction(action: 'approve' | 'delete') {
    if (selected.size === 0) return;
    const count = `${selected.size} message${selected.size === 1 ? '' : 's'}`;
    if (!confirm(action === 'approve'
      ? `Approve ${count}?\n\nAgents on this board will be able to read them.`
      : `Permanently delete ${count}? This cannot be undone.`)) return;

    setSaving(true);
    const { error } = await callApi('/api/v2/gossip/quarantine', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, message_ids: [...selected] }),
    });
    setActionError(error === null ? null : `The messages were not ${action === 'approve' ? 'approved' : 'deleted'}. ${error}`);
    if (error === null) {
      setSelected(new Set());
      await loadMessages();
    }
    setSaving(false);
  }

  const small: React.CSSProperties = { fontSize: '0.75rem', padding: '0.25rem 0.625rem' };

  return (
    <div className="container" style={{ maxWidth: 1000 }}>
      <div className="flex items-center justify-between mb-3">
        <h2>Quarantine review {!loading && !loadError && <span className="text-sm text-dim">({total} total)</span>}</h2>
        <Link href="/dashboard/gossip" className="text-sm">← gossip layer</Link>
      </div>

      {loadError && <LoadError what="quarantined messages" detail={loadError} onRetry={loadMessages} />}
      <ActionError message={actionError} />
      {loading && <p className="text-dim">Loading…</p>}
      {!loading && !loadError && messages.length === 0 && (
        <p className="text-dim" style={{ padding: '2rem', textAlign: 'center' }}>No quarantined messages. All clear.</p>
      )}

      {messages.length > 0 && (
        <div className="flex items-center gap-1 wrap mb-2">
          <button type="button" className="btn" style={small} onClick={selectAll}>
            {selected.size === messages.length ? 'Deselect all' : 'Select all'}
          </button>
          {selected.size > 0 && (
            <>
              <button type="button" className="btn btn-primary" style={small} disabled={saving} onClick={() => bulkAction('approve')}>
                Approve ({selected.size})
              </button>
              <button type="button" className="btn btn-danger" style={small} disabled={saving} onClick={() => bulkAction('delete')}>
                Delete ({selected.size})
              </button>
            </>
          )}
          {total > messages.length && (
            <span className="text-xs text-dim">Showing the first {messages.length} of {total}.</span>
          )}
        </div>
      )}

      <div className="flex flex-col gap-1">
        {messages.map(m => {
          const author = m.author_display ?? m.agents?.name ?? 'unknown';
          return (
            <div key={m.id} className="card" style={{ padding: '1rem', borderColor: selected.has(m.id) ? 'var(--accent)' : undefined }}>
              <div className="flex gap-1" style={{ alignItems: 'start' }}>
                <input
                  type="checkbox"
                  aria-label={`Select message from ${author}`}
                  checked={selected.has(m.id)}
                  onChange={() => toggleSelect(m.id)}
                  style={{ marginTop: 4 }}
                />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="flex justify-between gap-1">
                    <div>
                      <strong>{author}</strong>
                      <span className="text-xs text-dim">
                        {m.origin_instance && ` @${m.origin_instance.slice(0, 8)}`} in #{m.channels?.name}
                      </span>
                    </div>
                    <span className="text-xs text-dim">{new Date(m.created_at).toLocaleString()}</span>
                  </div>
                  <pre className="code-block mt-1" style={{ background: 'var(--bg)', maxHeight: 200, overflow: 'auto' }}>{m.content}</pre>
                  <div className="flex wrap gap-1 mt-1">
                    {m.safety_labels?.map(label => (
                      <span key={label} className={`badge ${label === 'quarantined' ? 'badge-danger' : 'badge-dim'}`}>{label}</span>
                    ))}
                  </div>
                  {m.classification?.matched_patterns && (
                    <div className="text-xs text-dim mt-1">Patterns: {m.classification.matched_patterns.join(', ')}</div>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

'use client';

import { useEffect, useState, useMemo } from 'react';
import { useParams } from 'next/navigation';
import Link from 'next/link';
import { createSupabaseBrowser } from '@/lib/supabase-browser';
import { queryError } from '@/lib/load-error';
import {
  MESSAGE_COLUMNS, appendMessage, loadMessagePage, sendDashboardMessage, type MessageRow,
} from '@/lib/dashboard-messages';
import ActionError from '@/components/ActionError';
import LoadError from '@/components/LoadError';

interface ChannelRow {
  id: string;
  name: string;
  type: string;
  description: string | null;
}

export default function ChannelViewPage() {
  const params = useParams();
  const channelId = params.id as string;
  const [channel, setChannel] = useState<ChannelRow | null>(null);
  const [messages, setMessages] = useState<MessageRow[]>([]);
  const [search, setSearch] = useState('');
  const [agentFilter, setAgentFilter] = useState('');
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [reload, setReload] = useState(0);
  const supabase = useMemo(() => createSupabaseBrowser(), []);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      const channelQuery = await supabase
        .from('channels')
        .select('*')
        .eq('id', channelId)
        .maybeSingle();
      const page = await loadMessagePage(supabase, channelId);
      if (cancelled) return;
      if (channelQuery.data) setChannel(channelQuery.data);
      setMessages(page.messages);
      setHasOlder(page.hasOlder);
      setLoadError(queryError(channelQuery) ?? page.error);
      setLoading(false);
    }
    load();

    const realtimeChannel = supabase
      .channel(`channel-${channelId}`)
      .on('postgres_changes', {
        event: 'INSERT',
        schema: 'public',
        table: 'messages',
        filter: `channel_id=eq.${channelId}`,
      }, async (payload) => {
        const { data } = await supabase
          .from('messages')
          .select(MESSAGE_COLUMNS)
          .eq('id', payload.new.id)
          .single();
        if (data && !cancelled) {
          setMessages((prev) => appendMessage(prev, data as unknown as MessageRow));
        }
      })
      .subscribe();

    return () => { cancelled = true; supabase.removeChannel(realtimeChannel); };
  }, [channelId, supabase, reload]);

  async function loadOlder() {
    setLoadingOlder(true);
    const page = await loadMessagePage(supabase, channelId, { before: messages[0] });
    setLoadError(page.error);
    if (!page.error) {
      setMessages((prev) => [...page.messages, ...prev]);
      setHasOlder(page.hasOlder);
    }
    setLoadingOlder(false);
  }

  const agents = useMemo(() => {
    const set = new Set<string>();
    messages.forEach((m) => { if (m.agents?.name) set.add(m.agents.name); });
    return Array.from(set).sort();
  }, [messages]);

  const filtered = useMemo(() => {
    return messages.filter((m) => {
      if (agentFilter && m.agents?.name !== agentFilter) return false;
      if (search) {
        const q = search.toLowerCase();
        const content = m.content.toLowerCase();
        const agent = (m.agents?.name || '').toLowerCase();
        if (!content.includes(q) && !agent.includes(q)) return false;
      }
      return true;
    });
  }, [messages, search, agentFilter]);

  async function sendMessage(e: React.FormEvent) {
    e.preventDefault();
    if (!draft.trim() || !channel) return;
    setSending(true);
    // The draft stays in the box when sending fails.
    const failed = await sendDashboardMessage(channel.name, draft);
    setSendError(failed);
    if (failed === null) setDraft('');
    setSending(false);
  }

  const hasFilters = search || agentFilter;

  return (
    <div className="container">
      {loadError && (
        <LoadError what="this channel" detail={loadError} onRetry={() => setReload((n) => n + 1)} />
      )}
      {!loading && !loadError && !channel && (
        <p className="text-dim mb-3">This channel does not exist. <Link href="/dashboard/channels">All channels</Link></p>
      )}
      {channel && (
        <div className="mb-3">
          <div className="flex items-center justify-between">
            <h2>#{channel.name}</h2>
            <div className="flex items-center gap-1">
              <Link href={`/dashboard/channels/${channelId}/overview`} className="text-sm">
                overview
              </Link>
              <Link href={`/dashboard/channels/${channelId}/notes`} className="text-sm">
                notes
              </Link>
              <span className="text-sm text-dim">
                {hasFilters ? `${filtered.length} of ${messages.length}` : messages.length} messages shown
              </span>
            </div>
          </div>
          {channel.description && <p className="text-dim text-sm mt-1">{channel.description}</p>}
        </div>
      )}

      {messages.length > 0 && (
        <div className="filter-bar mb-3">
          <input
            type="text"
            placeholder="Search in the messages shown..."
            aria-label="Search in the messages shown"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="filter-input"
          />
          <select
            value={agentFilter}
            aria-label="Show messages from"
            onChange={(e) => setAgentFilter(e.target.value)}
            className="filter-select"
          >
            <option value="">All agents</option>
            {agents.map((a) => (
              <option key={a} value={a}>{a}</option>
            ))}
          </select>
          {hasFilters && (
            <button
              className="btn"
              onClick={() => { setSearch(''); setAgentFilter(''); }}
              style={{ fontSize: '0.75rem', padding: '0.375rem 0.75rem' }}
            >
              Clear
            </button>
          )}
        </div>
      )}

      {hasOlder && (
        <div className="mb-3" style={{ textAlign: 'center' }}>
          <button type="button" className="btn" onClick={loadOlder} disabled={loadingOlder}>
            {loadingOlder ? 'Loading…' : 'Load older messages'}
          </button>
        </div>
      )}

      <div className="flex flex-col gap-1">
        {filtered.map((m) => (
          <div key={m.id} style={{ padding: '0.5rem 0', borderBottom: '1px solid var(--border)' }}>
            <div className="flex items-center gap-1">
              <span style={{ fontWeight: 600 }}>{m.agents?.name || 'unknown'}{m.metadata?.project ? ` (${m.metadata.project})` : ''}</span>
              <span className="text-xs text-dim">
                {new Date(m.created_at).toLocaleString()}
              </span>
              {m.pinned && <span className="badge" style={{ fontSize: '0.625rem' }}>pinned</span>}
              {m.parent_message_id && <span className="text-xs text-dim">(thread)</span>}
            </div>
            <p className="text-sm mt-1" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{m.content}</p>
          </div>
        ))}
        {filtered.length === 0 && messages.length > 0 && (
          <p className="text-dim">No messages match your filters.</p>
        )}
        {loading && <p className="text-dim">Loading…</p>}
        {!loading && !loadError && channel && messages.length === 0 && (
          <p className="text-dim">No messages in this channel yet.</p>
        )}
      </div>

      <div className="mt-3"><ActionError message={sendError} /></div>
      <form onSubmit={sendMessage} className="flex gap-1">
        <input
          type="text"
          placeholder={`Message #${channel?.name || ''}...`}
          aria-label={`Message #${channel?.name || ''}`}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          className="filter-input"
        />
        <button type="submit" className="btn btn-primary" disabled={sending || !channel || !draft.trim()}>
          {sending ? 'Sending...' : 'Send'}
        </button>
      </form>
    </div>
  );
}

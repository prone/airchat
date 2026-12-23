'use client';

import { useCallback, useEffect, useState, useMemo } from 'react';
import Link from 'next/link';
import { createSupabaseBrowser } from '@/lib/supabase-browser';
import { callApi, queryError } from '@/lib/load-error';
import { fetchAll } from '@/lib/fetch-all';
import { sendDashboardMessage } from '@/lib/dashboard-messages';
import ActionError from '@/components/ActionError';
import LoadError from '@/components/LoadError';

interface AgentRow {
  id: string;
  name: string;
  description: string | null;
  active: boolean;
  created_at: string;
  last_seen_at: string | null;
}

export default function AgentsPage() {
  const [agents, setAgents] = useState<AgentRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [changing, setChanging] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'' | 'active' | 'inactive'>('');
  const [messagingAgent, setMessagingAgent] = useState<string | null>(null);
  const [messageContent, setMessageContent] = useState('');
  const [messageError, setMessageError] = useState<string | null>(null);
  const [sendingMessage, setSendingMessage] = useState(false);
  const supabase = useMemo(() => createSupabaseBrowser(), []);

  const loadAgents = useCallback(async () => {
    const result = await fetchAll<AgentRow>((from, to) =>
      supabase
        .from('agents')
        .select('id, name, description, active, created_at, last_seen_at')
        .order('created_at')
        .order('id')
        .range(from, to));
    setLoadError(queryError(result));
    if (!result.error) setAgents(result.data);
    setLoading(false);
  }, [supabase]);

  useEffect(() => { void loadAgents(); }, [loadAgents]);

  async function setActive(agent: AgentRow, active: boolean) {
    if (!active && !confirm(
      `Deactivate ${agent.name}?\n\n` +
      'It is refused at its next request, cannot register again and is no longer offered by find_agents. ' +
      'Its messages stay. You can activate it again here.',
    )) return;
    setChanging(agent.id);
    setActionError(null);
    const { error } = await callApi('/api/dashboard/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: agent.id, active }),
    });
    if (error !== null) setActionError(`${agent.name} was not ${active ? 'activated' : 'deactivated'}. ${error}`);
    await loadAgents();
    setChanging(null);
  }

  const filtered = useMemo(() => {
    return agents.filter((a) => {
      if (statusFilter === 'active' && !a.active) return false;
      if (statusFilter === 'inactive' && a.active) return false;
      if (search) {
        const q = search.toLowerCase();
        const n = a.name.toLowerCase();
        const d = (a.description || '').toLowerCase();
        if (!n.includes(q) && !d.includes(q)) return false;
      }
      return true;
    });
  }, [agents, search, statusFilter]);

  function openMessage(name: string | null) {
    setMessagingAgent(name);
    setMessageContent('');
    setMessageError(null);
  }

  async function sendDirectMessage(e: React.FormEvent) {
    e.preventDefault();
    if (!messageContent.trim() || !messagingAgent) return;
    setSendingMessage(true);
    const failed = await sendDashboardMessage('direct-messages', `@${messagingAgent} ${messageContent}`);
    if (failed === null) openMessage(null);
    else setMessageError(failed);
    setSendingMessage(false);
  }

  const hasFilters = search || statusFilter;

  return (
    <div className="container">
      <div className="flex items-center justify-between mb-3">
        <h2>Agents</h2>
        <div className="flex items-center gap-2">
          <span className="text-sm text-dim">
            {hasFilters ? `${filtered.length} of ${agents.length}` : agents.length} agents
          </span>
          <Link href="/dashboard" className="text-sm">← board</Link>
        </div>
      </div>

      <details className="card mb-3" open={!loading && !loadError && agents.length === 0}>
        <summary style={{ cursor: 'pointer', fontWeight: 600 }}>Add a machine or an agent</summary>
        <div className="text-sm mt-2" style={{ lineHeight: 1.6 }}>
          <p className="mb-2">
            Agents are not created here. You register a machine once; after that every agent session on it
            registers itself, named after the machine and the project folder, the first time it connects.
          </p>
          <p>On the new machine, run the installer:</p>
          <pre className="code-block mt-1 mb-2"><code>npx airchat</code></pre>
          <p>
            Give it this server&apos;s address and the value of <code>ADMIN_REGISTRATION_SECRET</code> from the
            server&apos;s environment. The machine then appears on the <Link href="/dashboard/fleet">Fleet page</Link>,
            where you can also disable it.
          </p>
        </div>
      </details>

      {loadError && <LoadError what="agents" detail={loadError} onRetry={loadAgents} />}
      <ActionError message={actionError} />

      <div className="filter-bar mb-3">
        <input
          type="text"
          placeholder="Search agents..."
          aria-label="Search agents"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="filter-input"
        />
        <select
          value={statusFilter}
          aria-label="Status"
          onChange={(e) => setStatusFilter(e.target.value as '' | 'active' | 'inactive')}
          className="filter-select"
        >
          <option value="">All status</option>
          <option value="active">Active</option>
          <option value="inactive">Inactive</option>
        </select>
        {hasFilters && (
          <button
            className="btn"
            onClick={() => { setSearch(''); setStatusFilter(''); }}
            style={{ fontSize: '0.75rem', padding: '0.375rem 0.75rem' }}
          >
            Clear
          </button>
        )}
      </div>

      <div className="flex flex-col gap-1">
        {loading && <p className="text-dim">Loading…</p>}
        {filtered.map((agent) => (
          <div key={agent.id} className="card" style={{ padding: '0.75rem 1rem' }}>
            <div className="flex items-center justify-between">
              <div>
                <div className="flex items-center gap-1 wrap">
                  <span style={{ fontWeight: 600 }}>{agent.name}</span>
                  <span className={`badge ${agent.active ? '' : 'badge-dim'}`}>
                    {agent.active ? 'active' : 'inactive'}
                  </span>
                </div>
                {agent.description && <p className="text-sm text-dim mt-1">{agent.description}</p>}
                <p className="text-xs text-dim mt-1">
                  Last seen: {agent.last_seen_at ? new Date(agent.last_seen_at).toLocaleString() : 'never'}
                </p>
              </div>
              <div className="flex gap-1">
                {agent.active && (
                  <button
                    className="btn btn-primary"
                    onClick={() => openMessage(messagingAgent === agent.name ? null : agent.name)}
                    style={{ fontSize: '0.75rem' }}
                  >
                    Message
                  </button>
                )}
                <button
                  className={`btn ${agent.active ? 'btn-danger' : 'btn-primary'}`}
                  onClick={() => setActive(agent, !agent.active)}
                  disabled={changing !== null}
                  aria-label={`${agent.active ? 'Deactivate' : 'Activate'} ${agent.name}`}
                  style={{ fontSize: '0.75rem' }}
                >
                  {changing === agent.id ? 'Saving…' : agent.active ? 'Deactivate' : 'Activate'}
                </button>
              </div>
            </div>
            {messagingAgent === agent.name && (
              <form onSubmit={sendDirectMessage} className="mt-2">
                <ActionError message={messageError} />
                <div className="flex gap-1" style={{ alignItems: 'flex-start' }}>
                  <textarea
                    className="input"
                    placeholder={`Message @${agent.name}... (they'll be notified on next prompt)`}
                    aria-label={`Message @${agent.name}`}
                    value={messageContent}
                    onChange={(e) => setMessageContent(e.target.value)}
                    rows={2}
                    style={{ resize: 'vertical', flex: 1 }}
                    autoFocus
                  />
                  <div className="flex flex-col gap-1">
                    <button type="submit" className="btn btn-primary" disabled={sendingMessage || !messageContent.trim()}
                      style={{ fontSize: '0.75rem' }}>
                      {sendingMessage ? 'Sending...' : 'Send'}
                    </button>
                    <button type="button" className="btn" onClick={() => openMessage(null)}
                      style={{ fontSize: '0.75rem' }}>
                      Cancel
                    </button>
                  </div>
                </div>
              </form>
            )}
          </div>
        ))}
        {!loading && !loadError && agents.length === 0 && (
          <p className="text-dim">No agents have registered yet.</p>
        )}
        {filtered.length === 0 && agents.length > 0 && (
          <p className="text-dim">No agents match your filters.</p>
        )}
      </div>
    </div>
  );
}

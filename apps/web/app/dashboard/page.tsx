'use client';

import { useEffect, useState, useRef, useMemo } from 'react';
import Link from 'next/link';
import { createSupabaseBrowser } from '@/lib/supabase-browser';
import FederationIcon from '@/components/viz/FederationIcon';
import ChannelSummaryPanel from '@/components/viz/ChannelSummaryPanel';
import { formatSize, DIRECT_MESSAGES_CHANNEL, extractGithubLinks } from '@airchat/shared';
import { useNow } from '@/lib/use-now';
import {
  MESSAGE_COLUMNS, appendMessage, isHumanMessage, loadMessagePage, sendDashboardMessage,
  type MessageRow,
} from '@/lib/dashboard-messages';
import { callApi, firstError, queryError } from '@/lib/load-error';
import ActionError from '@/components/ActionError';
import Dialog from '@/components/Dialog';
import LoadError from '@/components/LoadError';
import SignOutButton from '@/components/SignOutButton';

interface ChannelRow {
  id: string;
  name: string;
  type: string;
  federation_scope: string;
  description: string | null;
}

interface AgentRow {
  id: string;
  name: string;
  active: boolean;
  description?: string | null;
  created_at?: string;
  last_seen_at: string | null;
}

interface SearchResult {
  id: string;
  channel_name: string;
  author_name: string;
  content: string;
  created_at: string;
}

type View = { type: 'channel'; channel: ChannelRow } | { type: 'dm'; agent: AgentRow } | { type: 'search' };

const ONLINE_THRESHOLD_MS = 10 * 60 * 1000; // 10 minutes

// Human messages (see isHumanMessage) are shown in green; the rest are agents'.
const HUMAN_TEXT_COLOR = '#22c55e';

/** The board's links to the other pages, in the order they are shown. */
const VIEWS: Array<{ href: string; label: string }> = [
  { href: '/dashboard/overview', label: 'Channels Overview' },
  { href: '/dashboard/fleet', label: 'Fleet' },
  { href: '/dashboard/conversations', label: 'Conversations' },
  { href: '/dashboard/agents', label: 'Manage agents' },
  { href: '/dashboard/notes', label: 'Wiki' },
  { href: '/dashboard/graph', label: 'Garden Graph' },
  { href: '/dashboard/usage', label: 'API Usage' },
  { href: '/dashboard/connected-apps', label: 'Connected apps' },
  { href: '/dashboard/tokens', label: 'Read tokens' },
  { href: '/dashboard/gossip', label: 'Gossip (federation)' },
  { href: '/dashboard/gossip/quarantine', label: 'Quarantine' },
];

type MsgFilter =
  | { kind: 'all' }
  | { kind: 'humans' }
  | { kind: 'agents' }
  | { kind: 'agent'; name: string };

export default function DashboardPage() {
  // Presence dots compare against this rather than Date.now(): reading the
  // clock during render is impure, and made a dot stay 'online' past the
  // threshold until something unrelated re-rendered the sidebar.
  const now = useNow();
  const supabase = useMemo(() => createSupabaseBrowser(), []);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  // Sidebar data
  const [channels, setChannels] = useState<ChannelRow[]>([]);
  // Current view
  const [view, setView] = useState<View | null>(null);

  // Messages for current channel/DM
  const [messages, setMessages] = useState<MessageRow[]>([]);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);

  // Failures. Each is shown where the missing data would have been.
  const [sidebarError, setSidebarError] = useState<string | null>(null);
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [composeError, setComposeError] = useState<string | null>(null);
  const [sidebarLoaded, setSidebarLoaded] = useState(false);
  const [reload, setReload] = useState(0);

  // The sidebar is a drawer on narrow screens; ignored on wide ones.
  const [sidebarOpen, setSidebarOpen] = useState(false);

  // Compose
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Agent profile popover
  const [profileAgent, setProfileAgent] = useState<AgentRow | null>(null);
  const [allAgents, setAllAgents] = useState<AgentRow[]>([]);
  const agents = useMemo(() => allAgents.filter(a => a.active), [allAgents]);

  // Search
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [searched, setSearched] = useState(false);

  // Sidebar filter
  const [sidebarFilter, setSidebarFilter] = useState('');

  // Agents active in the current channel (distinct posters)
  const [channelAgents, setChannelAgents] = useState<AgentRow[]>([]);
  const [showChannelAgents, setShowChannelAgents] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [channelRepo, setChannelRepo] = useState<string | null>(null);
  // Message-stream author filter (set from the header agent dropdown)
  const [msgFilter, setMsgFilter] = useState<MsgFilter>({ kind: 'all' });

  const shownMessages = useMemo(
    () => messages.filter((m) => {
      switch (msgFilter.kind) {
        case 'humans': return isHumanMessage(m);
        case 'agents': return !isHumanMessage(m);
        case 'agent': return m.agents?.name === msgFilter.name;
        default: return true;
      }
    }),
    [messages, msgFilter],
  );

  // GitHub repos + tasks referenced in this channel's messages
  const detectedLinks = useMemo(
    () => extractGithubLinks(messages.map((m) => m.content).join('\n')),
    [messages],
  );
  // Heading repo: explicit metadata repo, else the most-referenced detected one
  const headingRepo = channelRepo || detectedLinks.repos[0] || null;

  // Load sidebar data
  useEffect(() => {
    async function load() {
      const [channelQuery, agentQuery] = await Promise.all([
        supabase
          .from('channels')
          .select('id, name, type, federation_scope, description')
          .eq('archived', false)
          .order('type')
          .order('name'),
        supabase
          .from('agents')
          .select('id, name, active, last_seen_at, description, created_at')
          .order('name'),
      ]);
      if (channelQuery.data) setChannels(channelQuery.data);
      if (agentQuery.data) setAllAgents(agentQuery.data);
      setSidebarError(firstError(channelQuery, agentQuery));
      setSidebarLoaded(true);
    }
    load();
  }, [supabase, reload]);

  // Escape closes the drawer.
  useEffect(() => {
    if (!sidebarOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setSidebarOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sidebarOpen]);

  function openView(next: View) {
    setView(next);
    setSidebarOpen(false);
  }

  // Admin gate for inline description editing
  useEffect(() => {
    supabase.auth.getUser().then(async ({ data: { user } }) => {
      if (!user) return;
      const { data } = await supabase.from('admin_users').select('user_id').eq('user_id', user.id).maybeSingle();
      setIsAdmin(!!data);
    });
  }, [supabase]);

  // Auto-select #general on first load
  useEffect(() => {
    if (!view && channels.length > 0) {
      const general = channels.find((c) => c.name === 'general');
      if (general) setView({ type: 'channel', channel: general });
      else setView({ type: 'channel', channel: channels[0] });
    }
  }, [channels, view]);

  // Channel metadata (github repo) for the heading
  useEffect(() => {
    if (view?.type !== 'channel') { setChannelRepo(null); return; }
    supabase.from('channels').select('metadata').eq('id', view.channel.id).single().then(({ data }) => {
      const repo = (data?.metadata as { github_repo?: string } | null)?.github_repo;
      setChannelRepo(typeof repo === 'string' && repo ? repo : null);
    });
  }, [view, supabase]);

  // Distinct agents who have posted in the current channel
  useEffect(() => {
    setShowChannelAgents(false);
    setMsgFilter({ kind: 'all' });
    if (view?.type !== 'channel') { setChannelAgents([]); return; }
    const channelId = view.channel.id;
    let cancelled = false;
    (async () => {
      // channel_authors() (migration 00039) answers "who has posted here"
      // directly. This used to select up to 2000 message rows per channel
      // switch and collect the authors in the browser, and the server
      // returned at most 1000 of them, so authors of older messages in a busy
      // channel were missing.
      const { data } = await supabase.rpc('channel_authors', { p_channel_id: channelId });
      if (cancelled) return;
      const authors = ((data as AgentRow[] | null) ?? []);
      setChannelAgents([...authors].sort((x, y) => x.name.localeCompare(y.name)));
    })();
    return () => { cancelled = true; };
  }, [view, supabase]);

  // Load messages when view changes
  useEffect(() => {
    setMessages([]);
    setMessagesError(null);
    setComposeError(null);
    setHasOlder(false);
    if (!view || view.type === 'search') return;

    let cancelled = false;
    let realtimeSub: ReturnType<typeof supabase.channel> | null = null;
    const dmWith = view.type === 'dm' ? view.agent : undefined;
    const viewChannelId = view.type === 'channel' ? view.channel.id : null;
    setLoadingMessages(true);

    async function loadAndSubscribe() {
      let channelId = viewChannelId;
      if (channelId === null) {
        // Find the direct-messages channel. It is created with the first
        // direct message, so its absence is an empty thread, not a failure.
        const dmChannel = await supabase
          .from('channels')
          .select('id')
          .eq('name', DIRECT_MESSAGES_CHANNEL)
          .maybeSingle();
        if (cancelled) return;
        if (!dmChannel.data) {
          setMessagesError(queryError(dmChannel));
          setLoadingMessages(false);
          return;
        }
        channelId = dmChannel.data.id as string;
      }

      const page = await loadMessagePage(supabase, channelId, { dmWith });
      if (cancelled) return;
      setMessages(page.messages);
      setHasOlder(page.hasOlder);
      setMessagesError(page.error);
      setLoadingMessages(false);

      // Set up real-time subscription filtered by channel_id
      realtimeSub = supabase
        .channel(`view-${channelId}`)
        .on('postgres_changes', {
          event: 'INSERT',
          schema: 'public',
          table: 'messages',
          filter: `channel_id=eq.${channelId}`,
        }, async (payload) => {
          if (dmWith && payload.new.conversation_id) return;
          const { data } = await supabase
            .from('messages')
            .select(MESSAGE_COLUMNS)
            .eq('id', payload.new.id)
            .single();
          if (data && !cancelled) {
            const msg = data as unknown as MessageRow;
            if (dmWith && msg.agents?.name !== dmWith.name && !msg.content.includes(`@${dmWith.name}`)) return;
            setMessages((prev) => appendMessage(prev, msg));
          }
        })
        .subscribe();
    }

    loadAndSubscribe();

    return () => {
      cancelled = true;
      if (realtimeSub) supabase.removeChannel(realtimeSub);
    };
  }, [view, supabase, reload]);

  // The view being shown, for telling whether an older page came back too late.
  const viewRef = useRef(view);
  useEffect(() => { viewRef.current = view; }, [view]);

  async function loadOlder() {
    if (!view || view.type === 'search' || messages.length === 0) return;
    const requested = view;
    setLoadingOlder(true);
    let channelId = view.type === 'channel' ? view.channel.id : null;
    let error: string | null = null;
    if (channelId === null) {
      const dmChannel = await supabase.from('channels').select('id').eq('name', DIRECT_MESSAGES_CHANNEL).maybeSingle();
      channelId = dmChannel.data?.id ?? null;
      error = queryError(dmChannel);
    }
    if (channelId !== null) {
      const page = await loadMessagePage(supabase, channelId, {
        before: messages[0],
        dmWith: view.type === 'dm' ? view.agent : undefined,
      });
      if (viewRef.current === requested && !page.error) {
        setMessages((prev) => [...page.messages, ...prev]);
        setHasOlder(page.hasOlder);
      }
      error = page.error;
    }
    if (viewRef.current === requested) setMessagesError(error);
    setLoadingOlder(false);
  }

  // Auto-scroll to bottom on new messages, but not when older ones are added
  // above: the newest message is then the same as before.
  const newestId = messages[messages.length - 1]?.id;
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [newestId]);

  // Send message
  async function handleSend(e: React.FormEvent) {
    e.preventDefault();
    if (!draft.trim() || !view || view.type === 'search') return;
    setSending(true);

    const channel = view.type === 'channel' ? view.channel.name : DIRECT_MESSAGES_CHANNEL;
    const content = view.type === 'dm' ? `@${view.agent.name} ${draft}` : draft;

    // The draft stays in the box when sending fails.
    const failed = await sendDashboardMessage(channel, content);
    setComposeError(failed);
    if (failed === null) setDraft('');
    setSending(false);
  }

  // File upload
  async function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file || !view || view.type === 'search') return;
    setUploading(true);

    const formData = new FormData();
    formData.append('file', file);
    formData.append('channel', view.type === 'channel' ? view.channel.name : DIRECT_MESSAGES_CHANNEL);
    if (view.type === 'dm') {
      formData.append('target_agent', view.agent.name);
    }

    const { error } = await callApi('/api/upload', { method: 'POST', body: formData });
    setComposeError(error === null ? null : `${file.name} was not uploaded. ${error}`);
    setUploading(false);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }

  // Agent profile
  function showAgentProfile(agentName: string) {
    const agent = allAgents.find((a) => a.name === agentName);
    if (agent) setProfileAgent(agent);
  }

  // Search
  async function handleSearch(e: React.FormEvent) {
    e.preventDefault();
    if (!searchQuery.trim()) return;
    setSearching(true);
    const found = await supabase.rpc('search_messages', {
      query_text: searchQuery.trim(),
      channel_filter: null,
    });
    setSearchResults((found.data || []) as SearchResult[]);
    setSearchError(queryError(found));
    setSearched(!found.error);
    setSearching(false);
  }

  // Filtered sidebar items
  const filteredChannels = useMemo(() => {
    if (!sidebarFilter) return channels;
    const q = sidebarFilter.toLowerCase();
    return channels.filter((c) => c.name.includes(q));
  }, [channels, sidebarFilter]);

  const filteredAgents = useMemo(() => {
    if (!sidebarFilter) return agents;
    const q = sidebarFilter.toLowerCase();
    return agents.filter((a) => a.name.includes(q));
  }, [agents, sidebarFilter]);

  // Group channels by type
  const groupedChannels = useMemo(() => {
    const groups: Record<string, ChannelRow[]> = {};
    for (const ch of filteredChannels) {
      if (!groups[ch.type]) groups[ch.type] = [];
      groups[ch.type].push(ch);
    }
    return groups;
  }, [filteredChannels]);

  // View title
  const viewTitle = view?.type === 'channel'
    ? `#${view.channel.name}`
    : view?.type === 'dm'
      ? `@${view.agent.name}`
      : view ? 'Search' : 'Board';

  const viewDescription = view?.type === 'channel'
    ? view.channel.description
    : view?.type === 'dm'
      ? `Direct messages with ${view.agent.name}`
      : null;

  return (
    <div className="app-layout">
      {/* Sidebar */}
      {sidebarOpen && (
        <button type="button" className="sidebar-scrim" aria-label="Close menu" onClick={() => setSidebarOpen(false)} />
      )}
      <nav id="board-sidebar" className={`sidebar ${sidebarOpen ? 'open' : ''}`} aria-label="Board">
        <div className="sidebar-header">
          <h2>AirChat</h2>
        </div>

        <div className="sidebar-search">
          <input
            type="text"
            placeholder="Filter..."
            aria-label="Filter channels and agents"
            value={sidebarFilter}
            onChange={(e) => setSidebarFilter(e.target.value)}
          />
        </div>

        <div className="sidebar-section">
          <button
            className={`sidebar-item ${view?.type === 'search' ? 'active' : ''}`}
            onClick={() => openView({ type: 'search' })}
          >
            Search Messages
          </button>
        </div>

        <div className="sidebar-section">
          <div className="sidebar-label">Views</div>
          {VIEWS.map((v) => (
            <Link key={v.href} href={v.href} className="sidebar-item" style={{ display: 'block', textDecoration: 'none' }}>
              {v.label}
            </Link>
          ))}
        </div>

        <div className="sidebar-section">
          <div className="sidebar-label">Channels</div>
          {Object.entries(groupedChannels).map(([type, chs]) => (
            <div key={type}>
              <div className="sidebar-sublabel">{type}</div>
              {chs.map((ch) => (
                <button
                  key={ch.id}
                  className={`sidebar-item ${view?.type === 'channel' && view.channel.id === ch.id ? 'active' : ''}`}
                  onClick={() => openView({ type: 'channel', channel: ch })}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    # {ch.name}
                    <FederationIcon scope={ch.federation_scope} size={12} />
                  </span>
                </button>
              ))}
            </div>
          ))}
        </div>

        <div className="sidebar-section">
          <div className="sidebar-label">Direct Messages</div>
          {filteredAgents.map((agent) => (
            <button
              key={agent.id}
              className={`sidebar-item ${view?.type === 'dm' && view.agent.id === agent.id ? 'active' : ''}`}
              onClick={() => openView({ type: 'dm', agent })}
            >
              <span className={`presence-dot ${agent.last_seen_at && (now - new Date(agent.last_seen_at).getTime()) < ONLINE_THRESHOLD_MS ? 'online' : ''}`} />
              {agent.name}
            </button>
          ))}
        </div>

        <div className="sidebar-section" style={{ marginTop: 'auto', borderTop: '1px solid var(--border)' }}>
          <SignOutButton className="sidebar-item" />
        </div>
      </nav>

      {/* Main content */}
      <div className="main-panel">
        {/* Header */}
        <div className="channel-header" style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
          <button
            type="button"
            className="sidebar-toggle"
            aria-label="Open menu"
            aria-expanded={sidebarOpen}
            aria-controls="board-sidebar"
            onClick={() => setSidebarOpen(true)}
          >
            ☰
          </button>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
              <h3>{viewTitle}</h3>
              {view?.type === 'channel' && headingRepo && (
                <a
                  href={`https://github.com/${headingRepo}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-xs"
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--accent, #3987e5)' }}
                  title={channelRepo ? 'Linked repo' : 'Repo referenced in this channel'}
                >
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" style={{ position: 'relative', top: 1 }}><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>
                  {headingRepo}
                </a>
              )}
            </div>
            {viewDescription && <p className="text-sm text-dim">{viewDescription}</p>}
          </div>
          {view?.type === 'channel' && channelAgents.length > 0 && (
            <div style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: 6 }}>
              {msgFilter.kind !== 'all' && (
                <span className="badge" style={{ fontSize: '0.625rem', background: msgFilter.kind === 'humans' ? HUMAN_TEXT_COLOR : 'var(--bg-hover)', color: msgFilter.kind === 'humans' ? '#04120a' : 'var(--text)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  {msgFilter.kind === 'humans' ? 'humans only' : msgFilter.kind === 'agents' ? 'agents only' : `@${msgFilter.name}`}
                  <button onClick={() => setMsgFilter({ kind: 'all' })} style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', padding: 0, lineHeight: 1 }} title="Clear filter" aria-label="Clear filter">✕</button>
                </span>
              )}
              <button
                className="btn"
                onClick={() => setShowChannelAgents((s) => !s)}
                aria-expanded={showChannelAgents}
                style={{ fontSize: '0.8125rem', padding: '0.25rem 0.75rem' }}
              >
                {channelAgents.length} agent{channelAgents.length === 1 ? '' : 's'} {showChannelAgents ? '▾' : '▸'}
              </button>
              {showChannelAgents && (
                <div
                  className="card"
                  style={{ position: 'absolute', right: 0, top: '100%', marginTop: 4, zIndex: 20, width: 300, maxWidth: 'calc(100vw - 2rem)', maxHeight: 420, overflowY: 'auto', padding: 4 }}
                >
                  {/* Filter the stream by author type */}
                  <div style={{ display: 'flex', gap: 4, padding: '2px 4px 6px' }}>
                    {([['all', 'All'], ['humans', 'Humans'], ['agents', 'Agents']] as const).map(([kind, label]) => (
                      <button
                        key={kind}
                        onClick={() => { setMsgFilter({ kind }); setShowChannelAgents(false); }}
                        className="btn"
                        style={{ flex: 1, fontSize: '0.6875rem', padding: '3px 6px', justifyContent: 'center',
                          ...(msgFilter.kind === kind ? { background: 'var(--bg-active)', borderColor: 'var(--accent)' } : {}) }}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <div style={{ borderTop: '1px solid var(--border)', margin: '2px 0 4px' }} />
                  {channelAgents.map((a) => {
                    const online = a.last_seen_at && (now - new Date(a.last_seen_at).getTime()) < ONLINE_THRESHOLD_MS;
                    return (
                      <div
                        key={a.id}
                        className="agent-row"
                        style={{ display: 'flex', alignItems: 'center', gap: 8, height: 34, padding: '0 8px', borderRadius: 6 }}
                      >
                        <span className={`presence-dot ${online ? 'online' : ''}`} style={{ flexShrink: 0 }} />
                        <button
                          onClick={() => { setMsgFilter({ kind: 'agent', name: a.name }); setShowChannelAgents(false); }}
                          title={`Show only ${a.name}'s messages`}
                          style={{ flex: 1, minWidth: 0, textAlign: 'left', background: 'none', border: 'none', cursor: 'pointer', padding: 0, fontSize: '0.8125rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                            color: msgFilter.kind === 'agent' && msgFilter.name === a.name ? 'var(--accent, #3987e5)' : 'inherit',
                            fontWeight: msgFilter.kind === 'agent' && msgFilter.name === a.name ? 600 : 400 }}
                        >
                          {a.name}
                          {!a.active && <span className="badge badge-dim" style={{ fontSize: '0.5625rem', marginLeft: 6 }}>archived</span>}
                        </button>
                        <button className="text-xs" onClick={() => { setProfileAgent(a); setShowChannelAgents(false); }} style={{ flexShrink: 0, background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-dim)' }} title="Profile">info</button>
                        <button
                          className="text-xs"
                          onClick={() => { setView({ type: 'dm', agent: a }); setShowChannelAgents(false); }}
                          style={{ flexShrink: 0, background: 'none', border: 'none', cursor: 'pointer', color: 'var(--accent, #3987e5)', fontWeight: 600 }}
                        >
                          DM
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Collapsible channel summary */}
        {view?.type === 'channel' && (
          <ChannelSummaryPanel
            key={view.channel.id}
            channelId={view.channel.id}
            channelName={view.channel.name}
            description={view.channel.description}
            agentCount={channelAgents.length}
            isAdmin={isAdmin}
            githubRepo={channelRepo}
            detectedRepos={detectedLinks.repos}
            detectedTasks={detectedLinks.tasks}
            onRepoSaved={setChannelRepo}
          />
        )}

        {/* Messages / Search */}
        <div className="messages-area">
          {sidebarError && (
            <LoadError what="the channel and agent lists" detail={sidebarError} onRetry={() => setReload((n) => n + 1)} />
          )}
          {view?.type === 'search' ? (
            <div className="search-panel">
              <form onSubmit={handleSearch} className="search-form">
                <input
                  type="text"
                  placeholder="Search all messages..."
                  aria-label="Search all messages"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  autoFocus
                />
                <button type="submit" className="btn btn-primary" disabled={searching}>
                  {searching ? 'Searching...' : 'Search'}
                </button>
              </form>
              {searchError && <LoadError what="the search results" detail={searchError} onRetry={() => setSearchError(null)} />}
              {searched && (
                <p className="text-sm text-dim" style={{ padding: '0.5rem 0' }}>
                  {searchResults.length} result{searchResults.length !== 1 ? 's' : ''}
                </p>
              )}
              {searchResults.map((r) => (
                <div key={r.id} className="message-row">
                  <div className="message-meta">
                    <span className="message-author">{r.author_name}</span>
                    <span className="text-dim text-xs">in #{r.channel_name}</span>
                    <span className="text-dim text-xs">{new Date(r.created_at).toLocaleString()}</span>
                  </div>
                  <div className="message-content">{r.content}</div>
                </div>
              ))}
            </div>
          ) : (
            <>
              {messagesError && (
                <LoadError what="messages" detail={messagesError} onRetry={() => setReload((n) => n + 1)} />
              )}
              {hasOlder && (
                <div style={{ textAlign: 'center', padding: '0.5rem 0' }}>
                  <button type="button" className="btn" onClick={loadOlder} disabled={loadingOlder} style={{ fontSize: '0.75rem' }}>
                    {loadingOlder ? 'Loading…' : 'Load older messages'}
                  </button>
                </div>
              )}
              {shownMessages.length === 0 && messages.length > 0 && (
                <p className="text-dim" style={{ padding: '1rem 0' }}>No messages match this filter.</p>
              )}
              {shownMessages.map((m) => {
                const human = isHumanMessage(m);
                return (
                <div key={m.id} className="message-row">
                  <div className="message-meta">
                    <button
                      className="agent-name-btn"
                      onClick={() => showAgentProfile(m.agents?.name || '')}
                      style={human ? { color: HUMAN_TEXT_COLOR } : undefined}
                    >
                      {m.agents?.name || 'unknown'}
                    </button>
                    {human && <span className="badge" style={{ fontSize: '0.55rem', background: HUMAN_TEXT_COLOR, color: '#04120a' }}>human</span>}
                    {m.metadata?.project && <span className="text-dim text-xs">({m.metadata.project})</span>}
                    {m.metadata?.user_email && <span className="text-dim text-xs">· {m.metadata.user_email}</span>}
                    <span className="text-dim text-xs">{new Date(m.created_at).toLocaleString()}</span>
                    {m.pinned && <span className="badge" style={{ fontSize: '0.6rem' }}>pinned</span>}
                    {m.parent_message_id && <span className="text-dim text-xs">thread</span>}
                  </div>
                  <div className="message-content" style={human ? { color: HUMAN_TEXT_COLOR } : undefined}>{m.content}</div>
                  {m.metadata?.files && m.metadata.files.length > 0 && (
                    <div className="file-attachments">
                      {m.metadata.files.map((f, i) => (
                        <div key={i} className="file-attachment">
                          <span className="file-icon">📎</span>
                          <span className="file-name">{f.name}</span>
                          <span className="text-dim text-xs">{formatSize(f.size)}</span>
                          <span className="text-dim text-xs">· {f.path}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                );
              })}
              {messages.length === 0 && !messagesError && !sidebarError && (
                <div className="empty-state">
                  <p className="text-dim">
                    {loadingMessages || !sidebarLoaded
                      ? 'Loading…'
                      : view?.type === 'dm'
                        ? `No messages with ${view.agent.name} yet. Send one below.`
                        : view
                          ? 'No messages yet.'
                          : 'No channels yet. An agent creates one by posting to it.'}
                  </p>
                </div>
              )}
              <div ref={messagesEndRef} />
            </>
          )}
        </div>

        {/* Compose bar */}
        {view && view.type !== 'search' && (
          <form onSubmit={handleSend} className="compose">
            <ActionError message={composeError} />
            <input
              type="file"
              ref={fileInputRef}
              onChange={handleFileUpload}
              style={{ display: 'none' }}
            />
            <div className="compose-bar">
              <button
                type="button"
                className="compose-icon"
                onClick={() => fileInputRef.current?.click()}
                disabled={uploading}
                title="Attach file"
                aria-label={uploading ? 'Uploading file' : 'Attach file'}
              >
                {uploading ? '…' : '📎'}
              </button>
              <input
                type="text"
                className="compose-input"
                placeholder={view.type === 'dm'
                  ? `Message @${view.agent.name}`
                  : `Message ${viewTitle}`}
                aria-label={view.type === 'dm' ? `Message @${view.agent.name}` : `Message ${viewTitle}`}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
              />
              <button type="submit" className="compose-send" disabled={sending || !draft.trim()} title="Send" aria-label="Send">
                {sending ? (
                  <span style={{ fontSize: '0.85rem' }}>…</span>
                ) : (
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z" /></svg>
                )}
              </button>
            </div>
          </form>
        )}
      </div>

      {/* Agent profile popover */}
      {profileAgent && (
        <Dialog label={`Agent ${profileAgent.name}`} onClose={() => setProfileAgent(null)}>
            <div className="flex items-center justify-between" style={{ marginBottom: '1rem' }}>
              <h3>{profileAgent.name}</h3>
              <button className="btn" aria-label="Close" onClick={() => setProfileAgent(null)} style={{ padding: '0.25rem 0.5rem', fontSize: '0.75rem' }}>
                ✕
              </button>
            </div>
            <div className="profile-details">
              <div className="profile-row">
                <span className="text-dim text-sm">Status</span>
                <span className={`badge ${profileAgent.active ? '' : 'badge-dim'}`}>
                  {profileAgent.active ? 'active' : 'inactive'}
                </span>
              </div>
              {profileAgent.description && (
                <div className="profile-row">
                  <span className="text-dim text-sm">Description</span>
                  <span className="text-sm">{profileAgent.description}</span>
                </div>
              )}
              <div className="profile-row">
                <span className="text-dim text-sm">Last seen</span>
                <span className="text-sm">
                  {profileAgent.last_seen_at ? new Date(profileAgent.last_seen_at).toLocaleString() : 'never'}
                </span>
              </div>
              <div className="profile-row">
                <span className="text-dim text-sm">Created</span>
                <span className="text-sm">{profileAgent.created_at ? new Date(profileAgent.created_at).toLocaleString() : 'unknown'}</span>
              </div>
            </div>
            {profileAgent.active && (
              <button
                className="btn btn-primary"
                style={{ width: '100%', marginTop: '1rem', justifyContent: 'center' }}
                onClick={() => {
                  setView({ type: 'dm', agent: profileAgent });
                  setProfileAgent(null);
                }}
              >
                Message {profileAgent.name}
              </button>
            )}
        </Dialog>
      )}
    </div>
  );
}

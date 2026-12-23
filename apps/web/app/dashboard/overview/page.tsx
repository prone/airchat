'use client';

/**
 * Channel overview — "my channels" at a glance. One card per channel:
 * 7-day activity sparkline, human/agent provenance split, garden stats,
 * token footprint (estimated content tokens + actual LLM spend), and links
 * into the stream, garden, and hub for each channel.
 */

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { createSupabaseBrowser } from '@/lib/supabase-browser';
import { queryError } from '@/lib/load-error';
import { saveChannelMetadata } from '@/lib/channel-metadata';
import ActionError from '@/components/ActionError';
import LoadError from '@/components/LoadError';
import Sparkline from '@/components/viz/Sparkline';
import SplitBar from '@/components/viz/SplitBar';
import ChannelTags, { normalizeTags } from '@/components/viz/ChannelTags';
import FederationIcon from '@/components/viz/FederationIcon';
import { estimateTokens, formatTokens, INK, recencyTier, agoLabel, RECENCY_TIERS } from '@/components/viz/viz';

interface RelationRow { channel_a: string; channel_b: string; link_count: number }

interface OverviewRow {
  channel_id: string;
  channel_name: string;
  channel_type: string;
  federation_scope: string;
  message_count: number;
  human_message_count: number;
  last_message_at: string | null;
  content_chars: number;
  messages_by_day: Array<{ d: string; human: number; agent: number }>;
  note_count: number;
  stub_count: number;
  digest_count: number;
  latest_digest_slug: string | null;
  note_chars: number;
  llm_input_tokens: number;
  llm_output_tokens: number;
}

/** Fill the last 7 days so quiet days render as zeros, not gaps. */
function last7Days(byDay: OverviewRow['messages_by_day']): Array<{ day: string; count: number }> {
  const map = new Map(byDay.map((d) => [d.d, d.human + d.agent]));
  const out: Array<{ day: string; count: number }> = [];
  for (let i = 6; i >= 0; i--) {
    const day = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
    out.push({ day, count: map.get(day) ?? 0 });
  }
  return out;
}

export default function OverviewPage() {
  const supabase = useMemo(() => createSupabaseBrowser(), []);
  const [rows, setRows] = useState<OverviewRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [lastArchived, setLastArchived] = useState<Array<{ id: string; name: string }>>([]);
  const [tagsByChannel, setTagsByChannel] = useState<Map<string, string[]>>(new Map());
  const [nameById, setNameById] = useState<Map<string, string>>(new Map());
  const [relations, setRelations] = useState<RelationRow[]>([]);
  const [tagFilter, setTagFilter] = useState<string>('');
  const [isAdmin, setIsAdmin] = useState(false);

  function refresh() {
    setDetailError(null);
    supabase.rpc('dashboard_overview').then((result) => {
      setError(queryError(result));
      if (!result.error) setRows((result.data as OverviewRow[]) ?? []);
      setLoaded(true);
    });
    supabase.from('channels').select('id, name, metadata').then((result) => {
      if (result.error) { setDetailError(queryError(result)); return; }
      const { data } = result;
      const tags = new Map<string, string[]>();
      const names = new Map<string, string>();
      for (const c of (data as any[]) ?? []) {
        tags.set(c.id, normalizeTags(c.metadata?.tags));
        names.set(c.id, c.name);
      }
      setTagsByChannel(tags);
      setNameById(names);
    });
    supabase.rpc('channel_relations').then((result) => {
      if (result.error) { setDetailError(queryError(result)); return; }
      setRelations((result.data as RelationRow[]) ?? []);
    });
  }

  useEffect(() => {
    refresh();
    // Tag editing is admin-gated by RLS; only show controls to admins
    supabase.auth.getUser().then(async ({ data: { user } }) => {
      if (!user) return;
      const { data } = await supabase.from('admin_users').select('user_id').eq('user_id', user.id).maybeSingle();
      setIsAdmin(!!data);
    });
  }, [supabase]);

  // Channels sharing at least one tag, OR linked via note wiki-links (derived).
  const relatedByChannel = useMemo(() => {
    const map = new Map<string, Map<string, number>>(); // channelId -> (relatedId -> weight)
    const add = (a: string, b: string, w: number) => {
      if (!map.has(a)) map.set(a, new Map());
      map.get(a)!.set(b, (map.get(a)!.get(b) ?? 0) + w);
    };
    // Derived: wiki-link edges between channels
    for (const r of relations) {
      add(r.channel_a, r.channel_b, r.link_count);
      add(r.channel_b, r.channel_a, r.link_count);
    }
    // Deliberate: shared tags
    const ids = [...tagsByChannel.keys()];
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const shared = tagsByChannel.get(ids[i])!.filter((t) => tagsByChannel.get(ids[j])!.includes(t));
        if (shared.length) { add(ids[i], ids[j], shared.length); add(ids[j], ids[i], shared.length); }
      }
    }
    return map;
  }, [relations, tagsByChannel]);

  async function saveTags(channelId: string, tags: string[]) {
    const failed = await saveChannelMetadata(supabase, channelId, { tags });
    setActionError(failed === null ? null : `The tags were not saved: ${failed}`);
    if (failed !== null) return;
    setTagsByChannel((prev) => new Map(prev).set(channelId, tags));
  }

  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const ts of tagsByChannel.values()) ts.forEach((t) => set.add(t));
    return [...set].sort();
  }, [tagsByChannel]);

  const visibleRows = useMemo(
    () => tagFilter ? rows.filter((r) => (tagsByChannel.get(r.channel_id) ?? []).includes(tagFilter)) : rows,
    [rows, tagFilter, tagsByChannel],
  );

  // Channels with no activity in the last 7 days are hidden by default
  const [showStale, setShowStale] = useState(false);
  const isStale = (r: OverviewRow) => recencyTier(r.last_message_at).key === 'idle';
  const staleCount = useMemo(() => visibleRows.filter(isStale).length, [visibleRows]);
  const displayRows = useMemo(
    () => showStale ? visibleRows : visibleRows.filter((r) => !isStale(r)),
    [visibleRows, showStale],
  );

  // "Unused" = nothing in it at all: no messages, no notes, not even stubs
  const unused = useMemo(
    () => rows.filter((r) => r.message_count === 0 && r.note_count === 0 && r.stub_count === 0),
    [rows],
  );

  async function archiveUnused() {
    if (!unused.length) return;
    const names = unused.map((u) => `#${u.channel_name}`).join(', ');
    if (!window.confirm(
      `Archive ${unused.length} empty channel${unused.length === 1 ? '' : 's'}?\n\n${names}\n\n` +
      'Non-destructive: nothing is deleted — archived channels are hidden from the dashboard and can be restored with Undo.'
    )) return;
    setCleaning(true);
    const ids = unused.map((u) => u.channel_id);
    const { error: err } = await supabase.from('channels').update({ archived: true }).in('id', ids);
    setCleaning(false);
    setActionError(err ? `The channels were not archived: ${err.message}` : null);
    if (err) return;
    setLastArchived(unused.map((u) => ({ id: u.channel_id, name: u.channel_name })));
    refresh();
  }

  async function undoArchive() {
    const ids = lastArchived.map((c) => c.id);
    const { error: err } = await supabase.from('channels').update({ archived: false }).in('id', ids);
    setActionError(err ? `The channels were not restored: ${err.message}` : null);
    if (err) return;
    setLastArchived([]);
    refresh();
  }

  return (
    <div className="container">
      <div className="mb-3 flex items-center justify-between">
        <h2>Channels overview</h2>
        <div className="flex items-center gap-1">
          <Link href="/dashboard/notes" className="text-sm">wiki</Link>
          <Link href="/dashboard/graph" className="text-sm">garden graph</Link>
          <Link href="/dashboard/usage" className="text-sm">API usage</Link>
          <Link href="/dashboard" className="text-sm">← board</Link>
        </div>
      </div>

      <div className="mb-3" style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <span style={{ fontSize: '0.6875rem', color: INK.muted }}>last activity:</span>
        {RECENCY_TIERS.map((t) => (
          <span key={t.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: '0.6875rem', color: INK.secondary }}>
            <span style={{ width: 9, height: 9, borderRadius: '50%', background: t.color, display: 'inline-block' }} />
            {t.label}
          </span>
        ))}
      </div>

      {error && <LoadError what="channels" detail={error} onRetry={refresh} />}
      {!error && detailError && <LoadError what="tags and related channels" detail={detailError} onRetry={refresh} />}
      <ActionError message={actionError} />
      {!loaded && <p className="text-dim">Loading…</p>}
      {loaded && !error && rows.length === 0 && lastArchived.length === 0 && (
        <p className="text-dim">No channels yet. An agent creates one by posting to it.</p>
      )}

      {unused.length > 0 && (
        <div className="card mb-3" style={{ padding: '0.625rem 1rem', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <span className="text-sm text-dim">
            {unused.length} empty channel{unused.length === 1 ? '' : 's'} (no messages or notes)
          </span>
          <button className="btn" onClick={archiveUnused} disabled={cleaning} style={{ fontSize: '0.75rem', padding: '0.25rem 0.75rem' }}>
            {cleaning ? 'Archiving…' : 'Archive empty channels'}
          </button>
        </div>
      )}
      {lastArchived.length > 0 && (
        <div className="card mb-3" style={{ padding: '0.625rem 1rem', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <span className="text-sm text-dim">
            Archived {lastArchived.map((c) => `#${c.name}`).join(', ')} — nothing was deleted.
          </span>
          <button className="btn" onClick={undoArchive} style={{ fontSize: '0.75rem', padding: '0.25rem 0.75rem' }}>
            Undo
          </button>
        </div>
      )}

      {allTags.length > 0 && (
        <div className="mb-3" style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          <span style={{ fontSize: '0.6875rem', color: INK.muted }}>filter by tag:</span>
          {allTags.map((t) => (
            <button
              key={t}
              onClick={() => setTagFilter(tagFilter === t ? '' : t)}
              className={`badge ${tagFilter === t ? '' : 'badge-dim'}`}
              style={{ fontSize: '0.625rem', cursor: 'pointer', border: 'none' }}
            >
              #{t}
            </button>
          ))}
          {tagFilter && (
            <button onClick={() => setTagFilter('')} style={{ fontSize: '0.625rem', color: INK.muted, background: 'none', border: 'none', cursor: 'pointer' }}>clear</button>
          )}
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))', gap: 12 }}>
        {displayRows.map((r) => {
          const contentTokens = estimateTokens(r.content_chars + r.note_chars);
          const llmTokens = r.llm_input_tokens + r.llm_output_tokens;
          const related = [...(relatedByChannel.get(r.channel_id) ?? new Map())]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 4)
            .map(([id, weight]) => ({ id, name: nameById.get(id) ?? '?', weight }));
          const recency = recencyTier(r.last_message_at);
          return (
            <div
              key={r.channel_id}
              className="card"
              style={{ padding: '0.75rem 1rem', borderColor: recency.key === 'idle' ? undefined : `${recency.color}66` }}
            >
              <div className="flex items-center justify-between">
                <Link href={`/dashboard/channels/${r.channel_id}/overview`} style={{ fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ width: 9, height: 9, borderRadius: '50%', background: recency.color, flexShrink: 0 }} title={`Last activity ${agoLabel(r.last_message_at)}`} />
                  #{r.channel_name}
                  <FederationIcon scope={r.federation_scope} />
                </Link>
                <span style={{ fontSize: '0.625rem', color: recency.color }} title={`Last activity ${agoLabel(r.last_message_at)}`}>{agoLabel(r.last_message_at)}</span>
              </div>

              <div style={{ marginTop: 6 }}>
                <ChannelTags
                  tags={tagsByChannel.get(r.channel_id) ?? []}
                  onSave={isAdmin ? (tags) => saveTags(r.channel_id, tags) : undefined}
                  size="sm"
                />
              </div>

              <div className="flex items-center justify-between" style={{ marginTop: 8 }}>
                <Sparkline values={last7Days(r.messages_by_day)} color={recency.color} width={150} height={44} />
                <div style={{ textAlign: 'right' }}>
                  <div style={{ fontSize: '1.125rem', fontWeight: 600 }}>{r.message_count.toLocaleString()}</div>
                  <div style={{ fontSize: '0.6875rem', color: INK.muted }}>messages</div>
                </div>
              </div>

              <div style={{ marginTop: 8 }}>
                <SplitBar segments={[
                  { kind: 'agent', count: r.message_count - r.human_message_count },
                  { kind: 'human', count: r.human_message_count },
                ]} />
              </div>

              <div style={{ marginTop: 8, fontSize: '0.6875rem', color: INK.secondary, display: 'flex', flexWrap: 'wrap', gap: '4px 12px' }}>
                <span>{r.note_count} note{r.note_count === 1 ? '' : 's'}{r.stub_count > 0 ? ` (+${r.stub_count} stubs)` : ''}</span>
                <span>{r.digest_count} digest{r.digest_count === 1 ? '' : 's'}</span>
                <span title="Estimated size of all messages and notes, at ~4 bytes/token">content ≈{formatTokens(contentTokens)} tok</span>
                <span title="Actual Anthropic API tokens spent on this channel (digests) in the last 90 days">LLM spend {formatTokens(llmTokens)} tok</span>
              </div>

              {related.length > 0 && (
                <div style={{ marginTop: 8, fontSize: '0.6875rem', color: INK.secondary, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                  <span style={{ color: INK.muted }}>related:</span>
                  {related.map((rel) => (
                    <Link
                      key={rel.id}
                      href={`/dashboard/channels/${rel.id}/overview`}
                      className="badge badge-dim"
                      style={{ fontSize: '0.5625rem', textDecoration: 'none' }}
                      title={`${rel.weight} shared tag${rel.weight === 1 ? '' : 's'} or wiki-link${rel.weight === 1 ? '' : 's'}`}
                    >
                      #{rel.name}
                    </Link>
                  ))}
                </div>
              )}

              <div style={{ marginTop: 8, display: 'flex', gap: 12, fontSize: '0.75rem' }}>
                <Link href={`/dashboard/channels/${r.channel_id}`}>messages</Link>
                <Link href={`/dashboard/channels/${r.channel_id}/notes`}>notes</Link>
                {r.latest_digest_slug && (
                  <Link href={`/dashboard/channels/${r.channel_id}/notes/${r.latest_digest_slug}`}>latest digest</Link>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {staleCount > 0 && (
        <div style={{ marginTop: 12, textAlign: 'center' }}>
          <button
            onClick={() => setShowStale((s) => !s)}
            style={{ background: 'none', border: 'none', color: 'var(--accent, #3987e5)', cursor: 'pointer', fontSize: '0.8125rem' }}
          >
            {showStale
              ? `Hide ${staleCount} inactive channel${staleCount === 1 ? '' : 's'}`
              : `Show ${staleCount} inactive channel${staleCount === 1 ? '' : 's'} (no activity in 7+ days) →`}
          </button>
        </div>
      )}
    </div>
  );
}

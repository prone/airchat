/**
 * What the board and the channel page share: which columns a message needs,
 * and how to load one page of a channel.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { MESSAGE_PAGE_SIZE, newestFirstToChronological } from '@/lib/message-page';
import { callApi, queryError } from '@/lib/load-error';

export interface MessageRow {
  id: string;
  content: string;
  created_at: string;
  parent_message_id: string | null;
  pinned: boolean;
  metadata: {
    project?: string;
    source?: string;
    user_email?: string;
    files?: { name: string; size: number; path: string; bucket: string }[];
  } | null;
  agents: { name: string } | null;
}

export const MESSAGE_COLUMNS =
  'id, content, created_at, parent_message_id, pinned, metadata, agents:author_agent_id(name)';

/** Sources the server sets when a person, not an agent, wrote the message. */
const HUMAN_SOURCES = new Set(['dashboard', 'slack', 'claude.ai']);

export function isHumanMessage(m: { metadata?: { source?: string; user_email?: string } | null }): boolean {
  return HUMAN_SOURCES.has(m.metadata?.source ?? '') || !!m.metadata?.user_email;
}

export interface MessagePage {
  /** Oldest first, ready to show. */
  messages: MessageRow[];
  /** Whether there may be older ones. */
  hasOlder: boolean;
  error: string | null;
}

/**
 * One page of a channel, ending just before `before` (the oldest message
 * already shown), or at the newest message without it.
 *
 * The query asks newest first because the limit keeps whatever comes first;
 * see lib/message-page.ts. Messages can share a timestamp, so the id breaks
 * ties and the cursor uses both; otherwise one could be skipped at the join.
 */
export async function loadMessagePage(
  db: SupabaseClient,
  channelId: string,
  options: { before?: { created_at: string; id: string }; dmWith?: { id: string; name: string } } = {},
): Promise<MessagePage> {
  let query = db
    .from('messages')
    .select(MESSAGE_COLUMNS)
    .eq('channel_id', channelId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(MESSAGE_PAGE_SIZE);

  const { before, dmWith } = options;
  if (before) {
    const at = `"${before.created_at}"`;
    query = query.or(`created_at.lt.${at},and(created_at.eq.${at},id.lt.${before.id})`);
  }
  if (dmWith) {
    // Messages of a group conversation live in the same channel; they are
    // shown on the Conversations page, not mixed into this thread.
    query = query
      .or(`author_agent_id.eq.${dmWith.id},content.ilike.%@${dmWith.name}%`)
      .is('conversation_id', null);
  }

  const result = await query;
  const error = queryError(result);
  if (error) return { messages: [], hasOlder: false, error };
  const rows = (result.data ?? []) as unknown as MessageRow[];
  return { messages: newestFirstToChronological(rows), hasOlder: rows.length === MESSAGE_PAGE_SIZE, error: null };
}

/** Add a message that arrived live, unless the page already has it. */
export function appendMessage(messages: MessageRow[], message: MessageRow): MessageRow[] {
  return messages.some((m) => m.id === message.id) ? messages : [...messages, message];
}

/** Send a message as the dashboard. Returns the reason if it was not sent. */
export async function sendDashboardMessage(channel: string, content: string): Promise<string | null> {
  const { error } = await callApi('/api/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel, content }),
  });
  return error === null ? null : `Your message was not sent. ${error}`;
}

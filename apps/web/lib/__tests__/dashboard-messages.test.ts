import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';
import { appendMessage, isHumanMessage, loadMessagePage, type MessageRow } from '@/lib/dashboard-messages';
import { MESSAGE_PAGE_SIZE } from '@/lib/message-page';
import { saveChannelMetadata } from '@/lib/channel-metadata';

/** Records the calls made on a query and answers with `result`. */
function fakeDb(...results: Array<{ data: unknown; error: { message: string } | null }>) {
  const calls: Array<[string, ...unknown[]]> = [];
  const query: unknown = new Proxy({}, {
    get: (_t, name: string) => {
      if (name === 'then') return (ok: (v: unknown) => unknown) => Promise.resolve(results.shift()).then(ok);
      return (...args: unknown[]) => { calls.push([name, ...args]); return query; };
    },
  });
  return { db: { from: () => query } as unknown as SupabaseClient, calls };
}

const row = (id: string): MessageRow => ({
  id, content: id, created_at: '2026-12-01T00:00:00Z', parent_message_id: null, pinned: false, metadata: null, agents: null,
});

describe('loadMessagePage', () => {
  it('asks for the newest messages and shows them oldest first', async () => {
    const { db, calls } = fakeDb({ data: [row('new'), row('old')], error: null });
    const page = await loadMessagePage(db, 'c');
    expect(calls).toContainEqual(['order', 'created_at', { ascending: false }]);
    expect(page.messages.map((m) => m.id)).toEqual(['old', 'new']);
    expect(page.hasOlder).toBe(false);
  });

  it('offers older messages when the page is full, and continues before the oldest shown', async () => {
    const full = Array.from({ length: MESSAGE_PAGE_SIZE }, (_, i) => row(`m${i}`));
    const { db, calls } = fakeDb({ data: full, error: null });
    const page = await loadMessagePage(db, 'c', { before: { created_at: 'T', id: 'x' } });
    expect(page.hasOlder).toBe(true);
    // Rows sharing the timestamp are split by id, so none is skipped.
    expect(calls).toContainEqual(['or', 'created_at.lt."T",and(created_at.eq."T",id.lt.x)']);
  });

  it('returns the reason when the query fails', async () => {
    const { db } = fakeDb({ data: null, error: { message: 'down' } });
    expect(await loadMessagePage(db, 'c')).toEqual({ messages: [], hasOlder: false, error: 'down' });
  });
});

describe('message helpers', () => {
  it('counts a message from claude.ai as human', () => {
    expect(isHumanMessage({ metadata: { source: 'claude.ai' } })).toBe(true);
    expect(isHumanMessage({ metadata: { source: 'dashboard' } })).toBe(true);
    expect(isHumanMessage({ metadata: null })).toBe(false);
  });

  it('does not show a message twice', () => {
    const list = [row('a')];
    expect(appendMessage(list, row('a'))).toBe(list);
    expect(appendMessage(list, row('b'))).toHaveLength(2);
  });
});

describe('saveChannelMetadata', () => {
  it('keeps the other keys', async () => {
    const { db, calls } = fakeDb({ data: { metadata: { tags: ['x'], keep: 1 } }, error: null }, { data: [{ id: 'c' }], error: null });
    expect(await saveChannelMetadata(db, 'c', { tags: ['y'] })).toBeNull();
    expect(calls).toContainEqual(['update', { metadata: { tags: ['y'], keep: 1 } }]);
  });

  it('writes nothing when the current value could not be read', async () => {
    const { db, calls } = fakeDb({ data: null, error: { message: 'down' } });
    expect(await saveChannelMetadata(db, 'c', { tags: [] })).toBe('down');
    expect(calls.some(([name]) => name === 'update')).toBe(false);
  });

  it('reports a write that row-level security ignored', async () => {
    const { db } = fakeDb({ data: { metadata: null }, error: null }, { data: [], error: null });
    expect(await saveChannelMetadata(db, 'c', { tags: [] })).toMatch(/permission/);
  });
});

import { describe, expect, it } from 'vitest';
import { wakeMessage, type WakeRow } from '../wake-requests.js';

const row = (over: Partial<WakeRow> = {}): WakeRow => ({
  id: 'w-1', kind: 'sender', source: null, content: 'hello', cut: false, tools: null, status: 'pending', decided_by: null,
  slack_channel: null, slack_ts: null, updated_at: '2027-01-02T12:00:00Z',
  agent: { name: 'pc-docs' }, sender: { name: 'nas-a' }, machine: { machine_name: 'pc' }, ...over,
});
const buttons = (r: WakeRow) => (wakeMessage(r).blocks as any[]).filter((b) => b.type === 'actions').flatMap((b) => b.elements.map((e: any) => e.action_id));

describe('wake questions', () => {
  it('names the computer and the session first, and keeps the sender apart', () => {
    for (const [kind, title] of [['work', 'Let a session on pc do this work?'], ['sender', 'Let this message wake a session on pc?']] as const) {
      const { text, blocks } = wakeMessage(row({ kind })) as { text: string; blocks: any[] };
      expect([text, blocks[0].text.text]).toEqual([title, title]);
      const fields = blocks[1].fields.map((f: any) => f.text);
      expect(fields[0]).toMatch(/^Session that would .*: pc-docs$/);
      expect(fields[1]).toBe('Message from: nas-a');
    }
  });
  it('offers "always" for a sender, never for work', () => {
    expect(buttons(row())).toEqual(['wake_once', 'wake_always', 'wake_reject']);
    expect(buttons(row({ kind: 'work', tools: 'Bash' }))).toEqual(['wake_once', 'wake_reject']);
  });
  it('has nothing to tap once answered, except to take "always" back', () => {
    for (const status of ['once', 'used', 'rejected', 'revoked', 'expired'] as const) expect(buttons(row({ status }))).toEqual([]);
    expect(buttons(row({ status: 'always', decided_by: 'U2' }))).toEqual(['wake_revoke']);
  });
  it('shows the whole text as plain text, and says when it was cut', () => {
    const content = `<!channel> *Allowed* ${'x'.repeat(4900)} END`;
    const { text, blocks } = wakeMessage(row({ content, cut: true })) as { text: string; blocks: any[] };
    expect(text).not.toContain('<!channel>');
    const shown = blocks.filter((b) => b.type === 'section' && b.text).map((b) => b.text);
    expect(shown.every((t) => t.type === 'plain_text' && t.text.length <= 3000)).toBe(true);
    expect(shown.map((t) => t.text).join('')).toBe(content);
    expect(JSON.stringify(blocks)).toContain('only the part shown');
    expect(blocks.filter((b) => b.type === 'section' && b.text).every((b) => b.expand)).toBe(true);
    const emoji = `${'x'.repeat(2499)}\u{1f600}end`;
    const parts = (wakeMessage(row({ content: emoji })).blocks as any[]).filter((b) => b.text && b.type === 'section').map((b) => b.text.text);
    expect(parts.join('')).toBe(emoji);
  });
});

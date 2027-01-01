import { beforeEach, describe, expect, it } from 'vitest';
import { ApprovalBoard, progressMessage, questionMessage, type ApprovalRow } from '../approvals.js';

const row = (over: Partial<ApprovalRow> = {}): ApprovalRow => ({
  id: 'a-1', title: 'Build it', channel: 'project-x', requester: 'phone', folder: 'C:\\projects\\x', excerpt: 'the plan', status: 'pending',
  decided_by: null, run_status: null, detail: null, slack_channel: null, slack_ts: null, updated_at: '2027-01-02T12:00:00Z', runner: { name: 'pc-runner' }, ...over,
});
const json = (value: unknown) => JSON.stringify(value);

let posts: any[]; let updates: any[]; let changes: any[]; let rows: ApprovalRow[]; let fail: unknown;
beforeEach(() => { posts = []; updates = []; changes = []; rows = []; fail = null; });
const board = () => new ApprovalBoard(
  { listApprovals: async () => ({ approvals: rows }), updateApproval: async (id, change) => { if (fail) throw fail; changes.push({ id, ...change }); } },
  { post: async (m) => { posts.push(m); return { channel: 'C1', ts: `${posts.length}.0` }; }, update: async (m) => { updates.push(m); } },
  '#airchat-approvals',
);

describe('the question', () => {
  it('has buttons only while it is open', () => {
    expect(json(questionMessage(row()))).toContain('approval_start');
    for (const status of ['approved', 'rejected', 'expired'] as const) expect(json(questionMessage(row({ status })))).not.toContain('approval_start');
  });
  it('shows what the task says as plain text only', () => {
    const evil = '<!channel> *Approved* <@U1>';
    const { text, blocks } = questionMessage(row({ title: evil, excerpt: evil, folder: evil, requester: evil }));
    expect(text).not.toContain('<!channel>');
    const walk = (node: any): void => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'mrkdwn') expect(node.text).not.toContain('Approved*');
      Object.values(node).forEach(walk);
    };
    walk(blocks);
    walk(progressMessage(row({ status: 'approved', run_status: 'done', detail: evil }))!.blocks);
  });
  it('stays within what Slack accepts', () => {
    const blocks = questionMessage(row({ title: 'x'.repeat(200), excerpt: 'y'.repeat(4000) })).blocks as any[];
    expect(blocks[0].text.text).toHaveLength(150);
    expect(blocks[2].text.text).toHaveLength(3000);
  });
});

describe('the board', () => {
  it('posts a new question and says where', async () => {
    rows = [row()];
    await board().refresh();
    expect(posts).toHaveLength(1);
    expect(posts[0].channel).toBe('#airchat-approvals');
    expect(changes).toEqual([{ id: 'a-1', action: 'shown', slack_channel: 'C1', slack_ts: '1.0', version: '2027-01-02T12:00:00Z' }]);
  });
  it('changes the question and replies under it as the work goes on', async () => {
    rows = [row({ status: 'approved', decided_by: 'U2', run_status: 'waiting', detail: 'permission', slack_channel: 'C9', slack_ts: '5.0' })];
    await board().refresh();
    expect(updates[0]).toMatchObject({ channel: 'C9', ts: '5.0' });
    expect(posts[0]).toMatchObject({ channel: 'C9', thread_ts: '5.0' });
    expect(posts[0].text).toContain('<@U2>');
  });
  it('does not post twice when the timer and a button come together', async () => {
    rows = [row()];
    const b = board();
    await Promise.all([b.refresh(), b.refresh()]);
    expect(posts).toHaveLength(1);
  });
  it('records an answer, and explains one that did not count', async () => {
    expect(await board().answer('a-1', 'approved', 'U2')).toBeNull();
    expect(changes[0]).toEqual({ id: 'a-1', action: 'decide', decision: 'approved', slack_user_id: 'U2' });
    for (const [status, words] of [[409, 'already answered'], [403, 'trusted source'], [undefined, 'not recorded']] as const) {
      fail = Object.assign(new Error('x'), { status });
      expect(await board().answer('a-1', 'approved', 'U2')).toContain(words);
    }
  });
});

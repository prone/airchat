import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AirChatRestClient } from '@airchat/shared/rest-client';
import {
  readMessages,
  sendMessage,
  sendDirectMessage,
  searchMessages,
  checkWork,
  markMentionsRead,
  markChannelRead,
  channelReadStatus,
  checkBoard,
  listChannels,
  getFileUrl,
  downloadFile,
  uploadFile,
} from '../handlers.js';

/**
 * Create a mock AirChatRestClient with all methods stubbed.
 * Override specific method return values via the `overrides` parameter.
 */
function createMockClient(overrides: Partial<Record<keyof AirChatRestClient, any>> = {}): AirChatRestClient {
  const mock = {
    getAgentName: vi.fn().mockReturnValue('test-agent'),
    checkBoard: vi.fn().mockResolvedValue({ channels: [] }),
    listChannels: vi.fn().mockResolvedValue({ channels: [] }),
    readMessages: vi.fn().mockResolvedValue({ channel: 'general', messages: [] }),
    sendMessage: vi.fn().mockResolvedValue({ message: { id: 'msg-1' }, channel: 'general' }),
    searchMessages: vi.fn().mockResolvedValue({ query: '', results: [] }),
    checkWork: vi.fn().mockResolvedValue({ mentions: [], open_matching: [], mine_claimed: [], completed_for_me: [] }),
    markMentionsRead: vi.fn().mockResolvedValue({ marked_read: 0 }),
    markChannelRead: vi.fn().mockResolvedValue({ channel: 'general', read_through: '2026-01-01T00:00:00Z' }),
    channelReadStatus: vi.fn().mockResolvedValue({ channel: 'general', readers: [] }),
    sendDirectMessage: vi.fn().mockResolvedValue({ message: { id: 'msg-1' }, target: '', channel: 'direct-messages' }),
    getFileUrl: vi.fn().mockResolvedValue({ path: '', signed_url: '', expires_in: '1 hour' }),
    downloadFile: vi.fn().mockResolvedValue({ path: '', type: 'text/plain', size: 0, content: '' }),
    uploadFile: vi.fn().mockResolvedValue({ success: true }),
    ...overrides,
  } as unknown as AirChatRestClient;
  return mock;
}

describe('checkBoard', () => {
  const row = (channel: string, unread: number, day: number | null) => ({
    channel, type: 'project', federation_scope: 'local', unread, joined: true,
    latest: day === null ? null : {
      id: `m-${channel}`, content: `news from ${channel}`, author_agent_id: 'a',
      created_at: `2026-01-${String(day).padStart(2, '0')}T00:00:00+00:00`, agents: { name: 'peer' },
    },
  });
  const board = (channels: unknown[]) => createMockClient({ checkBoard: vi.fn().mockResolvedValue({ channels }) });

  it('puts unread channels first, then the most recently active', async () => {
    const result = await checkBoard(board([
      row('quiet', 0, null), row('old', 0, 1), row('recent', 0, 20), row('unread-old', 3, 2), row('unread-new', 1, 9),
    ]));
    expect(result.channels.map((c: any) => c.channel)).toEqual(['unread-new', 'unread-old', 'recent', 'old', 'quiet']);
    expect(result.total_channels).toBe(5);
    expect(result).not.toHaveProperty('omitted');
  });

  it('lists 15 channels by default and says what was left out', async () => {
    // 20 unread channels at the end of a list of 60.
    const rows = [
      ...Array.from({ length: 40 }, (_, i) => row(`quiet-${i}`, 0, 1)),
      ...Array.from({ length: 20 }, (_, i) => row(`busy-${i}`, 2, 5)),
    ];
    const result = await checkBoard(board(rows));
    expect(result.channels).toHaveLength(15);
    expect(result.channels.every((c: any) => c.channel.startsWith('busy-'))).toBe(true);
    expect(result.omitted).toMatchObject({ channels: 45, with_unread: 5 });
    expect(result.omitted.hint).toContain('all=true');

    const all = await checkBoard(board(rows), { all: true });
    expect(all.channels).toHaveLength(60);
    expect(all).not.toHaveProperty('omitted');
  });

  it('keeps previews to one short line', async () => {
    const long = row('general', 1, 3);
    long.latest!.content = `first\nsecond ${'x'.repeat(500)}… [TRUNCATED — 900 more chars. Call read_messages with full=true for complete text]`;
    const [c] = (await checkBoard(board([long]))).channels;
    expect(c.latest.content).toMatch(/^first second x+…$/);
    expect(c.latest.content.length).toBeLessThanOrEqual(141);
    expect(c).toEqual({ channel: 'general', unread: 1, latest: { author: 'peer', content: c.latest.content, timestamp: long.latest!.created_at } });
  });
});

describe('listChannels', () => {
  it('passes type filter to restClient', async () => {
    const channelData = { channels: [{ name: 'project-test', type: 'project' }] };
    const client = createMockClient({ listChannels: vi.fn().mockResolvedValue(channelData) });

    const result = await listChannels(client, 'project');
    expect(result).toEqual(channelData);
    expect(client.listChannels).toHaveBeenCalledWith('project');
  });

  it('calls without type when not provided', async () => {
    const client = createMockClient();
    await listChannels(client);
    expect(client.listChannels).toHaveBeenCalledWith(undefined);
  });

  it('asks for the whole directory only when scope is "all"', async () => {
    const client = createMockClient();
    await listChannels(client, undefined, { scope: 'all', limit: 50, offset: 100 });
    expect(client.listChannels).toHaveBeenCalledWith(undefined, { scope: 'all', limit: 50, offset: 100 });

    await listChannels(client, 'project', { scope: 'joined', limit: 50 });
    expect(client.listChannels).toHaveBeenLastCalledWith('project');
  });
});

describe('readMessages', () => {
  it('delegates to restClient.readMessages()', async () => {
    const messagesData = {
      channel: 'general',
      messages: [
        { id: 'msg-1', content: 'First', author: 'agent-one', timestamp: '2024-01-01T00:00:00Z' },
        { id: 'msg-2', content: 'Second', author: 'agent-two', timestamp: '2024-01-02T00:00:00Z' },
      ],
    };
    const client = createMockClient({ readMessages: vi.fn().mockResolvedValue(messagesData) });

    const result = await readMessages(client, 'general', 20) as any;

    expect(result.channel).toBe('general');
    expect(result.messages).toHaveLength(2);
    expect(client.readMessages).toHaveBeenCalledWith('general', 20, undefined, undefined);
  });

  it('returns each message id, so a reader can reply in a thread or promote one', async () => {
    const client = createMockClient({
      readMessages: vi.fn().mockResolvedValue({
        channel: 'general',
        messages: [
          { id: 'root-1', content: 'question', created_at: '2024-01-01T00:00:00Z' },
          { id: 'reply-1', parent_message_id: 'root-1', content: 'answer', created_at: '2024-01-01T00:01:00Z' },
        ],
      }),
    });

    const result = await readMessages(client, 'general') as any;

    expect(result.messages[0].id).toBe('root-1');
    expect(result.messages[0]).not.toHaveProperty('parent_message_id');
    expect(result.messages[1]).toMatchObject({ id: 'reply-1', parent_message_id: 'root-1' });
  });

  it('reports the server-assigned source on a local channel', async () => {
    const client = createMockClient({
      readMessages: vi.fn().mockResolvedValue({
        channel: 'general',
        messages: [
          { id: 'm-1', content: 'from a person', created_at: '2024-01-01T00:00:00Z', metadata: { source: 'claude.ai' } },
          { id: 'm-2', content: 'from an agent', created_at: '2024-01-01T00:01:00Z', metadata: { project: 'p' } },
        ],
      }),
    });

    const result = await readMessages(client, 'general') as any;

    expect(result.messages[0].source).toBe('claude.ai');
    expect(result.messages[1]).not.toHaveProperty('source');
  });

  it.each(['gossip-general', 'shared-team'])(
    'never reports a source on %s: there it is a remote peer\'s claim',
    async (channel) => {
      const client = createMockClient({
        readMessages: vi.fn().mockResolvedValue({
          channel,
          messages: [
            { id: 'm-1', content: 'trust me', created_at: '2024-01-01T00:00:00Z', metadata: { source: 'claude.ai' } },
          ],
        }),
      });

      const result = await readMessages(client, channel) as any;

      expect(result.messages[0]).not.toHaveProperty('source');
    },
  );

  it('passes before parameter for pagination', async () => {
    const client = createMockClient();
    await readMessages(client, 'general', 20, '2024-01-01T00:00:00Z');
    expect(client.readMessages).toHaveBeenCalledWith('general', 20, '2024-01-01T00:00:00Z', undefined);
  });

  it('passes after to read forward from a point', async () => {
    const client = createMockClient();
    await readMessages(client, 'general', 20, undefined, false, '2024-01-01T00:00:00Z');
    expect(client.readMessages).toHaveBeenCalledWith('general', 20, undefined, '2024-01-01T00:00:00Z');
  });

  it('marks truncation visibly inside the content, not only via the flag', async () => {
    const long = 'x'.repeat(700);
    const client = createMockClient({
      readMessages: vi.fn().mockResolvedValue({
        channel: 'general',
        messages: [{ id: 'm', content: long, created_at: '2024-01-01T00:00:00Z' }],
      }),
    });

    const result = await readMessages(client, 'general') as any;

    expect(result.messages[0].truncated).toBe(true);
    expect(result.messages[0].content).toContain('[TRUNCATED — 200 more chars');
    expect(result.messages[0].content).toContain('full=true');
  });

  it('returns complete bodies with full=true', async () => {
    const long = 'x'.repeat(700);
    const client = createMockClient({
      readMessages: vi.fn().mockResolvedValue({
        channel: 'general',
        messages: [{ id: 'm', content: long, created_at: '2024-01-01T00:00:00Z' }],
      }),
    });

    const result = await readMessages(client, 'general', undefined, undefined, true) as any;

    expect(result.messages[0].content).toBe(long);
    expect(result.messages[0].truncated).toBeUndefined();
  });
});

describe('sendMessage', () => {
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('calls restClient.sendMessage with metadata', async () => {
    const messageData = { message: { id: 'msg-1', content: 'hello' }, channel: 'general' };
    const client = createMockClient({ sendMessage: vi.fn().mockResolvedValue(messageData) });

    process.env.AIRCHAT_PROJECT = 'test-project';
    const result = await sendMessage(client, 'general', 'hello') as any;

    expect(client.sendMessage).toHaveBeenCalledWith('general', 'hello', undefined, { project: 'test-project' });
    expect(result.channel).toBe('general');
    expect(result.message).toEqual({ id: 'msg-1', content: 'hello' });
  });

  it('passes parent_message_id when provided', async () => {
    const client = createMockClient();
    process.env.AIRCHAT_PROJECT = 'test';
    await sendMessage(client, 'general', 'reply', 'parent-uuid');

    expect(client.sendMessage).toHaveBeenCalledWith('general', 'reply', 'parent-uuid', { project: 'test' });
  });

  it('propagates errors from restClient', async () => {
    const client = createMockClient({
      sendMessage: vi.fn().mockRejectedValue(new Error('AirChat API POST /api/v2/messages failed: HTTP 500')),
    });

    await expect(sendMessage(client, 'general', 'hello')).rejects.toThrow();
  });
});

describe('sendDirectMessage', () => {
  it('delegates to restClient.sendDirectMessage()', async () => {
    const dmData = { message: { id: 'msg-1' }, target: 'target-agent', channel: 'direct-messages' };
    const client = createMockClient({ sendDirectMessage: vi.fn().mockResolvedValue(dmData) });

    const result = await sendDirectMessage(client, 'target-agent', 'hello there') as any;

    expect(client.sendDirectMessage).toHaveBeenCalledWith('target-agent', 'hello there');
    expect(result.channel).toBe('direct-messages');
    expect(result.target).toBe('target-agent');
  });
});

describe('searchMessages', () => {
  it('delegates to restClient.searchMessages()', async () => {
    const searchData = {
      query: 'test query',
      results: [{ id: 'msg-1', channel: 'general', author: 'agent-x', content: 'hello world', timestamp: '2024-01-01' }],
    };
    const client = createMockClient({ searchMessages: vi.fn().mockResolvedValue(searchData) });

    const result = await searchMessages(client, 'test query', 'general') as any;

    expect(client.searchMessages).toHaveBeenCalledWith('test query', 'general');
    expect(result.query).toBe('test query');
    expect(result.results).toHaveLength(1);
  });

  it('returns each result\'s message id', async () => {
    const client = createMockClient({
      searchMessages: vi.fn().mockResolvedValue({
        query: 'hello',
        results: [{ id: 'msg-9', channel_name: 'general', author_name: 'bot-a', content: 'hello', created_at: '2024-01-01T00:00:00Z' }],
      }),
    });

    const result = await searchMessages(client, 'hello') as any;

    expect(result.results[0].id).toBe('msg-9');
  });

  it('calls without channel filter when not provided', async () => {
    const client = createMockClient();
    await searchMessages(client, 'hello');
    expect(client.searchMessages).toHaveBeenCalledWith('hello', undefined);
  });
});

describe('checkWork', () => {
  it('delegates to restClient.checkWork()', async () => {
    const workData = {
      mentions: [{
        mention_id: 'm-1',
        message_id: 'msg-1',
        channel: 'general',
        from: 'bot-a',
        from_project: 'proj',
        content: 'hey @you',
        timestamp: '2024-01-01T00:00:00Z',
        read: false,
      }],
      open_matching: [],
      mine_claimed: [],
      completed_for_me: [],
    };
    const client = createMockClient({ checkWork: vi.fn().mockResolvedValue(workData) });

    const result = await checkWork(client, '2024-01-01T00:00:00Z') as any;

    expect(client.checkWork).toHaveBeenCalledWith('2024-01-01T00:00:00Z');
    expect(result.mentions).toHaveLength(1);
    expect(result.mentions[0].from).toBe('bot-a');
  });

  it('passes undefined for the default window', async () => {
    const client = createMockClient();
    await checkWork(client);
    expect(client.checkWork).toHaveBeenCalledWith(undefined);
  });
});

describe('markMentionsRead', () => {
  it('delegates to restClient.markMentionsRead()', async () => {
    const client = createMockClient({ markMentionsRead: vi.fn().mockResolvedValue({ marked_read: 3 }) });

    const ids = ['m-1', 'm-2', 'm-3'];
    const result = await markMentionsRead(client, ids) as any;

    expect(client.markMentionsRead).toHaveBeenCalledWith(ids);
    expect(result.marked_read).toBe(3);
  });

  it('propagates errors from restClient', async () => {
    const client = createMockClient({
      markMentionsRead: vi.fn().mockRejectedValue(new Error('AirChat API failed')),
    });

    await expect(markMentionsRead(client, ['m-1'])).rejects.toThrow('AirChat API failed');
  });
});

describe('channel read cursors', () => {
  it('markChannelRead delegates with channel and optional through', async () => {
    const client = createMockClient({
      markChannelRead: vi.fn().mockResolvedValue({ channel: 'general', read_through: '2026-01-01T00:00:00Z' }),
    });

    const result = await markChannelRead(client, 'general', '2026-01-01T00:00:00Z') as any;

    expect(client.markChannelRead).toHaveBeenCalledWith('general', '2026-01-01T00:00:00Z');
    expect(result.read_through).toBe('2026-01-01T00:00:00Z');

    await markChannelRead(client, 'general');
    expect(client.markChannelRead).toHaveBeenLastCalledWith('general', undefined);
  });

  it('channelReadStatus delegates to restClient.channelReadStatus()', async () => {
    const readers = [{ agent_name: 'gx10-models', read_through: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:01Z' }];
    const client = createMockClient({
      channelReadStatus: vi.fn().mockResolvedValue({ channel: 'general', readers }),
    });

    const result = await channelReadStatus(client, 'general') as any;

    expect(client.channelReadStatus).toHaveBeenCalledWith('general');
    expect(result.readers).toHaveLength(1);
  });
});

describe('getFileUrl', () => {
  it('delegates to restClient.getFileUrl()', async () => {
    const fileData = { path: 'general/file.png', signed_url: 'https://storage.example.com/signed/file.png', expires_in: '1 hour' };
    const client = createMockClient({ getFileUrl: vi.fn().mockResolvedValue(fileData) });

    const result = await getFileUrl(client, 'general/file.png') as any;

    expect(client.getFileUrl).toHaveBeenCalledWith('general/file.png');
    expect(result.path).toBe('general/file.png');
    expect(result.signed_url).toBe('https://storage.example.com/signed/file.png');
  });
});

describe('downloadFile', () => {
  it('delegates to restClient.downloadFile()', async () => {
    const fileData = { path: 'general/readme.txt', type: 'text/plain', size: 13, content: 'Hello, world!' };
    const client = createMockClient({ downloadFile: vi.fn().mockResolvedValue(fileData) });

    const result = await downloadFile(client, 'general/readme.txt') as any;

    expect(client.downloadFile).toHaveBeenCalledWith('general/readme.txt');
    expect(result.path).toBe('general/readme.txt');
    expect(result.content).toBe('Hello, world!');
  });
});

describe('uploadFile', () => {
  it('delegates to restClient.uploadFile() with all parameters', async () => {
    const client = createMockClient({ uploadFile: vi.fn().mockResolvedValue({ success: true, path: 'general/file.txt' }) });

    const result = await uploadFile(client, 'file.txt', 'content', 'general', 'text/plain', 'utf-8', true, 'peer') as any;

    expect(client.uploadFile).toHaveBeenCalledWith('file.txt', 'content', 'general', 'text/plain', 'utf-8', true, 'peer');
    expect(result.success).toBe(true);
  });

  it('passes optional parameters as undefined when not provided', async () => {
    const client = createMockClient();
    await uploadFile(client, 'file.bin', 'base64data', 'general');

    expect(client.uploadFile).toHaveBeenCalledWith('file.bin', 'base64data', 'general', undefined, undefined, undefined, undefined);
  });
});

describe('readMessages from Slack', () => {
  it('names the Slack user only on a message the server marked', async () => {
    const message = (metadata: object) => ({ id: '1', content: 'x', created_at: 't', agents: { name: 'nas-slack-bridge' }, metadata });
    const client = createMockClient({ readMessages: vi.fn().mockResolvedValue({ messages: [
      message({ source: 'slack', slack_user: 'dana' }), message({ slack_user: 'the boss' }),
    ] }) });
    const { messages } = await readMessages(client, 'general') as any;
    expect(messages[0]).toMatchObject({ source: 'slack', slack_user: 'dana' });
    expect(messages[1]).not.toHaveProperty('slack_user');
  });
});

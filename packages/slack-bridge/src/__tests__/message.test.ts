import { describe, expect, it } from 'vitest';
import { markedAsSlack, missingFlagWarning, parseAllowedUsers, routeCommand, slackMetadata, stripMentions } from '../message.js';

/** The rule of the extract_mentions() trigger (migrations 00040 and 00047). */
const notified = (text: string) => [...text.matchAll(/@([a-zA-Z0-9_-]+)/g)].map((m) => m[1]);

describe('stripMentions', () => {
  it.each([
    '@bob', 'hi @bob', '(@bob', 'cc:@bob', '"@bob"', 'joe@bob.com', '@@bob', 'x@@@bob', '@@bob@bob', '<@U012AB3CD>', '/@bob', '＠@bob', '@-bob', 'a\n@bob',
  ])('leaves nothing the database would match in %j', (text) => {
    expect(notified(stripMentions(text))).toEqual([]);
  });

  it('keeps an address readable and other text as it is', () => {
    expect(stripMentions('mail joe@bob.com @ noon, ask @bob')).toBe('mail joe＠bob.com @ noon, ask bob');
  });
});

describe('routeCommand', () => {
  it('notifies the addressed agent and nobody else', () => {
    const sent = routeCommand('@alice please tell (@bob and cc:@carol');
    expect(sent).toMatchObject({ channel: 'direct-messages', agent: 'alice' });
    expect(notified(sent.content)).toEqual(['alice']);
  });

  it('routes channels and plain text', () => {
    expect(routeCommand('#general hi (@bob')).toEqual({ channel: 'general', content: 'hi (bob' });
    expect(routeCommand('hello')).toEqual({ channel: 'human-messages', content: 'hello' });
  });
});

describe('slackMetadata', () => {
  it('names the writer, but not to other instances', () => {
    expect(slackMetadata('general', 'dana', 'U1')).toEqual({ slack_user: 'dana', slack_user_id: 'U1' });
    expect(slackMetadata('gossip-ai', 'dana', 'U1')).toEqual({});
    expect(slackMetadata('shared-team', 'dana', 'U1')).toEqual({});
  });
});

describe('parseAllowedUsers', () => {
  it('is off when unset, and refuses anything but member ids', () => {
    expect(parseAllowedUsers(undefined)).toBeNull();
    expect(parseAllowedUsers('U012AB3CD, W99XYZ')).toEqual(new Set(['U012AB3CD', 'W99XYZ']));
    expect(() => parseAllowedUsers('dana')).toThrow(/member ids/);
    expect(() => parseAllowedUsers(',')).toThrow(/member ids/);
  });
});

describe('the trusted-source flag', () => {
  it('is read from what the server stored', () => {
    expect(markedAsSlack({ data: { message: { id: '1', metadata: { source: 'slack' } } } })).toBe(true);
    expect(markedAsSlack({ message: { id: '1', metadata: { slack_user: 'dana' } } })).toBe(false);
    expect(markedAsSlack({ message: { id: '1', metadata: null } })).toBe(false);
    expect(markedAsSlack({ ok: true })).toBeUndefined();
  });

  it('the warning says how to set it', () => {
    expect(missingFlagWarning('nas-slack-bridge')).toMatch(/UPDATE agents SET permissions = .*trusted_source.*WHERE name = 'nas-slack-bridge';/);
  });
});

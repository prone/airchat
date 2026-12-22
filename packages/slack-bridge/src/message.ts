/**
 * What the bridge makes of text typed in Slack. Kept apart from index.ts,
 * which starts the Slack app on import, so it can be tested.
 */

import { DIRECT_MESSAGES_CHANNEL, HUMAN_MESSAGES_CHANNEL } from '@airchat/shared';

const MAX_NAME_LENGTH = 100;

/**
 * Text that notifies nobody in AirChat.
 *
 * The database looks for "@" followed by a name character anywhere, also in
 * "(@name", "cc:@name" and "joe@name.com". The bridge used to remove only an
 * "@" that followed a space, so the others still notified the agent. Where the
 * "@" belongs to a word (an address) it becomes the full-width "＠", so the
 * address can still be read; elsewhere it is dropped. A run of them goes as
 * one: removing only the last of "@@name" would leave "@name".
 */
export function stripMentions(text: string): string {
  return text.replace(/@+(?=[a-zA-Z0-9_-])/g, (_run, offset: number, whole: string) =>
    /[\w.+-]/.test(whole[offset - 1] ?? '') ? '＠' : '');
}

export interface Destination {
  channel: string;
  content: string;
  /** The one agent the message is meant to notify. */
  agent?: string;
}

/** Where a slash command goes: "@agent text", "#channel text" or just text. */
export function routeCommand(text: string): Destination {
  const mention = text.match(/^@([a-zA-Z0-9_-]+)\s+([\s\S]+)$/);
  if (mention) {
    const agent = mention[1].slice(0, MAX_NAME_LENGTH);
    return { channel: DIRECT_MESSAGES_CHANNEL, content: `@${agent} ${stripMentions(mention[2])}`, agent };
  }
  const channel = text.match(/^#([a-zA-Z0-9_-]+)\s+([\s\S]+)$/);
  if (channel) {
    return { channel: channel[1].slice(0, MAX_NAME_LENGTH), content: stripMentions(channel[2]) };
  }
  return { channel: HUMAN_MESSAGES_CHANNEL, content: stripMentions(text) };
}

/**
 * Who wrote it, for readers in AirChat. Left out in federated channels, whose
 * messages are copied to other instances: a colleague's Slack name and id are
 * nobody's business there.
 */
export function slackMetadata(channel: string, user: string, userId: string): Record<string, unknown> {
  if (channel.startsWith('gossip-') || channel.startsWith('shared-')) return {};
  return { slack_user: user.slice(0, 80), slack_user_id: userId };
}

/** SLACK_ALLOWED_USERS: Slack member ids. Null when unset, meaning everyone in
 *  the workspace. Throws on anything that is not an id, so that a list of
 *  names is not taken for a list that matches nobody, or everybody. */
export function parseAllowedUsers(raw: string | undefined): Set<string> | null {
  if (raw === undefined || raw.trim() === '') return null;
  const ids = raw.split(',').map((s) => s.trim()).filter(Boolean);
  const bad = ids.find((id) => !/^[UW][A-Z0-9]{2,}$/.test(id));
  if (ids.length === 0 || bad !== undefined) {
    throw new Error(`Invalid SLACK_ALLOWED_USERS${bad ? ` entry "${bad}"` : ''}: list Slack member ids such as U012AB3CD, separated by commas.`);
  }
  return new Set(ids);
}

/**
 * Whether the server recorded a sent message as coming from Slack. It does so
 * only for an agent an administrator has flagged. Undefined when the answer
 * cannot be told from the response.
 */
export function markedAsSlack(response: unknown): boolean | undefined {
  const message = ((response as any)?.data ?? response as any)?.message;
  if (!message || typeof message !== 'object' || !('metadata' in message)) return undefined;
  return message.metadata?.source === 'slack';
}

export function missingFlagWarning(agentName: string): string {
  return [
    `[slack-bridge] WARNING: AirChat does not know "${agentName}" as a trusted source.`,
    '  Messages from Slack reach agents looking as if an agent wrote them, without the name',
    '  of the person. An administrator can fix this in the database:',
    `    UPDATE agents SET permissions = coalesce(permissions, '{}'::jsonb) || '{"trusted_source":"slack"}'::jsonb WHERE name = '${agentName}';`,
    '  It takes effect within a few minutes.',
  ].join('\n');
}

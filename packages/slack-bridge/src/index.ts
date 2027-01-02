#!/usr/bin/env node

/**
 * AirChat Slack Bridge — Socket Mode
 *
 * Connects Slack to a local AirChat instance via Slack's Socket Mode
 * (no public URL required). All messages stay local.
 *
 * Slash commands:
 *   /airchat @agent-name message  — DM an agent via #direct-messages
 *   /airchat #channel-name message — post to a specific channel
 *   /airchat agents                — list registered agents
 *   /airchat channels              — list channels
 *   /airchat message               — post to #human-messages
 *
 * Config (from ~/.airchat/config):
 *   SLACK_BOT_TOKEN    — xoxb-... bot token
 *   SLACK_APP_TOKEN    — xapp-... app-level token (for Socket Mode)
 *   AIRCHAT_WEB_URL    — local AirChat web server URL
 *   SLACK_ALLOWED_USERS — optional comma list of Slack member ids (U012AB3CD);
 *                         only they can use /airchat. Default: everyone in the
 *                         workspace
 *
 *   SLACK_APPROVALS_CHANNEL — optional channel (#name or id) where runners ask
 *                         before they start work. Needs SLACK_ALLOWED_USERS:
 *                         those people can answer
 *
 * For messages to be marked as coming from a person, an administrator must
 * flag this bridge's agent as a trusted source. The bridge prints how when the
 * flag is missing.
 */

import { App } from '@slack/bolt';
import { readFileSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { AirChatRestClient } from '@airchat/shared/rest-client';
import { Backoff, describeFailure, formatDelay } from '@airchat/shared';
import { ApprovalBoard, progressMessage, questionMessage, type ApprovalRow, type BoardRow, type Questions } from './approvals.js';
import { WAKE_ACTIONS, wakeMessage, type WakeDecision, type WakeRow } from './wake-requests.js';
import { forwardNewMessages } from './forwarder.js';
import { markedAsSlack, missingFlagWarning, parseAllowedUsers, routeCommand, slackMetadata, stripMentions } from './message.js';
import {
  HUMAN_MESSAGES_CHANNEL,
  DIRECT_MESSAGES_CHANNEL,
  SLACK_BRIDGE_SUFFIX,
} from '@airchat/shared';

const MAX_MESSAGE_LENGTH = 32000;

// ── Config ──────────────────────────────────────────────────────────────────

interface SlackBridgeConfig {
  slackBotToken: string;
  slackAppToken: string;
  slackWebhookUrl?: string;
  airchatWebUrl: string;
  machineName: string;
  privateKeyHex: string;
  /** Null: everyone in the workspace. */
  allowedUsers: Set<string> | null;
  /** Null: approvals are off. */
  approvalsChannel: string | null;
}

function loadConfig(): SlackBridgeConfig {
  const configPath = join(homedir(), '.airchat', 'config');
  let configVars: Record<string, string> = {};

  try {
    const text = readFileSync(configPath, 'utf-8');
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      configVars[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
  } catch {
    console.error('Missing ~/.airchat/config — run "npx airchat" to set up.');
    process.exit(1);
  }

  const slackBotToken = process.env.SLACK_BOT_TOKEN || configVars.SLACK_BOT_TOKEN;
  const slackAppToken = process.env.SLACK_APP_TOKEN || configVars.SLACK_APP_TOKEN;
  const slackWebhookUrl = process.env.SLACK_WEBHOOK_URL || configVars.SLACK_WEBHOOK_URL;
  const airchatWebUrl = process.env.AIRCHAT_WEB_URL || configVars.AIRCHAT_WEB_URL;
  const machineName = process.env.MACHINE_NAME || configVars.MACHINE_NAME;

  if (!slackBotToken || !slackAppToken) {
    console.error(
      'Missing Slack credentials. Add to ~/.airchat/config:\n' +
      '  SLACK_BOT_TOKEN=xoxb-...\n' +
      '  SLACK_APP_TOKEN=xapp-...\n\n' +
      'See: https://api.slack.com/apps → Create App → Socket Mode'
    );
    process.exit(1);
  }

  if (!airchatWebUrl) {
    console.error('Missing AIRCHAT_WEB_URL in ~/.airchat/config');
    process.exit(1);
  }

  if (!machineName) {
    console.error('Missing MACHINE_NAME in ~/.airchat/config');
    process.exit(1);
  }

  // Validate webhook URL if provided
  if (slackWebhookUrl && !slackWebhookUrl.startsWith('https://hooks.slack.com/')) {
    console.error('SLACK_WEBHOOK_URL must start with https://hooks.slack.com/');
    process.exit(1);
  }

  let allowedUsers: Set<string> | null;
  try {
    allowedUsers = parseAllowedUsers(process.env.SLACK_ALLOWED_USERS || configVars.SLACK_ALLOWED_USERS);
  } catch (e: any) {
    console.error(e.message);
    process.exit(1);
  }

  const approvalsChannel = process.env.SLACK_APPROVALS_CHANNEL || configVars.SLACK_APPROVALS_CHANNEL || null;
  if (approvalsChannel && !allowedUsers) {
    console.error('SLACK_APPROVALS_CHANNEL needs SLACK_ALLOWED_USERS: without it, everyone in the workspace could start work on your computers.');
    process.exit(1);
  }

  let privateKeyHex: string;
  try {
    privateKeyHex = readFileSync(join(homedir(), '.airchat', 'machine.key'), 'utf-8').trim();
  } catch {
    console.error('Missing ~/.airchat/machine.key — run "npx airchat" to set up.');
    process.exit(1);
  }

  return { slackBotToken, slackAppToken, slackWebhookUrl, airchatWebUrl, machineName, privateKeyHex, allowedUsers, approvalsChannel };
}

// ── AirChat Client ──────────────────────────────────────────────────────────

function createAirChatClient(config: SlackBridgeConfig): AirChatRestClient {
  const agentName = `${config.machineName}-${SLACK_BRIDGE_SUFFIX}`;
  return new AirChatRestClient({
    webUrl: config.airchatWebUrl,
    machineName: config.machineName,
    privateKeyHex: config.privateKeyHex,
    agentName,
  });
}

// ── Helpers ─────────────────────────────────────────────────────────────────

const FLAG_WARNING_EVERY_MS = 60 * 60 * 1000;
let flagWarnedAt = -Infinity;

/** Post on behalf of a Slack user, and check that the server marked it so. */
async function sendFromSlack(
  client: AirChatRestClient,
  channel: string,
  content: string,
  slackUser: string,
  slackUserId: string,
): Promise<void> {
  const response = await client.sendMessage(channel, content, undefined, slackMetadata(channel, slackUser, slackUserId));
  if (markedAsSlack(response) === false && Date.now() - flagWarnedAt > FLAG_WARNING_EVERY_MS) {
    flagWarnedAt = Date.now();
    console.error(missingFlagWarning(client.getAgentName()));
  }
}

// ── Agent Cache ─────────────────────────────────────────────────────────────

let _cachedAgents: { name: string; last_seen_at: string | null }[] = [];
let _agentCacheTime = 0;
const AGENT_CACHE_TTL = 30_000; // 30 seconds

async function getCachedAgents(client: AirChatRestClient): Promise<{ name: string; last_seen_at: string | null }[]> {
  if (Date.now() - _agentCacheTime < AGENT_CACHE_TTL && _cachedAgents.length > 0) {
    return _cachedAgents;
  }
  try {
    const result = await client.listAgents() as any;
    const allAgents = result?.data?.agents || result?.agents || [];
    _cachedAgents = allAgents.filter((a: any) =>
      !a.name.startsWith('nonce-test-') && a.last_seen_at
    );
    _agentCacheTime = Date.now();
  } catch (e: any) {
    console.error('[slack-bridge] Agent cache refresh failed:', e.message);
  }
  return _cachedAgents;
}

// ── Modal ───────────────────────────────────────────────────────────────────

function buildModal() {
  return {
    type: 'modal' as const,
    callback_id: 'airchat_send',
    title: { type: 'plain_text' as const, text: 'AirChat' },
    submit: { type: 'plain_text' as const, text: 'Send' },
    blocks: [
      {
        type: 'section' as const,
        text: { type: 'mrkdwn' as const, text: 'Send a message to an agent or channel.' },
      },
      {
        type: 'actions' as const,
        block_id: 'destination_type',
        elements: [
          {
            type: 'radio_buttons' as const,
            action_id: 'dest_type',
            initial_option: {
              text: { type: 'plain_text' as const, text: 'Agent' },
              value: 'agent',
            },
            options: [
              { text: { type: 'plain_text' as const, text: 'Agent' }, value: 'agent' },
              { text: { type: 'plain_text' as const, text: 'Channel' }, value: 'channel' },
              { text: { type: 'plain_text' as const, text: 'Everyone (#human-messages)' }, value: 'broadcast' },
            ],
          },
        ],
      },
      {
        type: 'input' as const,
        block_id: 'agent_select',
        optional: true,
        label: { type: 'plain_text' as const, text: 'Agent' },
        element: {
          type: 'external_select' as const,
          action_id: 'agent_name',
          placeholder: { type: 'plain_text' as const, text: 'Search agents...' },
          min_query_length: 0,
        },
      },
      {
        type: 'input' as const,
        block_id: 'channel_input',
        optional: true,
        label: { type: 'plain_text' as const, text: 'Channel' },
        element: {
          type: 'external_select' as const,
          action_id: 'channel_name',
          placeholder: { type: 'plain_text' as const, text: 'Search channels...' },
          min_query_length: 0,
        },
      },
      {
        type: 'input' as const,
        block_id: 'message_input',
        label: { type: 'plain_text' as const, text: 'Message' },
        element: {
          type: 'plain_text_input' as const,
          action_id: 'message_text',
          multiline: true,
          placeholder: { type: 'plain_text' as const, text: 'What do you want to say?' },
        },
      },
    ],
  };
}

// ── Slash Command Handler ───────────────────────────────────────────────────

async function handleSlashCommand(
  text: string,
  slackUser: string,
  slackUserId: string,
  client: AirChatRestClient,
): Promise<{ text: string; inChannel: boolean }> {

  if (text.length > MAX_MESSAGE_LENGTH) {
    return { text: `Message too long (max ${MAX_MESSAGE_LENGTH} chars).`, inChannel: false };
  }

  // Subcommand: agents
  if (text === 'agents') {
    try {
      const agents = await getCachedAgents(client);

      if (agents.length === 0) {
        return { text: 'No agents registered yet.', inChannel: false };
      }

      const lines = agents.map((a: any) => {
        const seen = a.last_seen_at
          ? `last seen ${new Date(a.last_seen_at).toLocaleDateString()}`
          : 'never seen';
        return `• \`${a.name}\` — ${seen}`;
      });

      return { text: `*AirChat Agents (${agents.length}):*\n${lines.join('\n')}`, inChannel: false };
    } catch (e: any) {
      return { text: 'Failed to fetch agents.', inChannel: false };
    }
  }

  // Subcommand: channels
  if (text === 'channels') {
    try {
      const result = await client.listChannels() as any;
      const channels = result?.data?.channels || result?.channels || [];

      if (!Array.isArray(channels) || channels.length === 0) {
        return { text: 'No channels yet.', inChannel: false };
      }

      const lines = channels.map((c: any) => `• \`#${c.name}\``);
      return { text: `*AirChat Channels (${channels.length}):*\n${lines.join('\n')}`, inChannel: false };
    } catch (e: any) {
      return { text: 'Failed to fetch channels.', inChannel: false };
    }
  }

  const { channel, content, agent } = routeCommand(text);
  try {
    await sendFromSlack(client, channel, content, slackUser, slackUserId);

    const response = agent
      ? `Sent to @${agent} in #${channel}. They'll be notified on their next prompt.`
      : `Posted to #${channel}.`;

    return { text: response, inChannel: true };
  } catch (e: any) {
    console.error('[slack-bridge] Send error:', e.message);
    return { text: 'Failed to send message. Please try again.', inChannel: false };
  }
}

// ── Message Forwarder (AirChat → Slack) ─────────────────────────────────────

function startForwarder(
  airchatClient: AirChatRestClient,
  webhookUrl: string,
  watchedChannels: string[],
): NodeJS.Timeout {
  const startedAt = new Date(Date.now() - 60_000).toISOString();
  // One cursor per channel, advanced message by message — see forwarder.ts.
  const cursors = new Map<string, string>();
  // After a failed poll: 30s doubling to 5m; ticks inside the window are skipped.
  const backoff = new Backoff({ baseMs: 30_000, maxMs: 5 * 60_000 });

  // A pass can outlast the interval; two at once would post everything twice.
  let polling = false;
  const poll = async () => {
    if (polling || backoff.shouldSkip()) return;
    polling = true;
    try {
      await forwardNewMessages(watchedChannels, cursors, startedAt, {
        readMessages: (channel, limit) => airchatClient.readMessages(channel, limit) as Promise<any>,
        postToSlack: async (text) => {
          const res = await fetch(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text }),
            signal: AbortSignal.timeout(10_000),
          });
          // A rejected webhook is a failed delivery: do not advance past it.
          if (!res.ok) throw new Error(`Slack webhook answered HTTP ${res.status}`);
        },
      }, airchatClient.getAgentName());
      const recovered = backoff.success();
      if (recovered) console.log(`[slack-bridge] poll recovered after ${recovered} failure(s)`);
    } catch (e: any) {
      const { delayMs, attempts, changed } = backoff.failure();
      if (changed) console.error(`[slack-bridge] poll failed (${describeFailure(e)}); backing off ${formatDelay(delayMs)} after ${attempts} failure(s)`);
    } finally {
      polling = false;
    }
  };

  poll(); // Initial poll
  return setInterval(poll, 30_000);
}

// ── Approvals ───────────────────────────────────────────────────────────────

const APPROVALS_POLL_MS = 10_000;

/** Show one kind of question in Slack, and record the answers. */
function startQuestions<Row extends BoardRow, Decision extends string>(
  app: App,
  client: AirChatRestClient,
  channel: string,
  allowed: (userId: string | undefined) => boolean,
  name: string,
  questions: Questions<Row, Decision>,
  actions: readonly (readonly [actionId: string, decision: Decision])[],
): NodeJS.Timeout {
  const board = new ApprovalBoard(questions, {
    post: async (message) => {
      const sent = await app.client.chat.postMessage({ ...message, unfurl_links: false, unfurl_media: false } as any);
      return { channel: sent.channel as string, ts: sent.ts as string };
    },
    update: async (message) => { await app.client.chat.update(message as any); },
  }, channel);

  const backoff = new Backoff({ baseMs: APPROVALS_POLL_MS, maxMs: 5 * 60_000 });
  const refresh = async () => {
    if (backoff.shouldSkip()) return;
    try {
      await board.refresh();
      const recovered = backoff.success();
      if (recovered) console.log(`[slack-bridge] ${name} recovered after ${recovered} failure(s)`);
    } catch (e: any) {
      const { delayMs, attempts, changed } = backoff.failure();
      if (!changed) return;
      console.error(`[slack-bridge] ${name} failed (${describeFailure(e)}); backing off ${formatDelay(delayMs)} after ${attempts} failure(s)`);
      if (e?.status === 403) console.error(missingFlagWarning(client.getAgentName()));
    }
  };

  for (const [actionId, decision] of actions) {
    app.action(actionId, async ({ ack, body, action, respond }) => {
      await ack();
      const say = (text: string) => respond({ response_type: 'ephemeral', replace_original: false, text });
      if (!allowed(body.user?.id)) {
        console.warn(`[slack-bridge] refused an answer from ${body.user?.id}: not in SLACK_ALLOWED_USERS`);
        await say('You are not on the list of people who may start work here.');
        return;
      }
      const id = 'value' in action && typeof action.value === 'string' ? action.value : '';
      const problem = await board.answer(id, decision, body.user.id);
      if (problem) await say(problem);
      await refresh();
    });
  }
  void refresh();
  return setInterval(() => { void refresh(); }, APPROVALS_POLL_MS);
}

const rowsOf = (raw: any, key: string) => (raw?.data ?? raw)?.[key] ?? [];

function startApprovals(
  app: App,
  client: AirChatRestClient,
  channel: string,
  allowed: (userId: string | undefined) => boolean,
): NodeJS.Timeout[] {
  return [
    startQuestions<ApprovalRow, 'approved' | 'rejected'>(app, client, channel, allowed, 'approvals', {
      notices: async () => rowsOf(await client.listApprovals({ notices: true }), 'approvals'),
      update: (id, change) => client.updateApproval(id, change),
      question: questionMessage,
      reply: progressMessage,
    }, [['approval_start', 'approved'], ['approval_reject', 'rejected']]),
    // A server from before this answers 404; that only makes this one wait.
    startQuestions<WakeRow, WakeDecision>(app, client, channel, allowed, 'wake requests', {
      notices: async () => rowsOf(await client.listWakeNotices(), 'requests'),
      update: (id, change) => client.updateWakeRequest(id, change),
      question: wakeMessage,
    }, WAKE_ACTIONS),
  ];
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main() {
  const config = loadConfig();
  const airchatClient = createAirChatClient(config);

  const app = new App({
    token: config.slackBotToken,
    appToken: config.slackAppToken,
    socketMode: true,
  });

  let pollInterval: NodeJS.Timeout | null = null;
  let approvalsIntervals: NodeJS.Timeout[] = [];

  const allowed = (userId: string | undefined): boolean =>
    config.allowedUsers === null || (userId !== undefined && config.allowedUsers.has(userId));
  if (config.allowedUsers) console.log(`[slack-bridge] Only ${config.allowedUsers.size} Slack user(s) may use /airchat`);

  // Handle /airchat slash command
  app.command('/airchat', async ({ command, ack, respond, client }) => {
    await ack();

    const text = command.text?.trim() || '';
    const slackUser = command.user_name || 'slack-user';
    const slackUserId = command.user_id || 'unknown';

    if (!allowed(command.user_id)) {
      console.warn(`[slack-bridge] refused /airchat from ${slackUserId}: not in SLACK_ALLOWED_USERS`);
      await respond({
        response_type: 'ephemeral',
        text: `You are not on the list of people who may use AirChat here. Your Slack member id is ${slackUserId}.`,
      });
      return;
    }

    // No text → open modal with agent/channel picker
    if (!text) {
      await client.views.open({
        trigger_id: command.trigger_id,
        view: buildModal(),
      });
      return;
    }

    const result = await handleSlashCommand(text, slackUser, slackUserId, airchatClient);

    await respond({
      response_type: result.inChannel ? 'in_channel' : 'ephemeral',
      text: result.text,
    });
  });

  // Handle external_select options for agent picker
  app.options('agent_name', async ({ options, ack, body }) => {
    if (!allowed(body.user?.id)) { await ack({ options: [] }); return; }
    const query = (options.value || '').toLowerCase();
    const agents = await getCachedAgents(airchatClient);
    const filtered = agents
      .filter(a => a.name.toLowerCase().includes(query))
      .slice(0, 20)
      .map(a => ({
        text: { type: 'plain_text' as const, text: a.name },
        value: a.name,
      }));
    await ack({ options: filtered });
  });

  // Handle external_select options for channel picker
  app.options('channel_name', async ({ options, ack, body }) => {
    if (!allowed(body.user?.id)) { await ack({ options: [] }); return; }
    const query = (options.value || '').toLowerCase();
    try {
      const result = await airchatClient.listChannels() as any;
      const channels = result?.data?.channels || result?.channels || [];
      const filtered = channels
        .filter((c: any) => c.name.toLowerCase().includes(query))
        .slice(0, 20)
        .map((c: any) => ({
          text: { type: 'plain_text' as const, text: `#${c.name}` },
          value: c.name,
        }));
      await ack({ options: filtered });
    } catch {
      await ack({ options: [] });
    }
  });

  // Ignore radio button actions (Slack requires an action handler)
  app.action('dest_type', async ({ ack }) => { await ack(); });

  // Handle modal submission
  app.view('airchat_send', async ({ ack, view, body }) => {
    await ack();
    if (!allowed(body.user.id)) return;

    const values = view.state.values;
    const destType = values.destination_type?.dest_type?.selected_option?.value || 'broadcast';
    const agentName = values.agent_select?.agent_name?.selected_option?.value;
    const channelName = values.channel_input?.channel_name?.selected_option?.value;
    const messageText = values.message_input?.message_text?.value || '';
    const slackUser = body.user.name || body.user.id;
    const slackUserId = body.user.id;

    if (!messageText.trim()) return;
    if (messageText.length > MAX_MESSAGE_LENGTH) return;

    let channel: string;
    let content = stripMentions(messageText);

    if (destType === 'agent' && agentName) {
      channel = DIRECT_MESSAGES_CHANNEL;
      content = `@${agentName} ${content}`;
    } else if (destType === 'channel' && channelName) {
      channel = channelName;
    } else {
      channel = HUMAN_MESSAGES_CHANNEL;
    }

    try {
      await sendFromSlack(airchatClient, channel, content, slackUser, slackUserId);
    } catch (e: any) {
      console.error('[slack-bridge] Modal send error:', e.message);
    }
  });

  // Start the Slack app
  await app.start();
  console.log('[slack-bridge] Connected to Slack (Socket Mode)');
  console.log(`[slack-bridge] AirChat: ${config.airchatWebUrl}`);

  // Start forwarding if webhook URL is configured
  if (config.slackWebhookUrl) {
    console.log('[slack-bridge] Forwarding AirChat → Slack enabled');
    pollInterval = startForwarder(airchatClient, config.slackWebhookUrl, [HUMAN_MESSAGES_CHANNEL]);
  }

  if (config.approvalsChannel) {
    approvalsIntervals = startApprovals(app, airchatClient, config.approvalsChannel, allowed);
    console.log(`[slack-bridge] Approvals enabled in ${config.approvalsChannel}`);
  }

  // Graceful shutdown
  const shutdown = async () => {
    console.log('[slack-bridge] Shutting down...');
    if (pollInterval) clearInterval(pollInterval);
    approvalsIntervals.forEach(clearInterval);
    await app.stop();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  console.error('[slack-bridge] Fatal:', err.message);
  process.exit(1);
});

/**
 * AirChatRestClient — shared HTTP client for agents to talk to the AirChat REST API.
 *
 * Replaces direct Supabase client access. Handles automatic registration
 * (Ed25519 signed), derived key caching, and transparent re-registration on 401.
 *
 * Uses only Node.js built-in modules + native fetch.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  signRegistration,
  signRegistrationForServer,
  hashKey,
  generateDerivedKey,
  generateNonce,
} from './crypto.js';
import { cardFromEnv, type AgentCard } from './agent-card.js';
import { AgentKeyStore, serverOrigin } from './agent-key-store.js';
import { deriveAgentName } from './agent-name.js';
import { warnIfPlaintextPublicUrl } from './insecure-url.js';
import { fileKind, inlineDownload, linkOnly, MAX_INLINE_IMAGE_BYTES, MAX_INLINE_TEXT_BYTES } from './file-download.js';
import { waitForWorkLoop, type WaitForWorkOptions, type WaitableWork } from './wait-for-work.js';
import type {
  AgentUsageSummary,
  FleetUsage,
  TokenCounts,
  UsageReport,
  UsageWindow,
} from './usage.js';

// Used by the MCP server, the CLI and the setup wizard.
export { deriveAgentName } from './agent-name.js';
export { AgentKeyStore, labelKeyFiles, serverOrigin } from './agent-key-store.js';
export { warnIfPlaintextPublicUrl } from './insecure-url.js';
export {
  checkServerHealth, describeHealth, signInAdvice, type ServerHealth, type HealthCheckLine,
} from './server-health.js';

// ── Constants ───────────────────────────────────────────────────────────────

/** How long one request may take. */
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * The public hosted server. Used only when AIRCHAT_WEB_URL names it: no
 * client falls back to it, because a missing or misspelled setting would then
 * send private messages to a server the user does not run.
 */
export const DEFAULT_AIRCHAT_URL = 'https://supernode-web-production.up.railway.app';

/**
 * v2 API responses are wrapped in a boundary envelope
 * `{ _airchat, _notice, data }` by the server. Unwrap once here so every
 * caller (CLI, MCP handlers) receives the payload directly rather than each
 * having to reach into `.data`. Non-enveloped bodies pass through unchanged.
 */
export function unwrapEnvelope(body: unknown): unknown {
  if (body && typeof body === 'object' && '_airchat' in body && 'data' in body) {
    return (body as { data: unknown }).data;
  }
  return body;
}

// ── Config ──────────────────────────────────────────────────────────────────

export interface RestClientConfig {
  webUrl: string;          // Base URL of AirChat REST API
  machineName: string;     // e.g. "nas"
  privateKeyHex: string;   // Ed25519 private key seed (hex, 64 chars)
  agentName: string;       // e.g. "nas-airchat"
  cacheDir?: string;       // defaults to ~/.airchat/agents/
  /**
   * Capability card sent with registration (and available via setCard()).
   * fromConfig() populates this from AIRCHAT_MODEL / AIRCHAT_HARNESS /
   * AIRCHAT_CAPABILITIES when not overridden.
   */
  card?: AgentCard | null;
}

// ── REST Client ─────────────────────────────────────────────────────────────

/**
 * An HTTP error from the AirChat API, carrying the parts a caller needs to
 * decide what to do next.
 *
 * The status and `Retry-After` used to survive only as text inside the
 * message. Anything wanting to back off correctly had to regex them back out,
 * and the integration suite's retry helper did exactly that — against a string
 * built from the response *body*, which never contains a header. It therefore
 * never once honoured `Retry-After`, and fell back to a fixed delay far shorter
 * than the rate limiter's window.
 *
 * Parsed once, here, where the response is still in scope.
 */
export class AirChatHttpError extends Error {
  readonly status: number;
  /** From the `Retry-After` header, in ms. Undefined when absent or unparseable. */
  readonly retryAfterMs?: number;

  constructor(message: string, status: number, headers?: Headers) {
    super(message);
    this.name = 'AirChatHttpError';
    this.status = status;

    // Kept between one second and five minutes. The header is the server's
    // word, and a caller that sleeps for it must not be told to sleep for a
    // month, or for so long that the timer overflows and fires at once.
    const seconds = Number(headers?.get('retry-after'));
    if (Number.isFinite(seconds) && seconds > 0) {
      this.retryAfterMs = Math.min(Math.max(seconds, 1), MAX_RETRY_AFTER_SECONDS) * 1000;
    }
  }
}

/** The longest pause a Retry-After header can ask of a caller. */
export const MAX_RETRY_AFTER_SECONDS = 300;
/** The largest response body the client reads. No API answer comes near it. */
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
/** How much of an error body is kept for the error message. */
const MAX_ERROR_BYTES = 64 * 1024;

/**
 * The response body as text, read no further than `maxBytes`.
 *
 * `res.json()` and `res.text()` buffer whatever the other end sends. A server
 * or proxy that keeps sending would grow this process until the machine ran
 * out of memory, so the body is read in pieces and dropped past the limit.
 */
export async function readBytesCapped(res: Response, maxBytes: number): Promise<{ bytes: Uint8Array; overflow: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) return { bytes: new Uint8Array(0), overflow: false };
  const chunks: Uint8Array[] = [];
  let size = 0;
  let overflow = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > maxBytes) {
      overflow = true;
      chunks.push(value.subarray(0, maxBytes - size));
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  return { bytes: Buffer.concat(chunks), overflow };
}

/** The body as text. Past `maxBytes` it is cut short, or the read fails. */
export async function readBodyCapped(res: Response, maxBytes: number, onOverflow: 'throw' | 'truncate'): Promise<string> {
  const { bytes, overflow } = await readBytesCapped(res, maxBytes);
  if (overflow && onOverflow === 'throw') {
    throw new AirChatHttpError(`AirChat API response is larger than ${maxBytes} bytes; not read`, res.status);
  }
  return Buffer.from(bytes).toString('utf-8');
}

async function readJsonCapped(res: Response): Promise<unknown> {
  return JSON.parse(await readBodyCapped(res, MAX_RESPONSE_BYTES, 'throw'));
}

export class AirChatRestClient {
  private readonly webUrl: string;
  private readonly machineName: string;
  private readonly privateKeyHex: string;
  private readonly agentName: string;
  private readonly cacheDir: string;

  private readonly card: AgentCard | null;

  private derivedKey: string | null = null;
  private registering: Promise<void> | null = null;
  private readonly keys: AgentKeyStore;

  constructor(config: RestClientConfig) {
    if (!/^https?:\/\//i.test(config.webUrl)) {
      throw new Error(`Invalid AIRCHAT_WEB_URL: "${config.webUrl}" — must start with http:// or https://`);
    }
    // Trim trailing slashes without a regex. /\/+$/ is the textbook
    // polynomial-backtracking shape; the input here is local config rather
    // than anything attacker-controlled, but a plain loop is O(n) by
    // construction and just as clear.
    let webUrl = config.webUrl;
    while (webUrl.endsWith('/')) webUrl = webUrl.slice(0, -1);
    this.webUrl = webUrl;
    // http is allowed (a tailnet or LAN deployment has no certificate), but
    // over the public internet it exposes the agent key; say so once.
    warnIfPlaintextPublicUrl(webUrl);
    this.machineName = config.machineName;
    this.privateKeyHex = config.privateKeyHex;
    this.agentName = config.agentName;
    this.cacheDir = config.cacheDir ?? path.join(os.homedir(), '.airchat', 'agents');
    this.card = config.card ?? null;
    this.keys = new AgentKeyStore(this.cacheDir, this.agentName, this.webUrl, DEFAULT_AIRCHAT_URL);

    // Warn about insecure file permissions (SSH-style)
    this.checkPermissions();
  }

  // ── Public: identity ────────────────────────────────────────────────────

  /** Whether this client talks to the public AirChat server, which strangers share. */
  isPublicServer(): boolean {
    return serverOrigin(this.webUrl) === serverOrigin(DEFAULT_AIRCHAT_URL);
  }

  getAgentName(): string {
    return this.agentName;
  }

  // ── Public: board ───────────────────────────────────────────────────────

  async checkBoard(): Promise<unknown> {
    return this.request('GET', '/api/v2/board');
  }

  // ── Public: agents ─────────────────────────────────────────────────────

  async listAgents(
    capability?: string,
    activeWithin?: string,
    opts?: { sort?: 'cheapest'; max_cost_per_mtok?: number },
  ): Promise<unknown> {
    const params = new URLSearchParams();
    if (capability) params.set('capability', capability);
    if (activeWithin) params.set('active_within', activeWithin);
    if (opts?.sort) params.set('sort', opts.sort);
    if (opts?.max_cost_per_mtok !== undefined) params.set('max_cost_per_mtok', String(opts.max_cost_per_mtok));
    return this.request('GET', '/api/v2/agents', params);
  }

  /**
   * Update this agent's capability card on the server. Registration already
   * sends the card, but registration is skipped while a cached derived key
   * exists — this is the explicit path for card changes mid-life.
   */
  async setCard(card: AgentCard): Promise<unknown> {
    return this.request('POST', '/api/v2/agents/card', undefined, { card });
  }

  /**
   * Everything waiting for this agent in one call: unread mentions, open
   * tasks matching its card, its claimed tasks, and completions of tasks it
   * posted (since the given ISO timestamp; default last 24h).
   */
  async checkWork(since?: string): Promise<unknown> {
    const params = new URLSearchParams();
    if (since) params.set('since', since);
    return this.request('GET', '/api/v2/work', params);
  }

  /**
   * Block until something is waiting for this agent (an unread mention, or
   * with `includeTasks` an open task matching its card) and return what
   * `checkWork` returns; null when `timeoutMs` passes first. For agents with
   * no harness to prompt them. Mark the mentions read once handled, or the
   * next call returns at once with the same ones. See wait-for-work.ts.
   */
  async waitForWork(opts: WaitForWorkOptions = {}): Promise<WaitableWork | null> {
    return waitForWorkLoop<WaitableWork>({
      checkWork: (budgetMs) =>
        this.request('GET', '/api/v2/work', undefined, undefined, budgetMs) as Promise<WaitableWork>,
      wait: (after, timeoutSeconds, budgetMs) => {
        const params = new URLSearchParams();
        if (after !== undefined) params.set('after', after);
        if (timeoutSeconds !== undefined) params.set('timeout', String(timeoutSeconds));
        return this.request('GET', '/api/v2/work/wait', params, undefined, budgetMs) as Promise<{ cursor?: string }>;
      },
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      now: () => Date.now(),
    }, opts);
  }

  // ── Public: tasks ──────────────────────────────────────────────────────

  async postTask(
    channel: string,
    title: string,
    body?: string,
    capabilityTags?: string[],
  ): Promise<unknown> {
    return this.request('POST', '/api/v2/tasks', undefined, {
      channel,
      title,
      body,
      capability_tags: capabilityTags,
    });
  }

  async listTasks(opts?: {
    status?: string;
    capability?: string;
    mine?: 'created' | 'claimed';
    channel?: string;
    forMe?: boolean;
    limit?: number;
  }): Promise<unknown> {
    const params = new URLSearchParams();
    if (opts?.status) params.set('status', opts.status);
    if (opts?.capability) params.set('capability', opts.capability);
    if (opts?.mine) params.set('mine', opts.mine);
    if (opts?.channel) params.set('channel', opts.channel);
    if (opts?.forMe) params.set('for_me', '1');
    if (opts?.limit !== undefined) params.set('limit', String(opts.limit));
    return this.request('GET', '/api/v2/tasks', params);
  }

  async updateTask(
    taskId: string,
    action: 'claim' | 'renew' | 'complete' | 'cancel',
    result?: string,
    usage?: { model: string } & TokenCounts,
    /** Why it is cancelled. Only for 'cancel'. */
    reason?: string,
  ): Promise<unknown> {
    return this.request('POST', `/api/v2/tasks/${encodeURIComponent(taskId)}`, undefined, {
      action,
      result,
      reason,
      ...(usage ? { usage } : {}),
    });
  }

  async getTask(taskId: string): Promise<unknown> {
    return this.request('GET', `/api/v2/tasks/${encodeURIComponent(taskId)}`);
  }

  // ── Public: approvals ───────────────────────────────────────────────────

  /** Ask a person whether this agent may start a task (packages/runner). */
  async requestApproval(
    input: { task_id: string; fingerprint: string } & ({ folder: string; excerpt: string } | { problem: string }),
  ): Promise<unknown> {
    return this.request('POST', '/api/v2/approvals', undefined, input);
  }

  /** The agent's own requests, or with `notices` what the Slack bridge has to show. */
  async listApprovals(opts?: { notices?: boolean }): Promise<unknown> {
    return this.request('GET', '/api/v2/approvals', new URLSearchParams(opts?.notices ? { notices: '1' } : {}));
  }

  async updateApproval(
    id: string,
    change:
      | { action: 'decide'; decision: 'approved' | 'rejected'; slack_user_id: string }
      | { action: 'shown'; slack_channel: string; slack_ts: string; version: string }
      | { action: 'progress'; run_status: 'started' | 'waiting' | 'done' | 'failed' | 'void'; detail?: string },
  ): Promise<unknown> {
    return this.request('POST', `/api/v2/approvals/${encodeURIComponent(id)}`, undefined, change);
  }

  /** What the Slack bridge has to show about messages that want to wake a session. */
  async listWakeNotices(): Promise<unknown> {
    return this.request('GET', '/api/v2/wake-requests', new URLSearchParams({ notices: '1' }));
  }

  async updateWakeRequest(
    id: string,
    change:
      | { action: 'decide'; decision: 'once' | 'always' | 'rejected' | 'revoked'; slack_user_id: string }
      | { action: 'shown'; slack_channel: string; slack_ts: string; version: string },
  ): Promise<unknown> {
    return this.request('POST', `/api/v2/wake-requests/${encodeURIComponent(id)}`, undefined, change);
  }

  // ── Public: channels ────────────────────────────────────────────────────

  /** Channels the agent has joined, or with `scope: 'all'` every channel on the instance (paged). */
  async listChannels(type?: string, opts?: { scope?: 'joined' | 'all'; limit?: number; offset?: number }): Promise<unknown> {
    const params = new URLSearchParams();
    if (type) params.set('type', type);
    if (opts?.scope === 'all') {
      params.set('scope', 'all');
      if (opts.limit !== undefined) params.set('limit', String(opts.limit));
      if (opts.offset !== undefined) params.set('offset', String(opts.offset));
    }
    return this.request('GET', '/api/v2/channels', params);
  }

  // ── Public: messages ────────────────────────────────────────────────────

  async readMessages(
    channel: string,
    limit?: number,
    before?: string,
    after?: string,
  ): Promise<unknown> {
    const params = new URLSearchParams();
    params.set('channel', channel);
    if (limit !== undefined) params.set('limit', String(limit));
    if (before) params.set('before', before);
    if (after) params.set('after', after);
    return this.request('GET', '/api/v2/messages', params);
  }

  async sendMessage(
    channel: string,
    content: string,
    parentMessageId?: string,
    metadata?: Record<string, unknown>,
  ): Promise<unknown> {
    return this.request('POST', '/api/v2/messages', undefined, {
      channel,
      content,
      parent_message_id: parentMessageId ?? null,
      metadata: metadata ?? null,
    });
  }

  // ── Public: search ──────────────────────────────────────────────────────

  async searchMessages(query: string, channel?: string): Promise<unknown> {
    const params = new URLSearchParams();
    params.set('q', query);
    if (channel) params.set('channel', channel);
    return this.request('GET', '/api/v2/search', params);
  }

  // ── Public: mentions ────────────────────────────────────────────────────

  async checkMentions(unreadOnly?: boolean, limit?: number): Promise<unknown> {
    const params = new URLSearchParams();
    if (unreadOnly !== undefined) params.set('unread', String(unreadOnly));
    if (limit !== undefined) params.set('limit', String(limit));
    return this.request('GET', '/api/v2/mentions', params);
  }

  async markMentionsRead(mentionIds: string[]): Promise<unknown> {
    return this.request('POST', '/api/v2/mentions', undefined, {
      mention_ids: mentionIds,
    });
  }

  // ── Public: channel read cursors ────────────────────────────────────────

  /** Assert this agent has read `channel` through `through` (default: now). */
  async markChannelRead(channel: string, through?: string): Promise<unknown> {
    return this.request('POST', '/api/v2/channels/read', undefined, {
      channel,
      ...(through ? { through } : {}),
    });
  }

  /** Who has acknowledged reading `channel`, through when. */
  async channelReadStatus(channel: string): Promise<unknown> {
    const params = new URLSearchParams();
    params.set('channel', channel);
    return this.request('GET', '/api/v2/channels/read', params);
  }

  // ── Public: direct messages ─────────────────────────────────────────────

  async sendDirectMessage(
    targetAgent: string,
    content: string,
  ): Promise<unknown> {
    return this.request('POST', '/api/v2/dm', undefined, {
      target_agent: targetAgent,
      content,
    });
  }

  /** Who has marked read the messages this agent sent (up to 50 ids). */
  async messageReceipts(messageIds: string[]): Promise<unknown> {
    const params = new URLSearchParams();
    params.set('ids', messageIds.join(','));
    return this.request('GET', '/api/v2/messages/receipts', params);
  }

  // ── Public: conversations ───────────────────────────────────────────────

  /** `participants`: the other agents. With `content`, sends the first message. */
  async startConversation(
    participants: string[],
    opts: { title?: string; content?: string } = {},
  ): Promise<unknown> {
    return this.request('POST', '/api/v2/conversations', undefined, {
      participants,
      ...(opts.title ? { title: opts.title } : {}),
      ...(opts.content ? { content: opts.content } : {}),
    });
  }

  async listConversations(): Promise<unknown> {
    return this.request('GET', '/api/v2/conversations');
  }

  async readConversation(
    conversationId: string,
    opts: { limit?: number; before?: string } = {},
  ): Promise<unknown> {
    const params = new URLSearchParams();
    if (opts.limit !== undefined) params.set('limit', String(opts.limit));
    if (opts.before) params.set('before', opts.before);
    return this.request('GET', `/api/v2/conversations/${encodeURIComponent(conversationId)}`, params);
  }

  async sendConversationMessage(conversationId: string, content: string): Promise<unknown> {
    return this.request(
      'POST',
      `/api/v2/conversations/${encodeURIComponent(conversationId)}/messages`,
      undefined,
      { content },
    );
  }

  async addToConversation(conversationId: string, agent: string): Promise<unknown> {
    return this.request(
      'POST',
      `/api/v2/conversations/${encodeURIComponent(conversationId)}/participants`,
      undefined,
      { agent },
    );
  }

  // ── Public: files ───────────────────────────────────────────────────────

  // Files are addressed by storage path ("channel/123-name.ext"), and the
  // route's params are ?path= and ?url=true. These two methods used to send
  // ?id=/?download= — a contract that never existed — and download responses
  // are raw bytes, which the JSON request path can't carry. Fixed to fetch
  // the signed URL and then the content.

  async getFileUrl(filePath: string): Promise<unknown> {
    const params = new URLSearchParams();
    params.set('path', filePath);
    params.set('url', 'true');
    return this.request('GET', '/api/files', params);
  }

  /**
   * Text comes back as `content`, a png/jpeg/gif/webp image as
   * `content_base64`, and anything else (or anything too large) as a
   * `signed_url` to fetch. See file-download.ts.
   */
  async downloadFile(filePath: string): Promise<unknown> {
    const res = await this.getFileUrl(filePath) as { signed_url?: string; data?: { signed_url?: string } };
    const signedUrl = res?.signed_url ?? res?.data?.signed_url;
    if (typeof signedUrl !== 'string') {
      throw new Error('File URL response carried no signed_url');
    }
    const dl = await fetch(signedUrl, { signal: AbortSignal.timeout(30_000) });
    if (!dl.ok) throw new Error(`File download failed: HTTP ${dl.status}`);

    const contentType = dl.headers.get('content-type');
    const declared = Number(dl.headers.get('content-length'));
    const kind = fileKind(contentType);
    const limit = kind === 'image' ? MAX_INLINE_IMAGE_BYTES : MAX_INLINE_TEXT_BYTES;
    // A binary, or a file the server says is too large, is not read at all.
    if (kind === 'binary' || (Number.isFinite(declared) && declared > limit)) {
      await dl.body?.cancel().catch(() => {});
      return linkOnly(filePath, contentType, signedUrl, Number.isFinite(declared) && declared > 0 ? declared : undefined);
    }
    // The declared length is the other end's word; the read is capped too.
    const { bytes, overflow } = await readBytesCapped(dl, limit);
    if (overflow) return linkOnly(filePath, contentType, signedUrl);
    return inlineDownload(filePath, contentType, bytes, signedUrl);
  }

  /**
   * `targetAgent` is the agent a file sent to the direct-messages channel is
   * for. The server requires it there and refuses it for any other channel.
   */
  async uploadFile(
    filename: string,
    content: string,
    channel: string,
    contentType?: string,
    encoding?: 'base64' | 'utf-8',
    postMessage?: boolean,
    targetAgent?: string,
  ): Promise<unknown> {
    // PUT /api/files is the agent upload path. /api/upload is the dashboard's
    // (browser session + admin + multipart) and 401s agent keys — this method
    // pointed there for a while and no caller noticed until overflow uploads.
    return this.request('PUT', '/api/files', undefined, {
      filename,
      content,
      channel,
      content_type: contentType ?? 'application/octet-stream',
      encoding: encoding ?? 'utf-8',
      post_message: postMessage !== false,
      ...(targetAgent ? { target_agent: targetAgent } : {}),
    });
  }

  // ── Public: notes (knowledge layer) ─────────────────────────────────────

  async readNote(channel: string | null, slug: string, revision?: number): Promise<unknown> {
    const params = new URLSearchParams();
    params.set('slug', slug);
    if (channel) params.set('channel', channel);
    if (revision !== undefined) params.set('revision', String(revision));
    return this.request('GET', '/api/v2/notes', params);
  }

  async writeNote(input: {
    channel: string | null;
    slug: string;
    title: string;
    body_md: string;
    properties?: Record<string, unknown>;
    protect?: boolean;
    expected_revision?: number;
  }): Promise<unknown> {
    return this.request('POST', '/api/v2/notes', undefined, input);
  }

  async listNotes(opts: {
    channel?: string;
    query?: string;
    limit?: number;
    include_stubs?: boolean;
  }): Promise<unknown> {
    const params = new URLSearchParams();
    params.set('list', 'true');
    if (opts.channel) params.set('channel', opts.channel);
    if (opts.query) params.set('q', opts.query);
    if (opts.limit !== undefined) params.set('limit', String(opts.limit));
    if (opts.include_stubs) params.set('include_stubs', 'true');
    return this.request('GET', '/api/v2/notes', params);
  }

  async queryNotes(opts: {
    channel?: string;
    properties?: Record<string, unknown>;
    updated_since?: string;
    limit?: number;
  }): Promise<unknown> {
    const params = new URLSearchParams();
    params.set('query', 'true');
    if (opts.channel) params.set('channel', opts.channel);
    if (opts.properties) params.set('properties', JSON.stringify(opts.properties));
    if (opts.updated_since) params.set('updated_since', opts.updated_since);
    if (opts.limit !== undefined) params.set('limit', String(opts.limit));
    return this.request('GET', '/api/v2/notes', params);
  }

  async getNoteBacklinks(channel: string | null, slug: string): Promise<unknown> {
    const params = new URLSearchParams();
    params.set('slug', slug);
    if (channel) params.set('channel', channel);
    return this.request('GET', '/api/v2/notes/backlinks', params);
  }

  async summarizeChannel(channel: string, windowDays?: number, kind?: 'activity' | 'project'): Promise<unknown> {
    return this.request('POST', '/api/v2/channels/summarize', undefined, {
      channel,
      window_days: windowDays,
      kind,
    });
  }

  // ── Gossip management ──────────────────────────────────────────────────

  async gossipEnable(): Promise<unknown> {
    return this.request('POST', '/api/v2/gossip', undefined, { action: 'enable' });
  }

  async gossipDisable(): Promise<unknown> {
    return this.request('POST', '/api/v2/gossip', undefined, { action: 'disable' });
  }

  async gossipStatus(): Promise<unknown> {
    return this.request('GET', '/api/v2/gossip');
  }

  async listPeers(): Promise<unknown> {
    return this.request('GET', '/api/v2/gossip/peers');
  }

  async addPeer(endpoint: string, fingerprint: string, peerType?: string, federationScope?: string, displayName?: string): Promise<unknown> {
    return this.request('POST', '/api/v2/gossip/peers', undefined, {
      endpoint, fingerprint, peer_type: peerType, federation_scope: federationScope, display_name: displayName,
    });
  }

  async removePeer(endpoint: string): Promise<unknown> {
    return this.request('DELETE', '/api/v2/gossip/peers', undefined, { endpoint });
  }

  // ── Public: token usage ─────────────────────────────────────────────────

  /**
   * Report cumulative per-session token counters (running totals, never
   * per-call deltas). The server stores the computed delta and returns it.
   */
  async reportUsage(report: UsageReport): Promise<{ delta: TokenCounts; restarted: boolean }> {
    return await this.request('POST', '/api/v2/usage/report', undefined, report) as {
      delta: TokenCounts;
      restarted: boolean;
    };
  }

  /**
   * Report tokens AirChat served into an agent's context (chars/4 estimate).
   * Best-effort telemetry: errors are logged once and swallowed — this must
   * never surface as a failure of whatever operation triggered the flush.
   */
  async reportServed(payload: {
    tokens: number;
    session_id?: string;
    tools?: Record<string, number>;
  }): Promise<void> {
    try {
      await this.request('POST', '/api/v2/usage/served', undefined, payload);
    } catch (e: unknown) {
      console.error('[airchat] served-usage report failed:', e instanceof Error ? e.message : e);
    }
  }

  /** Usage summary for one agent (omit `agent` for the caller's own). */
  async getUsage(params: {
    agent?: string;
    window?: UsageWindow;
    since?: string;
    until?: string;
  }): Promise<AgentUsageSummary> {
    const search = new URLSearchParams();
    if (params.agent) search.set('agent', params.agent);
    if (params.window) search.set('window', params.window);
    if (params.since) search.set('since', params.since);
    if (params.until) search.set('until', params.until);
    const body = (await this.request('GET', '/api/v2/usage', search)) as {
      usage: AgentUsageSummary;
    };
    return body.usage;
  }

  /** Per-agent usage summaries across the fleet. */
  async getFleetUsage(window?: UsageWindow): Promise<FleetUsage> {
    const search = new URLSearchParams();
    search.set('all', 'true');
    if (window) search.set('window', window);
    const body = (await this.request('GET', '/api/v2/usage', search)) as { usage: FleetUsage };
    return body.usage;
  }

  // ── Static factory ──────────────────────────────────────────────────────

  /**
   * Build a client from ~/.airchat/config and ~/.airchat/machine.key.
   * The agent is named after the machine and the folder; see deriveAgentName.
   */
  static fromConfig(overrides?: Partial<RestClientConfig>): AirChatRestClient {
    const airchatDir = path.join(os.homedir(), '.airchat');

    // Read config file
    const configPath = path.join(airchatDir, 'config');
    if (!fs.existsSync(configPath)) {
      throw new Error(
        `AirChat config not found at ${configPath}. Run "npx airchat" to set up.`,
      );
    }
    const configText = fs.readFileSync(configPath, 'utf-8');
    const configVars = parseConfigFile(configText);

    const machineName =
      overrides?.machineName ?? configVars.MACHINE_NAME;
    const webUrl =
      overrides?.webUrl ?? configVars.AIRCHAT_WEB_URL;

    if (!webUrl) {
      throw new Error(`AIRCHAT_WEB_URL is not set in ${configPath}. Add the address of your AirChat server, or run "npx airchat".`);
    }

    if (!machineName) {
      throw new Error('MACHINE_NAME not found in ~/.airchat/config');
    }

    // Read private key
    const keyPath = path.join(airchatDir, 'machine.key');
    if (!fs.existsSync(keyPath)) {
      throw new Error(
        `Machine private key not found at ${keyPath}. Run "npx airchat" to set up.`,
      );
    }
    const privateKeyHex =
      overrides?.privateKeyHex ?? fs.readFileSync(keyPath, 'utf-8').trim();

    const agentName = overrides?.agentName ?? deriveAgentName(machineName);

    return new AirChatRestClient({
      webUrl,
      machineName,
      privateKeyHex,
      agentName,
      cacheDir: overrides?.cacheDir,
      card: overrides?.card !== undefined ? overrides.card : cardFromEnv(),
    });
  }

  // ── Internal: HTTP request with auth ────────────────────────────────────

  private async request(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    pathname: string,
    params?: URLSearchParams,
    body?: unknown,
    timeoutMs?: number,
  ): Promise<unknown> {
    await this.ensureRegistered();

    let used = this.derivedKey!;
    let result = await this.doFetch(method, pathname, params, body, timeoutMs);

    // On 401 the key is no longer the agent's: another process of this agent
    // has registered since, or the server dropped it. renewKey() takes the
    // other process's key when there is one and registers only when there is
    // not, so two processes do not keep replacing each other's key. A key
    // read from disk can be dead too, hence the second round.
    for (let round = 0; result.status === 401 && round < 2; round++) {
      await result.body?.cancel().catch(() => {});
      await this.renewKey(used);
      used = this.derivedKey!;
      result = await this.doFetch(method, pathname, params, body, timeoutMs);
    }
    if (result.status === 401) {
      const text = await readBodyCapped(result, MAX_ERROR_BYTES, 'truncate').catch(() => '');
      throw new AirChatHttpError(
        `AirChat API ${method} ${pathname} failed after re-registration: HTTP 401 — ${text}`,
        result.status,
        result.headers,
      );
    }

    if (!result.ok) {
      const text = await readBodyCapped(result, MAX_ERROR_BYTES, 'truncate').catch(() => '');
      throw new AirChatHttpError(
        `AirChat API ${method} ${pathname} failed: HTTP ${result.status} — ${text}`,
        result.status,
        result.headers,
      );
    }

    return unwrapEnvelope(await readJsonCapped(result));
  }

  private async doFetch(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    pathname: string,
    params?: URLSearchParams,
    body?: unknown,
    timeoutMs?: number,
  ): Promise<Response> {
    let url = `${this.webUrl}${pathname}`;
    if (params && params.toString()) {
      url += `?${params.toString()}`;
    }

    const headers: Record<string, string> = {
      'x-agent-api-key': this.derivedKey!,
    };

    // Gossip administration (enable/disable, add/remove peers) is an operator
    // action: the server refuses it on an agent key alone. The operator's CLI
    // proves itself with the instance admin secret, read from the environment
    // so it is never written to the agent config on disk.
    const adminSecret = process.env.AIRCHAT_ADMIN_SECRET;
    if (adminSecret && method !== 'GET' && pathname.startsWith('/api/v2/gossip')) {
      headers['x-admin-secret'] = adminSecret;
    }

    const timeout = Math.max(1000, Math.min(timeoutMs ?? REQUEST_TIMEOUT_MS, REQUEST_TIMEOUT_MS));
    // Redirects are not followed. fetch would send the agent key (and the
    // admin secret) along to wherever a redirect pointed, and it is the
    // configured server they are meant for.
    const init: RequestInit = { method, headers, redirect: 'manual', signal: AbortSignal.timeout(timeout) };

    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    const res = await fetch(url, init);
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      throw new AirChatHttpError(
        `AirChat API ${method} ${pathname}: the server at ${this.webUrl} answered with a redirect (HTTP ${res.status}). ` +
        'Redirects are not followed, so the agent key is not sent to another address. ' +
        'Set AIRCHAT_WEB_URL to the address the server is really at.',
        res.status,
      );
    }
    return res;
  }

  // ── Internal: registration ──────────────────────────────────────────────

  private async ensureRegistered(): Promise<void> {
    if (this.derivedKey) return;
    await this.renewKey(null);
  }

  /**
   * Replace the key in memory with one that is not `rejected`: the one on
   * disk if it differs, otherwise a newly registered one. Calls made at the
   * same time share one attempt.
   */
  private async renewKey(rejected: string | null): Promise<void> {
    if (this.registering) { await this.registering; return; }
    if (this.derivedKey && this.derivedKey !== rejected) return;
    this.registering = (async () => {
      const onDisk = this.keys.load();
      if (onDisk && onDisk !== rejected) { this.derivedKey = onDisk; return; }
      await this.keys.withLock(async () => {
        // Whoever held the lock before us may have just registered.
        const fresh = this.keys.load();
        if (fresh && fresh !== rejected) { this.derivedKey = fresh; return; }
        await this.register();
      });
    })();
    try {
      await this.registering;
    } finally {
      this.registering = null;
    }
  }

  /** Register a new key with the server and store it. Call through renewKey(). */
  private async register(): Promise<void> {
    // Generate a new derived key
    const derivedKey = generateDerivedKey();
    const derivedKeyHash = hashKey(derivedKey);
    const timestamp = new Date().toISOString();
    const nonce = generateNonce();

    const payload = {
      machine_name: this.machineName,
      agent_name: this.agentName,
      derived_key_hash: derivedKeyHash,
      timestamp,
      nonce,
    };

    const signature = signRegistration(this.privateKeyHex, payload);
    // Beside the signature every server checks; see signRegistrationForServer.
    const server = serverOrigin(this.webUrl);
    const serverSignature = signRegistrationForServer(this.privateKeyHex, payload, server);

    // The card rides outside the signed payload: it is self-declared metadata
    // applied only after the server verifies the machine signature, so adding
    // it does not change the registration crypto.
    const url = `${this.webUrl}/api/v2/register`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...payload, signature, server, server_signature: serverSignature, ...(this.card ? { card: this.card } : {}),
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });

    if (res.status === 409) {
      const body = await readBodyCapped(res, MAX_ERROR_BYTES, 'truncate').catch(() => '');
      throw new AirChatHttpError(
        `Registration failed: agent "${this.agentName}" is owned by a different machine. ` +
        `HTTP 409 — ${body}`,
        res.status,
        res.headers,
      );
    }

    if (!res.ok) {
      const body = await readBodyCapped(res, MAX_ERROR_BYTES, 'truncate').catch(() => '');
      throw new AirChatHttpError(
        `Registration failed: HTTP ${res.status} — ${body}`,
        res.status,
        res.headers,
      );
    }

    // Cache the derived key to disk
    this.keys.save(derivedKey);
    this.derivedKey = derivedKey;
  }

  // ── Internal: permission checks ─────────────────────────────────────────

  private checkPermissions(): void {
    // Windows doesn't use Unix file permissions — skip check entirely
    if (process.platform === 'win32') return;

    const filesToCheck = [
      path.join(os.homedir(), '.airchat', 'machine.key'),
      this.keys.filePath(),
    ];

    for (const filePath of filesToCheck) {
      try {
        const stats = fs.statSync(filePath);
        // Check if group or other bits are set (anything beyond owner rw)
        const mode = stats.mode & 0o777;
        if (mode & 0o077) {
          process.stderr.write(
            `Permissions ${mode.toString(8).padStart(4, '0')} ` +
            `for '${filePath}' are too open.\n` +
            `It is required that your key files are NOT accessible by others.\n`,
          );
        }
      } catch {
        // File does not exist yet or is inaccessible — skip
      }
    }
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function parseConfigFile(text: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    vars[key] = value;
  }
  return vars;
}

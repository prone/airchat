/**
 * Model backends. Two protocols cover effectively every runtime:
 *  - Ollama native (/api/tags, /api/chat) for Ollama boxes
 *  - OpenAI-compatible (/models, /chat/completions) for LM Studio, vLLM,
 *    llama.cpp server, LiteLLM, and hosted routers like OpenRouter
 *
 * Backends are the data plane: the worker calls them locally; consumers who
 * want streaming get the endpoint URL from the inventory note and talk to
 * it directly.
 */

import Anthropic from '@anthropic-ai/sdk';
import { inferModelKind, type ModelKind, type TokenCounts } from '@airchat/shared';
import { readBodyCapped } from '@airchat/shared/rest-client';

/** The most read from one backend answer. A long completion is well under this. */
const MAX_BACKEND_RESPONSE_BYTES = 32 * 1024 * 1024;

export interface DiscoveredModel {
  /** Registry name as the backend knows it, e.g. "qwen2.5:0.5b". */
  name: string;
  kind: ModelKind;
  backend: string;
  location: 'local' | 'remote';
  /** Base URL for direct use; interpret per `protocol`. */
  endpoint: string;
  /** Wire protocol the endpoint speaks. Defaults to openai-compatible. */
  protocol?: 'openai-compatible' | 'anthropic';
  sizeBytes?: number;
  quantization?: string;
  family?: string;
}

/** Largest output, in tokens, a task may ask any backend for. */
export const MAX_TASK_MAX_TOKENS = 32_768;

/**
 * Output limit when the task does not name one. Without it a backend decides,
 * and for some that means running until the context window is full. A task
 * result holds about this much text; one that needs more can ask for it.
 */
export const DEFAULT_TASK_MAX_TOKENS = 8_192;

/**
 * The sampling options a task may set on an OpenAI-compatible request.
 *
 * Task bodies are written by other agents. Passing their `options` object
 * straight into the request body let a task set any field of the request:
 * `model` (bypassing the worker's model allow-list, and on a paid router
 * choosing what gets billed), `messages`, `stream`, `tools`, `n`, and so on.
 * Only the fields below are copied, each checked for type and range;
 * everything else is dropped.
 */
export function allowedChatOptions(options: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!options || typeof options !== 'object') return out;
  const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

  if (num(options.temperature) && options.temperature >= 0 && options.temperature <= 2) {
    out.temperature = options.temperature;
  }
  if (num(options.top_p) && options.top_p >= 0 && options.top_p <= 1) {
    out.top_p = options.top_p;
  }
  if (num(options.max_tokens) && Number.isInteger(options.max_tokens) && options.max_tokens > 0) {
    out.max_tokens = Math.min(options.max_tokens, MAX_TASK_MAX_TOKENS);
  }
  if (num(options.seed) && Number.isInteger(options.seed)) {
    out.seed = options.seed;
  }
  // `stop` is one string or a short list of them (the API allows up to four).
  const isStop = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200;
  if (isStop(options.stop)) {
    out.stop = options.stop;
  } else if (Array.isArray(options.stop) && options.stop.length > 0 && options.stop.length <= 4 && options.stop.every(isStop)) {
    out.stop = [...options.stop];
  }
  return out;
}

/**
 * The same allow-list for Ollama, in Ollama's names. Its `options` object
 * cannot change the model or the messages, but it does carry runtime settings
 * (`num_ctx`, `num_gpu`, `num_thread`, `num_batch`, ...) that decide how much
 * memory and CPU a request takes on the serving machine, so a task may not
 * set those either. `max_tokens` is accepted as well as Ollama's own
 * `num_predict`, since a task is written without knowing which backend runs it.
 */
export function allowedOllamaOptions(options: Record<string, unknown> | undefined): Record<string, unknown> {
  const raw = options && typeof options === 'object' ? options : {};
  const { max_tokens: maxTokens, ...rest } = allowedChatOptions({
    ...raw,
    max_tokens: raw.num_predict ?? raw.max_tokens,
  });
  const stop = typeof rest.stop === 'string' ? [rest.stop] : rest.stop;
  return {
    ...rest,
    ...(stop !== undefined ? { stop } : {}),
    ...(maxTokens !== undefined ? { num_predict: maxTokens } : {}),
  };
}

/**
 * The same allow-list for the Anthropic Messages API: the output limit and
 * the stop strings. The API (version 2026-10-21) answers 400 to
 * `temperature`, `top_p` and `top_k` on every model, so a caller's values are
 * dropped and Claude samples with its defaults.
 */
export function allowedAnthropicOptions(
  options: Record<string, unknown> | undefined,
): { max_tokens?: number; stop_sequences?: string[] } {
  const { max_tokens: maxTokens, stop } = allowedChatOptions(options);
  // It also refuses a stop string that is only blank space.
  const stops = (stop === undefined ? [] : [stop].flat() as string[]).filter((s) => s.trim());
  return {
    ...(typeof maxTokens === 'number' ? { max_tokens: maxTokens } : {}),
    ...(stops.length > 0 ? { stop_sequences: stops } : {}),
  };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** Token counts as the backend reported them, tagged with the concrete
 *  model id served. Absent entirely when the response carried no counts —
 *  zeros are never fabricated for a real inference. */
export type BackendUsage = { model: string } & TokenCounts;

export interface ChatResult {
  text: string;
  usage?: BackendUsage;
}

export interface EmbedResult {
  vectors: number[][];
  usage?: BackendUsage;
}

export interface ModelBackend {
  readonly name: string;
  /** How many tasks this backend serves at once. A GPU box runs one model
   *  inference at a time; a hosted API happily takes several in flight. */
  readonly concurrency: number;
  discover(): Promise<DiscoveredModel[]>;
  chat(model: string, messages: ChatMessage[], options?: Record<string, unknown>): Promise<ChatResult>;
  /** Embedding support is per-backend; absence means embed-* tasks fail
   *  with a clear error rather than a nonsense chat completion. */
  embed?(model: string, input: string[]): Promise<EmbedResult>;
}

/** Wire counts are untrusted: non-integer, negative, or absurd (> 1e12)
 *  values are treated as absent rather than recorded. */
function validCount(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 1e12;
}

const PRIVATE_HOST_RE =
  /^(localhost|127\.|10\.|192\.168\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|172\.(1[6-9]|2\d|3[01])\.)/;

export function urlLocation(url: string): 'local' | 'remote' {
  try {
    return PRIVATE_HOST_RE.test(new URL(url).hostname) ? 'local' : 'remote';
  } catch {
    return 'remote';
  }
}

async function fetchJson(url: string, init: RequestInit, timeoutMs: number): Promise<unknown> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${init.method ?? 'GET'} ${url} → HTTP ${res.status}`);
  // A real response always has a body stream. Read it with a limit, so a
  // backend that never stops sending cannot fill this process's memory.
  if (!res.body) return res.json();
  return JSON.parse(await readBodyCapped(res, MAX_BACKEND_RESPONSE_BYTES, 'throw'));
}

// ── Ollama native ───────────────────────────────────────────────────────────

export class OllamaBackend implements ModelBackend {
  readonly name = 'ollama';
  /** Local GPU: strictly one inference at a time. */
  readonly concurrency = 1;

  constructor(
    private baseUrl: string,
    private inferenceTimeoutMs: number,
    /** URL other machines should use to reach this backend (e.g. the box's
     *  Tailscale address). The worker often talks to Ollama over localhost,
     *  which is meaningless to remote consumers — never advertise it. */
    private advertiseUrl: string | null = null
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.advertiseUrl = advertiseUrl?.replace(/\/+$/, '') ?? null;
  }

  async discover(): Promise<DiscoveredModel[]> {
    const data = (await fetchJson(`${this.baseUrl}/api/tags`, {}, 10_000)) as {
      models?: Array<{
        name: string;
        size?: number;
        details?: { family?: string; quantization_level?: string };
      }>;
    };
    const advertised = this.advertiseUrl ?? this.baseUrl;
    const location = urlLocation(advertised);
    return (data.models ?? []).map((m) => ({
      name: m.name,
      kind: inferModelKind(m.name),
      backend: this.name,
      location,
      // Ollama exposes an OpenAI-compatible surface under /v1
      endpoint: `${advertised}/v1`,
      sizeBytes: m.size,
      quantization: m.details?.quantization_level,
      family: m.details?.family,
    }));
  }

  async chat(model: string, messages: ChatMessage[], options?: Record<string, unknown>): Promise<ChatResult> {
    const data = (await fetchJson(
      `${this.baseUrl}/api/chat`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages, stream: false, options: { num_predict: DEFAULT_TASK_MAX_TOKENS, ...allowedOllamaOptions(options) } }),
      },
      this.inferenceTimeoutMs
    )) as { message?: { content?: string }; prompt_eval_count?: number; eval_count?: number };
    if (typeof data.message?.content !== 'string') {
      throw new Error('Ollama response had no message content');
    }
    // Counts ride only on the final done=true object and are absent on
    // done_reason 'load'/'unload'. prompt_eval_count undercounts on KV-cache
    // hits (only newly evaluated tokens are tallied) — still the best we get.
    const promptTokens = validCount(data.prompt_eval_count) ? data.prompt_eval_count : undefined;
    const evalTokens = validCount(data.eval_count) ? data.eval_count : undefined;
    return {
      text: data.message.content,
      ...(promptTokens === undefined && evalTokens === undefined ? {} : {
        usage: {
          model,
          input_tokens: promptTokens ?? 0,
          output_tokens: evalTokens ?? 0,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
        },
      }),
    };
  }

  async embed(model: string, input: string[]): Promise<EmbedResult> {
    const data = (await fetchJson(
      `${this.baseUrl}/api/embed`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, input }),
      },
      this.inferenceTimeoutMs
    )) as { embeddings?: number[][]; prompt_eval_count?: number };
    if (!Array.isArray(data.embeddings)) {
      throw new Error('Ollama embed response had no embeddings');
    }
    return {
      vectors: data.embeddings,
      ...(validCount(data.prompt_eval_count) ? {
        usage: {
          model,
          input_tokens: data.prompt_eval_count,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
        },
      } : {}),
    };
  }
}

// ── Anthropic (hosted Claude models via the official SDK) ───────────────────

/** Narrow view of the Anthropic client, so tests can inject a fake. */
export interface AnthropicMessagesClient {
  messages: {
    create(params: {
      model: string;
      max_tokens: number;
      stop_sequences?: string[];
      system?: string;
      messages: Array<{ role: 'user' | 'assistant'; content: string }>;
    }): Promise<{
      stop_reason: string | null;
      content: Array<{ type: string; text?: string }>;
      stop_details?: { category?: string | null } | null;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number | null;
        cache_creation_input_tokens?: number | null;
      };
    }>;
  };
}

export class AnthropicBackend implements ModelBackend {
  readonly name = 'anthropic';
  readonly concurrency: number;
  private client: AnthropicMessagesClient;

  constructor(
    apiKey: string,
    /** Explicit allowlist — hosted catalogs are never auto-advertised. */
    private models: string[],
    inferenceTimeoutMs: number,
    client?: AnthropicMessagesClient,
    concurrency = 4
  ) {
    this.concurrency = Math.max(1, concurrency);
    this.client = client ?? new Anthropic({ apiKey, timeout: inferenceTimeoutMs, maxRetries: 2 });
  }

  async discover(): Promise<DiscoveredModel[]> {
    // No catalog call: the allowlist IS the inventory, so an empty or absent
    // allowlist advertises nothing (and costs nothing).
    return this.models.map((name) => ({
      name,
      kind: inferModelKind(name),
      backend: this.name,
      location: 'remote' as const,
      endpoint: 'https://api.anthropic.com/v1',
      protocol: 'anthropic' as const,
    }));
  }

  async chat(model: string, messages: ChatMessage[], options?: Record<string, unknown>): Promise<ChatResult> {
    // The Messages API takes system prompts as a top-level field, not a role.
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const turns = messages
      .filter((m): m is ChatMessage & { role: 'user' | 'assistant' } => m.role !== 'system')
      .map((m) => ({ role: m.role, content: m.content }));

    const response = await this.client.messages.create({
      model,
      max_tokens: DEFAULT_TASK_MAX_TOKENS,
      ...allowedAnthropicOptions(options),
      ...(system ? { system } : {}),
      messages: turns,
    });

    // Safety classifiers return HTTP 200 with stop_reason "refusal" — never
    // read content blocks as an answer in that case.
    if (response.stop_reason === 'refusal') {
      throw new Error(
        `Anthropic declined the request (refusal${response.stop_details?.category ? `: ${response.stop_details.category}` : ''})`
      );
    }

    const text = response.content
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n');
    // Blank text is returned as it is, with its usage: the call was billed,
    // and the worker turns a blank answer into an error result.
    const u = response.usage;
    const usage = u && (validCount(u.input_tokens) || validCount(u.output_tokens))
      ? {
          model,
          input_tokens: validCount(u.input_tokens) ? u.input_tokens : 0,
          output_tokens: validCount(u.output_tokens) ? u.output_tokens : 0,
          cache_read_tokens: validCount(u.cache_read_input_tokens) ? u.cache_read_input_tokens : 0,
          cache_creation_tokens: validCount(u.cache_creation_input_tokens) ? u.cache_creation_input_tokens : 0,
        }
      : undefined;
    return { text, ...(usage ? { usage } : {}) };
  }
}

// ── OpenAI-compatible (LM Studio, vLLM, OpenRouter, …) ──────────────────────

export class OpenAICompatBackend implements ModelBackend {
  readonly name: string;
  readonly concurrency: number;

  constructor(
    private baseUrl: string,
    private apiKey: string | null,
    private inferenceTimeoutMs: number,
    /** Allowlist — required in practice for hosted routers that list hundreds of models. */
    private modelAllowlist: string[] | null,
    name?: string,
    /** Applies when the endpoint is remote (hosted routers); local GPU
     *  servers (LM Studio, vLLM on the box) stay serialized. */
    remoteConcurrency = 4
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.name = name ?? (this.baseUrl.includes('openrouter.ai') ? 'openrouter' : 'openai-compat');
    this.concurrency = urlLocation(this.baseUrl) === 'remote' ? Math.max(1, remoteConcurrency) : 1;
  }

  /** OpenAI's own reasoning models refuse `max_tokens`; the compatible servers
   *  (vLLM, LM Studio, llama.cpp, OpenRouter) are only sure to know that name. */
  private get maxTokensField(): 'max_tokens' | 'max_completion_tokens' {
    try {
      return new URL(this.baseUrl).hostname === 'api.openai.com' ? 'max_completion_tokens' : 'max_tokens';
    } catch {
      return 'max_tokens';
    }
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) h['Authorization'] = `Bearer ${this.apiKey}`;
    return h;
  }

  async discover(): Promise<DiscoveredModel[]> {
    const location = urlLocation(this.baseUrl);
    let names: string[];
    if (this.modelAllowlist && this.modelAllowlist.length > 0) {
      names = this.modelAllowlist;
    } else {
      const data = (await fetchJson(`${this.baseUrl}/models`, { headers: this.headers() }, 10_000)) as {
        data?: Array<{ id: string }>;
      };
      names = (data.data ?? []).map((m) => m.id);
      // A hosted router without an allowlist would advertise its entire
      // catalog as fleet capability — refuse rather than spam the card/note.
      if (location === 'remote' && names.length > 20) {
        throw new Error(
          `${this.name} lists ${names.length} models — set an explicit model allowlist for remote backends`
        );
      }
    }
    return names.map((name) => ({
      name,
      kind: inferModelKind(name),
      backend: this.name,
      location,
      endpoint: this.baseUrl,
    }));
  }

  private usageFrom(model: string, u: { prompt_tokens?: number; completion_tokens?: number } | undefined): BackendUsage | undefined {
    if (!u || (!validCount(u.prompt_tokens) && !validCount(u.completion_tokens))) return undefined;
    return {
      model,
      input_tokens: validCount(u.prompt_tokens) ? u.prompt_tokens : 0,
      output_tokens: validCount(u.completion_tokens) ? u.completion_tokens : 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
    };
  }

  async embed(model: string, input: string[]): Promise<EmbedResult> {
    const data = (await fetchJson(
      `${this.baseUrl}/embeddings`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ model, input }),
      },
      this.inferenceTimeoutMs
    )) as { data?: Array<{ embedding?: number[] }>; usage?: { prompt_tokens?: number; completion_tokens?: number } };
    if (!Array.isArray(data.data)) {
      throw new Error(`${this.name} embeddings response had no data`);
    }
    const vectors = data.data.map((d) => {
      if (!Array.isArray(d.embedding)) throw new Error(`${this.name} embeddings entry had no vector`);
      return d.embedding;
    });
    const usage = this.usageFrom(model, data.usage);
    return { vectors, ...(usage ? { usage } : {}) };
  }

  async chat(model: string, messages: ChatMessage[], options?: Record<string, unknown>): Promise<ChatResult> {
    const { max_tokens: maxTokens = DEFAULT_TASK_MAX_TOKENS, ...rest } = allowedChatOptions(options);
    const data = (await fetchJson(
      `${this.baseUrl}/chat/completions`,
      {
        method: 'POST',
        headers: this.headers(),
        // Options first, then model and messages, so nothing a task sends can
        // replace the model the worker resolved or the conversation itself.
        body: JSON.stringify({ ...rest, [this.maxTokensField]: maxTokens, model, messages }),
      },
      this.inferenceTimeoutMs
    )) as {
      choices?: Array<{ message?: { content?: string | null } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const message = data.choices?.[0]?.message;
    // null is how a model that produced no text answers; it was still billed.
    const content = message?.content === null ? '' : message?.content;
    if (typeof content !== 'string') {
      throw new Error(`${this.name} response had no message content`);
    }
    const usage = this.usageFrom(model, data.usage);
    return { text: content, ...(usage ? { usage } : {}) };
  }
}

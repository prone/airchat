/**
 * Serving one task: pick a model, claim, run the inference, complete.
 *
 * Kept apart from index.ts, which starts the daemon on import, so it can be
 * tested.
 */

import { DIRECT_MESSAGES_CHANNEL, modelMatches } from '@airchat/shared';
import type { AirChatRestClient } from '@airchat/shared/rest-client';
import type { BackendUsage, DiscoveredModel, ModelBackend } from './backends.js';
import type { TokenBudget } from './limits.js';
import {
  MAX_RESULT_CHARS,
  buildEmbedPayload,
  chatOverflowResult,
  embedOverflowRefusal,
  embedOverflowResult,
  overflowFilename,
  parseEmbedBody,
  parseTaskBody,
  shapeResult,
} from './task-payload.js';

export interface ServedModel extends DiscoveredModel {
  capability: string;
  backendRef: ModelBackend;
}

/** The part of the REST client that serving needs. */
export type WorkerClient = Pick<AirChatRestClient, 'updateTask' | 'uploadFile' | 'listChannels'>;

export interface TaskRow {
  id: string;
  title: string;
  body: string | null;
  channel_id?: string | null;
  /** Channel name joined server-side by listTasks — the reliable way to know
   *  the task's channel, since /api/v2/channels only lists channels this
   *  agent is a member of while tasks are matched fleet-wide. */
  channels?: { name: string } | null;
  capability_tags: string[] | null;
  /** Agent id of the poster. */
  created_by?: string;
}

// channel_id → name, for uploading overflow files into the task's channel.
let channelCache: { map: Map<string, string>; fetchedAt: number } | null = null;
const CHANNEL_CACHE_TTL_MS = 5 * 60 * 1000;

async function refreshChannelCache(client: WorkerClient): Promise<void> {
  const raw = await client.listChannels() as any;
  const channels = (raw?.data ?? raw)?.channels ?? [];
  channelCache = {
    map: new Map(channels.map((c: { id: string; name: string }) => [c.id, c.name])),
    fetchedAt: Date.now(),
  };
}

/** Fallback resolution only — listChannels returns just the channels this
 *  agent is a MEMBER of, so a task from a channel the worker never posted in
 *  is invisible here. Prefer the `channels.name` joined onto the task row.
 *  A miss refreshes the cache once and retries; it is never cached as a
 *  negative result, so a later call can still succeed. */
async function channelNameById(client: WorkerClient, channelId: string | null | undefined): Promise<string | null> {
  if (!channelId) return null;
  if (!channelCache || Date.now() - channelCache.fetchedAt > CHANNEL_CACHE_TTL_MS) {
    await refreshChannelCache(client);
  }
  const hit = channelCache!.map.get(channelId);
  if (hit) return hit;
  await refreshChannelCache(client);
  return channelCache!.map.get(channelId) ?? null;
}

/** Upload oversized output as a file in the task's channel. Returns the
 *  storage path, or the failure reason — which callers put IN the task
 *  result, because worker logs are invisible on Task-Scheduler machines. */
async function uploadOverflow(
  client: WorkerClient,
  task: TaskRow,
  kind: 'result' | 'embeddings',
  content: string,
): Promise<{ path: string } | { error: string }> {
  try {
    const channel = task.channels?.name ?? await channelNameById(client, task.channel_id);
    if (!channel) return { error: `channel ${task.channel_id ?? '(missing)'} not resolvable` };
    // A file there needs a named recipient, and a result is for whoever reads
    // the task. New tasks cannot be posted there; an old one may still be open.
    if (channel === DIRECT_MESSAGES_CHANNEL) return { error: 'files cannot be shared in direct-messages' };
    const raw = await client.uploadFile(
      overflowFilename(task.id, kind),
      content,
      channel,
      kind === 'embeddings' ? 'application/json' : 'text/plain',
      'utf-8',
    ) as any;
    const path = (raw?.data ?? raw)?.file?.path;
    if (typeof path !== 'string') return { error: `upload response carried no file path: ${JSON.stringify(raw).slice(0, 120)}` };
    return { path };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error(`[model-worker] overflow upload failed for task ${task.id}: ${reason}`);
    return { error: reason };
  }
}

export function pickModel(task: TaskRow, models: ServedModel[]): ServedModel | null {
  const req = parseTaskBody(task.body ?? task.title);
  if (req.model) {
    // Fuzzy on purpose: callers say "nomic-embed-text", registries say
    // "nomic-embed-text:latest". Exact-name-only matching failed in the field.
    return models.find((m) => modelMatches(m, req.model!)) ?? null;
  }
  for (const tag of task.capability_tags ?? []) {
    const byTag = models.find((m) => m.capability === tag);
    if (byTag) return byTag;
  }
  // Generic "llm" tag: prefer a local chat model, smallest first (fastest answer).
  const llms = models
    .filter((m) => m.kind === 'llm')
    .sort((a, b) => (a.sizeBytes ?? Infinity) - (b.sizeBytes ?? Infinity));
  return llms.find((m) => m.location === 'local') ?? llms[0] ?? null;
}

const COMPLETE_RETRY_DELAY_MS = 5_000;

/**
 * Hand in the result, trying a second time if the first is not accepted.
 *
 * A result the server will not store left the task claimed; the janitor
 * reopened it, and the same worker claimed it, paid for the same inference
 * and was refused again, for ever. So a refusal that is about the request
 * itself is answered with a short error result, which closes the task. When
 * the server was merely unavailable, the same result is sent once more: the
 * work is already paid for.
 */
export async function completeTask(
  client: WorkerClient,
  taskId: string,
  result: string,
  usage: BackendUsage | undefined,
  retryDelayMs = COMPLETE_RETRY_DELAY_MS,
): Promise<boolean> {
  // The database cannot store a NUL character or half of a surrogate pair
  // (which cutting a long output can leave behind).
  result = Buffer.from(result, 'utf8').toString('utf8').replaceAll('\0', '');
  try {
    await client.updateTask(taskId, 'complete', result, usage);
    return true;
  } catch (err) {
    const status = (err as { status?: unknown })?.status;
    const reason = err instanceof Error ? err.message : String(err);
    console.error(`[model-worker] failed to complete task ${taskId}: ${reason}`);
    // No longer ours, or gone: nothing sent now would be accepted.
    if (status === 401 || status === 403 || status === 404 || status === 409) return false;
    const refused = typeof status === 'number' && status >= 400 && status < 500 && status !== 429;
    try {
      if (refused) {
        // Without the usage report, in case that is what was refused.
        await client.updateTask(taskId, 'complete', `ERROR: the server refused this task's result (HTTP ${status}). The output was ${result.length} characters long.`);
      } else {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        await client.updateTask(taskId, 'complete', result, usage);
      }
      return true;
    } catch (again) {
      console.error(`[model-worker] second attempt to complete task ${taskId} failed: ${again instanceof Error ? again.message : again}`);
      return false;
    }
  }
}

export async function serveTask(
  client: WorkerClient,
  task: TaskRow,
  model: ServedModel | null,
  budget?: TokenBudget | null,
): Promise<void> {
  try {
    await client.updateTask(task.id, 'claim');
  } catch {
    return; // 409 = someone else got it; anything else, next poll retries
  }
  console.log(`[model-worker] claimed task ${task.id}: ${task.title}`);

  let result: string;
  let usage: BackendUsage | undefined;
  try {
    if (!model) {
      result = 'ERROR: no model on this worker matches the task';
    } else if (model.kind === 'embed') {
      if (!model.backendRef.embed) {
        result = `ERROR: backend ${model.backend} cannot serve embeddings`;
      } else {
        const req = parseEmbedBody(task.body ?? task.title);
        const { vectors: embeddings, usage: embedUsage } = await model.backendRef.embed(model.name, req.input);
        usage = embedUsage;
        const payload = buildEmbedPayload(model.name, embeddings);
        if (payload.length <= MAX_RESULT_CHARS) {
          result = payload;
        } else {
          const dims = embeddings[0]?.length ?? 0;
          const up = await uploadOverflow(client, task, 'embeddings', payload);
          result = 'path' in up
            ? embedOverflowResult(model.name, embeddings.length, dims, up.path)
            : `${embedOverflowRefusal(payload.length, embeddings.length, dims)} [upload error: ${up.error}]`;
        }
        console.log(`[model-worker] task ${task.id} embedded ${req.input.length} input(s) with ${model.name}`);
      }
    } else {
      const req = parseTaskBody(task.body ?? task.title);
      const { text: output, usage: chatUsage } = await model.backendRef.chat(model.name, req.messages, req.options);
      usage = chatUsage;
      if (!output.replaceAll('\0', '').trim()) {
        // The server requires a non-blank result, and a poster needs to know
        // that the model ran and said nothing.
        result = `ERROR: ${model.name} returned no text. It may have used its whole output limit before answering; try a larger max_tokens or a different prompt.`;
      } else if (output.length <= MAX_RESULT_CHARS) {
        result = output;
      } else {
        const up = await uploadOverflow(client, task, 'result', output);
        // Truncation is an acceptable chat fallback; corrupt text reads fine.
        result = 'path' in up ? chatOverflowResult(output, up.path) : shapeResult(output);
      }
      console.log(`[model-worker] task ${task.id} served by ${model.name} (${output.length} chars)`);
    }
  } catch (err) {
    result = `ERROR: inference failed: ${err instanceof Error ? err.message : String(err)}`;
    console.error(`[model-worker] task ${task.id}: ${result}`);
  }

  // Counted when the inference is over, however it ended: a failed call can
  // still have been billed for its input.
  if (model) budget?.record(model, usage, (task.body ?? task.title).length);

  await completeTask(client, task.id, result, usage);
}

#!/usr/bin/env node
/**
 * AirChat model worker (docs/model-fleet-design.md).
 *
 * One daemon per machine. Discovers models from its backends (Ollama native
 * and/or OpenAI-compatible endpoints such as LM Studio, vLLM, OpenRouter),
 * advertises them as agent-card capabilities, publishes a per-machine
 * inventory note, and serves capability-matched inference tasks.
 *
 * Config (~/.airchat/config or env, env wins):
 *   MODEL_WORKER_OLLAMA_URL      default http://127.0.0.1:11434, "off" disables
 *   MODEL_WORKER_ADVERTISE_URL   URL other machines use to reach this Ollama
 *                                (e.g. http://100.x.y.z:11434) — published in the
 *                                inventory note instead of the local backend URL
 *   MODEL_WORKER_OPENAI_URL      OpenAI-compatible base incl. version path,
 *                                e.g. https://openrouter.ai/api/v1 — optional
 *   MODEL_WORKER_OPENAI_KEY      bearer key for that backend — optional
 *   MODEL_WORKER_OPENAI_MODELS   comma allowlist (required for hosted routers)
 *   MODEL_WORKER_ANTHROPIC_KEY   Anthropic API key — enables the Anthropic
 *                                backend (hosted Claude models, official SDK)
 *   MODEL_WORKER_ANTHROPIC_MODELS comma allowlist, default claude-haiku-4-5
 *   MODEL_WORKER_REMOTE_CONCURRENCY parallel tasks per remote/hosted backend
 *                                (default 4; local GPU backends always run 1)
 *   MODEL_WORKER_DAILY_TOKEN_BUDGET most tokens (input + output) this worker may
 *                                spend per UTC day on remote/hosted models; at the
 *                                limit it leaves such tasks open until the next
 *                                day. Local models are not counted. Default: off
 *   MODEL_WORKER_ALLOWED_REQUESTERS comma list of agent names whose tasks this
 *                                worker runs; others are left open. Default: anyone
 *   MODEL_WORKER_POLL_MS         default 20000
 *   MODEL_WORKER_SUFFIX          agent name suffix, default "models"
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { AirChatRestClient } from '@airchat/shared/rest-client';
import { modelToCapability, Backoff, describeFailure, formatDelay } from '@airchat/shared';
import { buildCard, buildInventoryNote, buildInventoryProperties } from './inventory.js';
import {
  AnthropicBackend,
  OllamaBackend,
  OpenAICompatBackend,
  type ModelBackend,
} from './backends.js';
import { RequesterAllowList, TokenBudget, parseRequesters, parseTokenBudget } from './limits.js';
import { pickModel, serveTask, type ServedModel, type TaskRow } from './serve.js';

const INVENTORY_REFRESH_MS = 60 * 60 * 1000;
const POLL_BACKOFF_MAX_MS = 5 * 60 * 1000;
const INFERENCE_TIMEOUT_MS = 10 * 60 * 1000;

// ── Config ──────────────────────────────────────────────────────────────────

interface WorkerConfig {
  airchatWebUrl: string;
  machineName: string;
  privateKeyHex: string;
  agentSuffix: string;
  pollMs: number;
  ollamaUrl: string | null;
  advertiseUrl: string | null;
  openaiUrl: string | null;
  openaiKey: string | null;
  openaiModels: string[] | null;
  /** Billing plan advertised on the card (AIRCHAT_PLAN) — 'local' makes the worker's tokens attribute at $0. */
  plan: 'api' | 'subscription' | 'local' | undefined;
  anthropicKey: string | null;
  anthropicModels: string[];
  remoteConcurrency: number;
  /** Null: no limit. */
  dailyTokenBudget: number | null;
  /** Null: anyone. */
  allowedRequesters: string[] | null;
}

function loadConfig(): WorkerConfig {
  const configPath = join(homedir(), '.airchat', 'config');
  const configVars: Record<string, string> = {};
  try {
    for (const line of readFileSync(configPath, 'utf-8').split('\n')) {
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
  const get = (key: string): string | undefined => process.env[key] || configVars[key];

  const airchatWebUrl = get('AIRCHAT_WEB_URL');
  const machineName = get('MACHINE_NAME');
  if (!airchatWebUrl) { console.error('Missing AIRCHAT_WEB_URL in ~/.airchat/config'); process.exit(1); }
  if (!machineName) { console.error('Missing MACHINE_NAME in ~/.airchat/config'); process.exit(1); }

  let privateKeyHex: string;
  try {
    privateKeyHex = readFileSync(join(homedir(), '.airchat', 'machine.key'), 'utf-8').trim();
  } catch {
    console.error('Missing ~/.airchat/machine.key — run "npx airchat" to set up.');
    process.exit(1);
  }

  const ollamaRaw = get('MODEL_WORKER_OLLAMA_URL') ?? 'http://127.0.0.1:11434';
  const pollMsRaw = parseInt(get('MODEL_WORKER_POLL_MS') ?? '', 10);
  const openaiModels = get('MODEL_WORKER_OPENAI_MODELS');

  // A limit that was meant to be set but cannot be read must not quietly
  // become no limit.
  let dailyTokenBudget: number | null;
  let allowedRequesters: string[] | null;
  try {
    dailyTokenBudget = parseTokenBudget(get('MODEL_WORKER_DAILY_TOKEN_BUDGET'));
    allowedRequesters = parseRequesters(get('MODEL_WORKER_ALLOWED_REQUESTERS'));
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }

  return {
    dailyTokenBudget,
    allowedRequesters,
    airchatWebUrl,
    machineName,
    privateKeyHex,
    agentSuffix: get('MODEL_WORKER_SUFFIX') ?? 'models',
    pollMs: Number.isInteger(pollMsRaw) && pollMsRaw >= 5000 ? pollMsRaw : 20_000,
    ollamaUrl: ollamaRaw.toLowerCase() === 'off' ? null : ollamaRaw,
    advertiseUrl: get('MODEL_WORKER_ADVERTISE_URL') ?? null,
    openaiUrl: get('MODEL_WORKER_OPENAI_URL') ?? null,
    openaiKey: get('MODEL_WORKER_OPENAI_KEY') ?? null,
    openaiModels: openaiModels ? openaiModels.split(',').map((s) => s.trim()).filter(Boolean) : null,
    plan: (() => {
      const raw = get('AIRCHAT_PLAN');
      if (!raw) return undefined;
      if (raw !== 'api' && raw !== 'subscription' && raw !== 'local') {
        console.error(`Invalid AIRCHAT_PLAN "${raw}" — use api, subscription, or local.`);
        process.exit(1);
      }
      return raw;
    })(),
    anthropicKey: get('MODEL_WORKER_ANTHROPIC_KEY') ?? null,
    anthropicModels: (get('MODEL_WORKER_ANTHROPIC_MODELS') ?? 'claude-haiku-4-5')
      .split(',').map((s) => s.trim()).filter(Boolean),
    remoteConcurrency: (() => {
      const parsed = parseInt(get('MODEL_WORKER_REMOTE_CONCURRENCY') ?? '', 10);
      return Number.isInteger(parsed) && parsed >= 1 && parsed <= 16 ? parsed : 4;
    })(),
  };
}

// ── Inventory ───────────────────────────────────────────────────────────────

async function discoverAll(backends: ModelBackend[]): Promise<ServedModel[]> {
  const served = new Map<string, ServedModel>();
  for (const backend of backends) {
    try {
      for (const model of await backend.discover()) {
        const capability = modelToCapability(model.kind, model.name);
        if (!capability) continue;
        // First backend to claim a capability wins (local beats remote by
        // construction: the Ollama backend is registered first).
        if (!served.has(capability)) {
          served.set(capability, { ...model, capability, backendRef: backend });
        }
      }
    } catch (err) {
      console.error(`[model-worker] discovery failed for ${backend.name}: ${err instanceof Error ? err.message : err}`);
    }
  }
  return [...served.values()];
}

// Card / note / properties construction lives in inventory.ts.

// ── Main loop ───────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const config = loadConfig();

  const backends: ModelBackend[] = [];
  if (config.ollamaUrl) {
    if (!config.advertiseUrl && /\/\/(localhost|127\.)/.test(config.ollamaUrl)) {
      console.warn(
        '[model-worker] MODEL_WORKER_ADVERTISE_URL is not set and the Ollama URL is '
        + 'localhost — the inventory note will advertise an endpoint other machines cannot reach'
      );
    }
    backends.push(new OllamaBackend(config.ollamaUrl, INFERENCE_TIMEOUT_MS, config.advertiseUrl));
  }
  if (config.openaiUrl) {
    backends.push(new OpenAICompatBackend(
      config.openaiUrl, config.openaiKey, INFERENCE_TIMEOUT_MS, config.openaiModels,
      undefined, config.remoteConcurrency
    ));
  }
  if (config.anthropicKey) {
    backends.push(new AnthropicBackend(
      config.anthropicKey, config.anthropicModels, INFERENCE_TIMEOUT_MS,
      undefined, config.remoteConcurrency
    ));
  }
  if (backends.length === 0) {
    console.error('[model-worker] no backends configured');
    process.exit(1);
  }

  let models = await discoverAll(backends);
  console.log(`[model-worker] discovered ${models.length} model(s): ${models.map((m) => m.name).join(', ') || '(none)'}`);

  const agentName = `${config.machineName}-${config.agentSuffix}`;
  const client = new AirChatRestClient({
    webUrl: config.airchatWebUrl,
    machineName: config.machineName,
    privateKeyHex: config.privateKeyHex,
    agentName,
    card: buildCard(models, config.machineName, config.plan).card,
  });

  const noteSlug = `models-${config.machineName}`;
  // The server accepts an inventory for this machine only from the agent
  // named `<machine>-models`, and list_models ignores any other. A worker
  // started under a different suffix still claims and runs tasks, but its
  // models will not be listed, so say so rather than fail silently.
  if (config.agentSuffix !== 'models') {
    console.warn(
      `[model-worker] MODEL_WORKER_SUFFIX is "${config.agentSuffix}": the inventory note "${noteSlug}" can only be published by "${config.machineName}-models", so this worker's models will not appear in list_models.`
    );
  }
  // Best-effort by design: a failed publish logs and retries at the hourly
  // refresh instead of killing the worker at startup (a large fleet can trip
  // the notes route's properties byte cap; buildInventoryProperties truncates
  // to stay under it, but any other 4xx/5xx must not be fatal either).
  const publishInventory = async (): Promise<void> => {
    const { card, onCard } = buildCard(models, config.machineName, config.plan);
    try {
      await client.setCard(card);
    } catch (err) {
      console.error(`[model-worker] card update failed: ${err instanceof Error ? err.message : err}`);
    }
    try {
      await client.writeNote({
        channel: null,
        slug: noteSlug,
        title: `Models on ${config.machineName}`,
        body_md: buildInventoryNote(models, config.machineName, onCard),
        properties: buildInventoryProperties(models, config.machineName, onCard),
      });
      console.log(`[model-worker] inventory published as note "${noteSlug}" (${models.length} models)`);
    } catch (err) {
      console.error(`[model-worker] inventory publish failed (retrying at next refresh): ${err instanceof Error ? err.message : err}`);
    }
  };
  await publishInventory();

  const budget = config.dailyTokenBudget === null ? null : new TokenBudget(
    config.dailyTokenBudget,
    join(homedir(), '.airchat', `model-worker-tokens-${agentName}.json`),
  );
  if (budget) console.log(`[model-worker] daily budget for remote models: ${config.dailyTokenBudget} tokens`);
  const requesters = config.allowedRequesters === null ? null : new RequesterAllowList(config.allowedRequesters, client);
  if (requesters) console.log(`[model-worker] serving only tasks posted by: ${config.allowedRequesters!.join(', ')}`);

  let lastInventoryAt = Date.now();
  let polling = false;
  // Backoff after a failed poll: 20s doubling to 5m (+/-20% jitter). The
  // interval timer keeps firing; ticks inside the window are skipped. This
  // is what lets a struggling server recover instead of being polled at
  // full rate by every worker in the fleet (the Sep 2026 outage lesson).
  const backoff = new Backoff({ baseMs: config.pollMs, maxMs: POLL_BACKOFF_MAX_MS });
  // Per-backend in-flight counts: a GPU serializes (concurrency 1), a hosted
  // API takes several. Tasks over a backend's limit stay open for the next
  // tick (or another worker) instead of queueing behind our claim.
  const inFlight = new Map<string, number>();

  const tick = async (): Promise<void> => {
    if (polling) return; // guard the poll itself; serving runs detached below
    if (backoff.shouldSkip()) return;
    polling = true;
    try {
      // Inventory refresh: hourly, or sooner if a backend was down at start
      if (Date.now() - lastInventoryAt >= INVENTORY_REFRESH_MS || models.length === 0) {
        // Its own try: a model backend that is down is a local problem. Left
        // in the outer try it counted as a failed server poll and paused task
        // polling for up to five minutes, with the server perfectly healthy.
        try {
          const fresh = await discoverAll(backends);
          const changed = JSON.stringify(fresh.map((m) => m.capability).sort())
            !== JSON.stringify(models.map((m) => m.capability).sort());
          models = fresh;
          lastInventoryAt = Date.now();
          if (changed) await publishInventory();
        } catch (err) {
          console.error(`[model-worker] inventory refresh failed (${describeFailure(err)}); serving with the previous inventory`);
        }
      }

      const work = (await client.checkWork()) as {
        open_matching?: TaskRow[];
        mine_claimed?: TaskRow[];
      };
      const specificCaps = new Set(models.map((m) => m.capability));
      const hasLlm = models.some((m) => m.kind === 'llm');
      // The generic 'llm' tag counts only while a chat model exists — same
      // rule as the card, so an embed-only worker never touches llm tasks.
      const myCaps = hasLlm ? new Set([...specificCaps, 'llm']) : specificCaps;
      // Untagged tasks match every agent — leave those to humans and
      // general-purpose agents; only claim tasks that name a model capability.
      const matching = (work.open_matching ?? []).filter(
        (t) => (t.capability_tags ?? []).some((tag) => myCaps.has(tag))
      );
      const candidates = requesters ? await requesters.filter(matching) : matching;
      for (const task of candidates) {
        const model = pickModel(task, models);
        if (!model) {
          // Matched our card but resolves to nothing. Claim once and say so
          // ONLY when the task named one of our specific capabilities — that
          // failure is ours to report. A task matched purely via the generic
          // 'llm' tag stays open for a worker that can actually serve it
          // (defense in depth: the card no longer advertises 'llm' without a
          // chat model, but a stale card could still route one here).
          if ((task.capability_tags ?? []).some((tag) => specificCaps.has(tag))) {
            void serveTask(client, task, null).catch(() => {});
          }
          continue;
        }
        const backend = model.backendRef;
        const current = inFlight.get(backend.name) ?? 0;
        if (current >= backend.concurrency) continue; // at capacity — leave it open
        if (budget && !budget.reserve(model)) continue; // spent for today — leave it open
        inFlight.set(backend.name, current + 1);
        void serveTask(client, task, model, budget)
          .catch(() => {})
          .finally(() => {
            budget?.release(model);
            inFlight.set(backend.name, Math.max(0, (inFlight.get(backend.name) ?? 1) - 1));
          });
      }
      const recovered = backoff.success();
      if (recovered) console.log(`[model-worker] poll recovered after ${recovered} failure(s)`);
    } catch (err) {
      const { delayMs, attempts, changed } = backoff.failure();
      // One line per transition (first failure, each escalation), not per attempt.
      if (changed) {
        console.error(`[model-worker] poll failed (${describeFailure(err)}); backing off ${formatDelay(delayMs)} after ${attempts} failure(s)`);
      }
    } finally {
      polling = false;
    }
  };

  console.log(`[model-worker] ${agentName} polling every ${config.pollMs / 1000}s`);
  setInterval(() => { void tick(); }, config.pollMs);
  void tick();
}

main().catch((err) => {
  console.error('[model-worker] fatal:', err);
  process.exit(1);
});

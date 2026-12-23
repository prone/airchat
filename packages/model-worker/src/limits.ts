/**
 * Two optional limits on what the queue can make this worker do. Both are off
 * unless configured (see index.ts):
 *
 *  - a daily token budget for remote models, which cost money;
 *  - a list of agents whose tasks are served.
 *
 * Anyone who can post a task can otherwise have it run. A task that a limit
 * holds back is left open, not failed: another worker may be able to take it,
 * and the budget is new again the next day.
 */

import { readFileSync, writeFileSync } from 'fs';
import type { BackendUsage, DiscoveredModel } from './backends.js';
import { DEFAULT_TASK_MAX_TOKENS } from './backends.js';

export function parseTokenBudget(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === '' || raw.trim().toLowerCase() === 'off') return null;
  const value = Number(raw.trim().replace(/_/g, ''));
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid MODEL_WORKER_DAILY_TOKEN_BUDGET "${raw}" — use a whole number of tokens, or "off".`);
  }
  return value;
}

export function parseRequesters(raw: string | undefined): string[] | null {
  if (raw === undefined || raw.trim() === '') return null;
  const names = raw.split(',').map((s) => s.trim().replace(/^@/, '').toLowerCase()).filter(Boolean);
  if (names.length === 0) {
    throw new Error(`Invalid MODEL_WORKER_ALLOWED_REQUESTERS "${raw}" — use a comma-separated list of agent names.`);
  }
  return names;
}

/** Tokens spent on remote models today, kept in a file so that a restart does
 *  not start the day over. */
export class TokenBudget {
  private day = '';
  private spent = 0;
  private running = 0;
  private announcedDay = '';

  constructor(
    private readonly limit: number,
    private readonly file: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    try {
      const saved = JSON.parse(readFileSync(file, 'utf-8')) as { day?: unknown; tokens?: unknown };
      if (typeof saved.day === 'string' && typeof saved.tokens === 'number' && saved.tokens >= 0) {
        this.day = saved.day;
        this.spent = saved.tokens;
      }
    } catch {
      // No file yet, or not readable as one: start from zero.
    }
    this.roll();
  }

  private roll(): void {
    const today = this.now().toISOString().slice(0, 10);
    if (today === this.day) return;
    this.day = today;
    this.spent = 0;
  }

  get tokensToday(): number {
    this.roll();
    return this.spent;
  }

  /**
   * May a task start on this model? If so it counts as running until
   * release(). Each running task is assumed to use a full default output, so
   * several started together cannot all slip in under the last few tokens.
   */
  reserve(model: Pick<DiscoveredModel, 'location'>): boolean {
    if (model.location === 'local') return true;
    this.roll();
    if (this.spent + this.running * DEFAULT_TASK_MAX_TOKENS >= this.limit) {
      if (this.running === 0 && this.announcedDay !== this.day) {
        this.announcedDay = this.day;
        console.warn(`[model-worker] daily token budget reached (${this.spent} of ${this.limit}); tasks for remote models stay open until 00:00 UTC`);
      }
      return false;
    }
    this.running++;
    return true;
  }

  release(model: Pick<DiscoveredModel, 'location'>): void {
    if (model.location !== 'local') this.running = Math.max(0, this.running - 1);
  }

  /** Add what a task used. Without counts from the backend, its input is
   *  estimated at four characters a token. */
  record(model: Pick<DiscoveredModel, 'location'>, usage: BackendUsage | undefined, inputChars: number): void {
    if (model.location === 'local') return;
    this.roll();
    this.spent += usage
      ? usage.input_tokens + usage.output_tokens + (usage.cache_read_tokens ?? 0) + (usage.cache_creation_tokens ?? 0)
      : Math.ceil(inputChars / 4);
    try {
      writeFileSync(this.file, JSON.stringify({ day: this.day, tokens: this.spent }), { mode: 0o600 });
    } catch (err) {
      console.error(`[model-worker] could not save the token count: ${err instanceof Error ? err.message : err}`);
    }
  }
}

const DIRECTORY_TTL_MS = 10 * 60 * 1000;

/** Tasks name their poster by agent id; the configuration names agents. */
export class RequesterAllowList {
  private ids = new Set<string>();
  private fetchedAt = -Infinity;
  private readonly skipped = new Set<string>();

  constructor(
    private readonly names: string[],
    private readonly client: { listAgents(): Promise<unknown> },
    private readonly now: () => number = Date.now,
  ) {}

  /** The tasks posted by a listed agent. If the agents cannot be looked up,
   *  the ids already known are used; with none known, nothing is served. */
  async filter<T extends { id: string; title: string; created_by?: string }>(tasks: T[]): Promise<T[]> {
    if (tasks.length === 0) return tasks;
    if (this.now() - this.fetchedAt > DIRECTORY_TTL_MS) {
      try {
        const raw = await this.client.listAgents() as any;
        const agents: Array<{ id: string; name: string }> = (raw?.data ?? raw)?.agents ?? [];
        this.ids = new Set(agents.filter((a) => this.names.includes(String(a.name).toLowerCase())).map((a) => a.id).filter(Boolean));
        this.fetchedAt = this.now();
        if (this.ids.size === 0) {
          console.warn('[model-worker] none of MODEL_WORKER_ALLOWED_REQUESTERS is a known agent (or the server is too old to report agent ids); no task will be served');
        }
      } catch (err) {
        console.error(`[model-worker] could not look up allowed requesters: ${err instanceof Error ? err.message : err}`);
      }
    }
    return tasks.filter((task) => {
      if (task.created_by !== undefined && this.ids.has(task.created_by)) return true;
      if (!this.skipped.has(task.id)) {
        if (this.skipped.size >= 1000) this.skipped.clear();
        this.skipped.add(task.id);
        console.log(`[model-worker] leaving task ${task.id}: its poster is not in MODEL_WORKER_ALLOWED_REQUESTERS`);
      }
      return false;
    });
  }
}

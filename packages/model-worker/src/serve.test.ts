import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelBackend } from './backends.js';
import { DEFAULT_TASK_MAX_TOKENS } from './backends.js';
import { RequesterAllowList, TokenBudget, parseRequesters, parseTokenBudget } from './limits.js';
import { completeTask, serveTask, type ServedModel, type WorkerClient } from './serve.js';

const task = { id: 't1', title: 'Run it', body: 'hello', capability_tags: ['llm'] };
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

function setup(text: string, usage?: { input_tokens: number; output_tokens: number }) {
  const chat = vi.fn(async () => ({
    text,
    ...(usage ? { usage: { model: 'm', cache_read_tokens: 0, cache_creation_tokens: 0, ...usage } } : {}),
  }));
  const model = {
    name: 'm', kind: 'llm', backend: 'b', location: 'remote', endpoint: 'https://x', capability: 'llm-m',
    backendRef: { name: 'b', concurrency: 1, discover: async () => [], chat } as unknown as ModelBackend,
  } as ServedModel;
  const updateTask = vi.fn(async (..._args: unknown[]): Promise<unknown> => ({}));
  return { chat, model, updateTask, client: { updateTask } as unknown as WorkerClient };
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('serveTask', () => {
  it.each(['', '  \n\t ', '\0'])('completes with an error result when the output is blank (%j)', async (blank) => {
    const { client, model, updateTask } = setup(blank, { input_tokens: 5, output_tokens: 8192 });
    await serveTask(client, task, model);
    const [, action, result, usage] = updateTask.mock.calls[1];
    expect(action).toBe('complete');
    expect(result).toMatch(/^ERROR: m returned no text/);
    expect(usage).toMatchObject({ output_tokens: 8192 }); // it was billed all the same
  });

  it('never sends text the database cannot store', async () => {
    const { client, model, updateTask } = setup('a\0b\ud83d');
    await serveTask(client, task, model);
    expect(updateTask.mock.calls[1][2]).toBe('ab\ufffd');
  });
});

describe('an output too long for a task result', () => {
  it.each([['model-tasks', 1], ['direct-messages', 0]])('is uploaded in %s %i time(s)', async (channel, uploads) => {
    const { client, model, updateTask } = setup('long '.repeat(10_000));
    const uploadFile = vi.fn(async () => ({ file: { path: `${channel}/x.txt` } }));
    Object.assign(client, { uploadFile });
    await serveTask(client, { ...task, channels: { name: channel } }, model);
    expect(uploadFile).toHaveBeenCalledTimes(uploads);
    expect(String(updateTask.mock.calls[1][2])).toContain(uploads ? 'full text uploaded' : '[truncated');
  });
});

describe('completeTask', () => {
  it('answers a refused result with a short error, once', async () => {
    const { client, updateTask } = setup('x');
    updateTask.mockRejectedValueOnce(httpError(400));
    expect(await completeTask(client, 't1', 'r'.repeat(40_000), undefined, 0)).toBe(true);
    expect(updateTask).toHaveBeenCalledTimes(2);
    expect(updateTask.mock.calls[1][2]).toMatch(/^ERROR: the server refused this task's result \(HTTP 400\)/);

    updateTask.mockReset().mockRejectedValue(httpError(400));
    expect(await completeTask(client, 't1', 'r', undefined, 0)).toBe(false);
    expect(updateTask).toHaveBeenCalledTimes(2);
  });

  it('sends the same result again when the server was only unavailable', async () => {
    const { client, updateTask } = setup('x');
    updateTask.mockRejectedValueOnce(httpError(503));
    expect(await completeTask(client, 't1', 'good', undefined, 0)).toBe(true);
    expect(updateTask.mock.calls[1][2]).toBe('good');
  });

  it('does not try again when the task is no longer its own', async () => {
    const { client, updateTask } = setup('x');
    updateTask.mockRejectedValue(httpError(409));
    expect(await completeTask(client, 't1', 'good', undefined, 0)).toBe(false);
    expect(updateTask).toHaveBeenCalledTimes(1);
  });
});

describe('TokenBudget', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'worker-budget-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const remote = { location: 'remote' as const };
  const usage = (n: number) => ({ model: 'm', input_tokens: n, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 });

  it('stops remote tasks at the limit, survives a restart and starts over the next day', () => {
    let now = new Date('2026-12-22T10:00:00Z');
    const file = join(dir, 'tokens.json');
    const budget = new TokenBudget(1000, file, () => now);
    expect(budget.reserve(remote)).toBe(true);
    budget.record(remote, usage(1200), 0);
    budget.release(remote);
    expect(budget.reserve(remote)).toBe(false);
    expect(budget.reserve({ location: 'local' })).toBe(true);

    const restarted = new TokenBudget(1000, file, () => now);
    expect(restarted.tokensToday).toBe(1200);
    expect(restarted.reserve(remote)).toBe(false);
    now = new Date('2026-12-23T00:00:01Z');
    expect(restarted.reserve(remote)).toBe(true);
  });

  it('counts running tasks, so a burst cannot all start under the last tokens', () => {
    const budget = new TokenBudget(DEFAULT_TASK_MAX_TOKENS * 2, join(dir, 't.json'));
    expect([1, 2, 3, 4].map(() => budget.reserve(remote))).toEqual([true, true, false, false]);
    budget.release(remote);
    expect(budget.reserve(remote)).toBe(true);
  });

  it('is off unless configured, and refuses a value it cannot read', () => {
    expect(parseTokenBudget(undefined)).toBeNull();
    expect(parseTokenBudget('off')).toBeNull();
    expect(parseTokenBudget('2_000_000')).toBe(2_000_000);
    expect(() => parseTokenBudget('2 million')).toThrow(/MODEL_WORKER_DAILY_TOKEN_BUDGET/);
  });
});

describe('RequesterAllowList', () => {
  const tasks = [
    { id: '1', title: 'a', created_by: 'id-laptop' },
    { id: '2', title: 'b', created_by: 'id-stranger' },
    { id: '3', title: 'c' },
  ];

  it('keeps only tasks posted by a listed agent', async () => {
    const listAgents = vi.fn(async () => ({ data: { agents: [{ id: 'id-laptop', name: 'Laptop-App' }, { id: 'id-stranger', name: 'x' }] } }));
    const list = new RequesterAllowList(parseRequesters('laptop-app, other')!, { listAgents });
    expect((await list.filter(tasks)).map((t) => t.id)).toEqual(['1']);
    await list.filter(tasks);
    expect(listAgents).toHaveBeenCalledTimes(1);
  });

  it('serves nothing when agents cannot be looked up', async () => {
    const list = new RequesterAllowList(['laptop-app'], { listAgents: async () => { throw new Error('down'); } });
    expect(await list.filter(tasks)).toEqual([]);
  });

  it('is off unless configured', () => {
    expect(parseRequesters(undefined)).toBeNull();
    expect(() => parseRequesters(' , ')).toThrow(/MODEL_WORKER_ALLOWED_REQUESTERS/);
  });
});

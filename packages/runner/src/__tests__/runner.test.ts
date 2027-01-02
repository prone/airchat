import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runner, type Approval } from '../runner.js';
import { stateOf, type ListedSession } from '../sessions.js';

const TASK = '6e4763c9-09bd-4c14-8321-a1eab0679451';
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

let root: string;
let clock: number;
let tasks: Record<string, any>;
let note: string;
let approvals: Approval[];
let sessions: ListedSession[];
let started: any[];
let calls: string[];
let fail: Record<string, unknown>;
/** The call reaches the server, but its answer does not come back. */
let lost: string | null;
let noteError: unknown;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'airchat-runner-')));
  clock = Date.parse('2027-01-02T12:00:00Z');
  note = 'the plan';
  tasks = { [TASK]: { id: TASK, title: 'Build it', body: 'See [[build-plan]].', status: 'open', created_by: 'phone-id', capability_tags: ['pc'], channels: { name: 'project-reader' } } };
  approvals = []; sessions = []; started = []; calls = []; fail = {}; lost = null; noteError = null;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const call = (name: string, ...rest: string[]) => {
  if (fail[name]) throw fail[name];
  calls.push([name, ...rest].join(' '));
};
const answered = (name: string) => { if (lost === name) { lost = null; throw new Error('fetch failed'); } };
const make = () => new Runner({ root, from: ['phone'], machineName: 'pc', mode: 'auto' }, {
  openTasks: async () => { call('openTasks'); return Object.values(tasks).filter((t) => t.status === 'open'); },
  agentNames: async () => new Map([['phone-id', 'phone'], ['other-id', 'other']]),
  getTask: async (id) => tasks[id] ?? null,
  readNote: async () => { calls.push('readNote'); if (noteError) throw noteError; return note; },
  approvals: async () => approvals.map((a) => ({ ...a })),
  ask: async (taskId, plan) => {
    call('ask', taskId.slice(0, 8));
    const old = approvals.find((x) => x.task_id === taskId && x.fingerprint === plan.fingerprint);
    if (old) return old.run_status === 'void' ? Object.assign(old, { status: 'pending', run_status: null, decided_at: null }) : old;
    const a: Approval = { id: `approval-${approvals.length}`, task_id: taskId, fingerprint: plan.fingerprint, status: 'pending', run_status: null, decided_at: null };
    approvals.push(a);
    return a;
  },
  cannotOffer: async (taskId, fingerprint, problem) => {
    call('cannotOffer', problem);
    approvals.push({ id: `approval-${approvals.length}`, task_id: taskId, fingerprint, status: 'refused', run_status: null, decided_at: null });
  },
  progress: async (id, status, detail) => { call('progress', status, detail ?? ''); approvals.find((a) => a.id === id)!.run_status = status; },
  claim: async (id) => { call('claim'); if (tasks[id].status !== 'open') throw httpError(409); tasks[id].status = 'claimed'; answered('claim'); },
  renew: async (id) => { call('renew'); if (!tasks[id]) throw httpError(404); if (tasks[id].status !== 'claimed') throw httpError(409); },
  complete: async (id, result) => { if (tasks[id]?.status !== 'claimed') throw httpError(409); call('complete', result); tasks[id].status = 'done'; },
}, {
  list: async () => sessions,
  start: async (opts) => { call('start'); started.push(opts); sessions.push({ id: 'abc', name: opts.name, cwd: opts.folder, status: 'busy' }); },
  stop: async (id) => { call('stop', id); },
}, join(root, 'state.json'), () => {}, () => clock);

const answer = (status: Approval['status'], at = clock) => Object.assign(approvals.at(-1)!, { status, decided_at: new Date(at).toISOString() });
const done = (name: string) => calls.filter((c) => c.startsWith(name));
const resultFile = () => join(root, 'reader', '.airchat', 'result-6e4763c9.md');

describe('before an approval', () => {
  it('asks once, and starts nothing', async () => {
    const runner = make();
    await runner.pass();
    await runner.pass();
    expect(done('ask')).toHaveLength(1);
    expect(started).toEqual([]);
    expect(existsSync(join(root, 'reader'))).toBe(false);
  });
  it('starts nothing after a no or no answer, and does not ask again', async () => {
    for (const status of ['rejected', 'expired'] as const) {
      const runner = make();
      approvals = [];
      calls = [];
      await runner.pass();
      answer(status);
      await runner.pass();
      await make().pass();
      expect(done('ask')).toHaveLength(1);
      expect(started).toEqual([]);
    }
  });
  it('does not offer tasks from others, for other machines or for anyone', async () => {
    tasks[TASK].created_by = 'other-id';
    tasks.b = { ...tasks[TASK], id: 'b', created_by: 'phone-id', capability_tags: ['mac'] };
    tasks.c = { ...tasks[TASK], id: 'c', created_by: 'phone-id', capability_tags: [] };
    tasks.d = { ...tasks[TASK], id: 'd', created_by: undefined };
    await make().pass();
    expect(done('ask')).toEqual([]);
  });
});

describe('after an approval', () => {
  const approved = async () => { const runner = make(); await runner.pass(); answer('approved'); await runner.pass(); return runner; };

  it('claims the task and starts one session with the approved text', async () => {
    const runner = await approved();
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ folder: join(root, 'reader'), mode: 'auto' });
    expect(calls.indexOf('claim')).toBeLessThan(calls.indexOf('start'));
    expect(readFileSync(join(root, 'reader', '.airchat', 'plan-6e4763c9.md'), 'utf-8')).toContain('the plan');
    // What the task says is in the file; the command line holds only our words.
    expect(started[0].prompt).not.toContain('Build it');
    await runner.pass();
    expect(started).toHaveLength(1);
  });
  it('starts nothing when the plan changed, and asks about the new one', async () => {
    const runner = make();
    await runner.pass();
    answer('approved');
    note = 'something else';
    await runner.pass();
    expect(started).toEqual([]);
    expect(done('progress')[0]).toContain('void The plan changed');
    expect(done('ask')).toHaveLength(2);
    // Put back as it was, the first plan can be asked about and approved again.
    note = 'the plan';
    clock += 6 * 60_000;
    await runner.pass();
    expect(done('ask')).toHaveLength(3);
    Object.assign(approvals[0], { status: 'approved', decided_at: new Date(clock).toISOString() });
    await runner.pass();
    expect(started).toHaveLength(1);
  });
  it('starts nothing for an old approval, a task that is gone, or a sender taken off the list', async () => {
    for (const change of [() => { answer('approved', clock - 25 * 3600_000); }, () => { tasks[TASK].status = 'cancelled'; }, () => { tasks[TASK].created_by = 'other-id'; }]) {
      tasks[TASK] = { ...tasks[TASK], status: 'open', created_by: 'phone-id' };
      approvals = []; calls = [];
      const runner = make();
      await runner.pass();
      answer('approved');
      change();
      await runner.pass();
      expect(started).toEqual([]);
      expect(done('progress')).toHaveLength(1);
    }
  });
  it('does not start when the claim is lost to another', async () => {
    const runner = make();
    await runner.pass();
    answer('approved');
    fail.claim = httpError(409);
    await runner.pass();
    expect(started).toEqual([]);
    expect(done('progress')[0]).toContain('could not be claimed');
  });
  it('reports the result once the session has ended', async () => {
    const runner = await approved();
    writeFileSync(resultFile(), 'All tests pass.');
    await runner.pass();
    expect(done('complete')).toEqual([]); // still working on its last turn
    sessions[0].state = 'done';
    await runner.pass();
    expect(done('complete')).toEqual(['complete All tests pass.']);
    expect(done('progress').at(-1)).toBe('progress done All tests pass.');
  });
  it('says once that it is waiting, and once that it goes on', async () => {
    const runner = await approved();
    Object.assign(sessions[0], { status: 'waiting', state: 'blocked', waitingFor: 'permission prompt' });
    await runner.pass();
    await runner.pass();
    expect(done('progress waiting')).toHaveLength(1);
    expect(done('progress waiting')[0]).toContain('claude attach abc');
    Object.assign(sessions[0], { status: 'busy', state: undefined });
    await runner.pass();
    await runner.pass();
    expect(done('progress started')).toHaveLength(2);
  });
  it('keeps waiting when a session ends its turn without a report', async () => {
    const runner = await approved();
    sessions[0].state = 'done';
    await runner.pass();
    expect(done('progress').at(-1)).toContain('may have a question');
    expect(done('complete')).toEqual([]);
  });
  it('hands in the report of a session that ended with a question, and goes on to the next task', async () => {
    const runner = await approved();
    writeFileSync(resultFile(), 'Built. Which colour?');
    Object.assign(sessions[0], { status: 'idle', state: 'blocked' });
    await runner.pass();
    expect(done('complete')).toHaveLength(1);
    expect(done('progress').at(-1)).toMatch(/^progress done It finished with a question.*claude attach abc\n\nBuilt\. Which colour\?$/s);
    expect(done('stop')).toEqual([]); // left open for the answer
    tasks.b = { ...tasks[TASK], id: 'b', status: 'open', title: 'Second' };
    await runner.pass();
    Object.assign(approvals.at(-1)!, { status: 'approved', decided_at: new Date(clock).toISOString() });
    await runner.pass();
    expect(started).toHaveLength(2);
  });
  it('waits when a report is there but the session is stopped in the middle of a turn, or has a question and no report', async () => {
    const runner = await approved();
    Object.assign(sessions[0], { status: 'idle', state: 'blocked' });
    await runner.pass();
    writeFileSync(resultFile(), 'Nearly.');
    Object.assign(sessions[0], { status: 'waiting', state: 'blocked', waitingFor: 'permission prompt' });
    await runner.pass();
    expect(done('complete')).toEqual([]);
  });
  it('fails the task when the session fails or stays gone', async () => {
    let runner = await approved();
    sessions[0].state = 'failed';
    await runner.pass();
    expect(done('complete')[0]).toContain('ERROR: The session stopped');

    tasks[TASK].status = 'open'; approvals = []; calls = []; sessions = [];
    runner = await approved();
    sessions = [];
    for (let i = 0; i < 4; i++) await runner.pass();
    expect(done('complete')).toEqual([]);
    await runner.pass();
    expect(done('complete')[0]).toContain('ERROR: The session is gone');
  });
  it('finds its session again after a restart, and does not start a second', async () => {
    await approved();
    const again = make();
    await again.pass();
    expect(started).toHaveLength(1);
    writeFileSync(resultFile(), 'ok');
    sessions[0].state = 'done';
    await again.pass();
    expect(done('complete')).toHaveLength(1);
  });
  it('tells the server later when it cannot be reached at the end', async () => {
    const runner = await approved();
    writeFileSync(resultFile(), 'ok');
    sessions[0].state = 'done';
    fail.progress = new Error('fetch failed');
    await expect(runner.pass()).rejects.toThrow('fetch failed');
    fail = {};
    await runner.pass();
    expect(done('complete')).toHaveLength(1);
    expect(done('progress').at(-1)).toBe('progress done ok');
  });
  it('renews its claim, and takes back a task the server had released', async () => {
    const runner = await approved();
    clock += 6 * 60_000;
    await runner.pass();
    expect(done('renew')).toHaveLength(1);
    clock += 6 * 60_000;
    tasks[TASK].status = 'open';
    await runner.pass();
    expect(tasks[TASK].status).toBe('claimed');
    expect(done('stop')).toEqual([]);
  });
  it('stops the session when the task is cancelled', async () => {
    const runner = await approved();
    clock += 6 * 60_000;
    tasks[TASK].status = 'cancelled';
    await runner.pass();
    expect(done('stop')).toEqual(['stop abc']);
    expect(done('progress').at(-1)).toContain('failed The task was cancelled');
  });
  it('reports a start that fails', async () => {
    const runner = make();
    await runner.pass();
    answer('approved');
    fail.start = new Error('Workspace not trusted.');
    await runner.pass();
    expect(done('progress').at(-1)).toContain('Workspace not trusted');
    expect(tasks[TASK].status).toBe('done');
  });
  it('goes on after the answer to its claim was lost', async () => {
    const runner = make();
    await runner.pass();
    answer('approved');
    lost = 'claim';
    await expect(runner.pass()).rejects.toThrow('fetch failed');
    expect(started).toEqual([]);
    await make().pass(); // also after a restart
    expect(started).toHaveLength(1);
    expect(done('progress void')).toEqual([]);
  });
  it('hands in the result when the server had given the task back', async () => {
    const runner = await approved();
    writeFileSync(resultFile(), 'ok');
    sessions[0].state = 'done';
    tasks[TASK].status = 'open';
    await runner.pass();
    expect(done('complete')).toEqual(['complete ok']);
  });
  it('stops when the task is deleted', async () => {
    const runner = await approved();
    clock += 6 * 60_000;
    delete tasks[TASK];
    await runner.pass();
    expect(done('stop')).toEqual(['stop abc']);
    await runner.pass();
  });
  it('follows a session that was renamed', async () => {
    const runner = await approved();
    await runner.pass();
    sessions[0].name = 'my own name';
    for (let i = 0; i < 6; i++) await runner.pass();
    expect(done('complete')).toEqual([]);
  });
  it('makes room after four hours of waiting, and not for a session that went on in between', async () => {
    const runner = await approved();
    sessions[0].state = 'done';
    await runner.pass();
    clock += 3 * 3600_000;
    sessions[0].state = undefined;
    await runner.pass();
    sessions[0].state = 'done';
    await runner.pass();
    clock += 3 * 3600_000;
    await runner.pass();
    expect(done('complete')).toEqual([]);
    clock += 3600_000;
    await runner.pass();
    expect(done('complete')[0]).toContain('ERROR: It waited 4 hours');
    expect(done('stop')).toEqual([]);
  });
  it('sends no text a database refuses', async () => {
    const runner = await approved();
    writeFileSync(resultFile(), 'x'.repeat(1998) + '\u{1F600}\0' + 'y'.repeat(9000));
    sessions[0].state = 'done';
    await runner.pass();
    for (const sent of [...done('complete'), ...done('progress')]) expect(sent.isWellFormed() && !sent.includes('\0')).toBe(true);
    expect(done('progress done')).toHaveLength(1);
  });
  it('runs one at a time', async () => {
    mkdirSync(join(root, 'second'));
    tasks.b = { ...tasks[TASK], id: 'bbbbbbbb-1', body: 'Folder: second' };
    tasks = { [TASK]: tasks[TASK], 'bbbbbbbb-1': tasks.b };
    const runner = make();
    await runner.pass();
    for (const a of approvals) Object.assign(a, { status: 'approved', decided_at: new Date(clock).toISOString() });
    await runner.pass();
    await runner.pass();
    expect(started).toHaveLength(1);
    writeFileSync(resultFile(), 'ok');
    sessions[0].state = 'done';
    await runner.pass();
    expect(started).toHaveLength(2);
  });
});

describe('a task that cannot be offered', () => {
  it('is explained once, and does not hold up the others', async () => {
    tasks = { bad: { ...tasks[TASK], id: 'bad', body: 'Folder: src/app' }, ...tasks };
    const runner = make();
    await runner.pass();
    clock += 6 * 60_000;
    await runner.pass();
    await make().pass();
    expect(done('cannotOffer')).toHaveLength(1);
    expect(done('cannotOffer')[0]).toContain('cannot be used as a folder');
    expect(done('ask')).toEqual(['ask 6e4763c9']);
  });
  it('is one whose note the server refuses, but not one it could not read just now', async () => {
    const runner = make();
    noteError = httpError(503);
    await expect(runner.pass()).rejects.toThrow('503');
    expect(done('cannotOffer')).toEqual([]);
    noteError = httpError(400);
    await runner.pass();
    expect(done('cannotOffer')).toHaveLength(1);
  });
  it('is logged when the server refuses the question itself', async () => {
    fail.ask = httpError(400);
    await make().pass();
    expect(approvals).toEqual([]);
  });
});

it('does not read every note again on every pass', async () => {
  const runner = make();
  for (let i = 0; i < 10; i++) { await runner.pass(); clock += 20_000; }
  expect(done('readNote')).toHaveLength(1);
});

describe('stateOf', () => {
  it('reads what claude agents --json prints', () => {
    expect(stateOf({ status: 'waiting', waitingFor: 'permission prompt', state: 'blocked' })).toEqual({ kind: 'waiting', on: 'permission prompt', turnOver: false });
    // As printed for a session that had asked its question in its last message.
    expect(stateOf({ status: 'idle', state: 'blocked' })).toEqual({ kind: 'waiting', on: 'an answer', turnOver: true });
    expect(stateOf({ status: 'idle', state: 'done' }).kind).toBe('ended');
    expect(stateOf({ state: 'failed' }).kind).toBe('failed');
    expect(stateOf({ status: 'busy' }).kind).toBe('working');
    expect(stateOf(undefined).kind).toBe('missing');
  });
});

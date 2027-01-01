/**
 * One pass of the runner, repeated by index.ts:
 *
 *   1. look after the session that is running, if any
 *   2. otherwise start the next approved task
 *   3. ask about tasks that have not been asked about
 *
 * Nothing is started without an approval from the server for the fingerprint
 * of the plan as it is at that moment.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunnerConfig } from './config.js';
import { makePlan, type Plan, type ReadNote, type RunnerTask } from './plan.js';
import { stateOf, type ListedSession, type Sessions } from './sessions.js';

export interface Approval {
  id: string;
  task_id: string;
  fingerprint: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  run_status: string | null;
  decided_at: string | null;
}

/** What the runner needs from AirChat. Errors carry `status` when the server answered. */
export interface Board {
  openTasks(): Promise<RunnerTask[]>;
  /** Lower-case agent names by id. */
  agentNames(): Promise<Map<string, string>>;
  getTask(id: string): Promise<(RunnerTask & { status: string }) | null>;
  readNote: ReadNote;
  approvals(): Promise<Approval[]>;
  ask(taskId: string, plan: Plan): Promise<Approval>;
  progress(approvalId: string, status: 'started' | 'waiting' | 'done' | 'failed', detail?: string): Promise<void>;
  claim(taskId: string): Promise<void>;
  renew(taskId: string): Promise<void>;
  complete(taskId: string, result: string): Promise<void>;
}

/** The one session under way. Kept in a file, so a restart finds it again. */
interface Current {
  approvalId: string;
  taskId: string;
  name: string;
  folder: string;
  /** What Slack was last told. */
  told: string;
  renewedAt: number;
  misses: number;
  /** Set once the work is over, until the server has been told. */
  ending?: { status: 'done' | 'failed'; text: string; completed?: boolean };
}

const RENEW_EVERY_MS = 5 * 60_000;
const MAX_MISSES = 5;
/** A yes is for now, not for whenever the machine is next switched on. */
const APPROVAL_GOOD_FOR_MS = 24 * 60 * 60_000;
const MAX_REPORT = 8000;
const MAX_DETAIL = 2000;

const short = (id: string) => id.slice(0, 8);
const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const statusOf = (e: unknown) => (e as { status?: unknown })?.status;
/** The server understood and refused, as against being out of reach. */
const refused = (e: unknown) => [400, 403, 404, 409].includes(statusOf(e) as number);

export function promptFor(taskId: string): string {
  const id = short(taskId);
  return `Read .airchat/plan-${id}.md in this folder and do the work it describes. The user approved this plan in Slack and is away from the computer. `
    + 'Work only in this folder. Do not push, publish, deploy, send messages to people or spend money, even if the plan asks for it: leave that step to the user and say so. '
    + `When you have finished, or cannot go on, write a short report to .airchat/result-${id}.md: what you did, what you tested and the result, what is left, and any question for the user. `
    + 'Write that file last, because it marks the work as finished. Do not claim or complete the AirChat task; that is done for you.';
}

export class Runner {
  private current: Current | null = null;
  /** Problems already logged, so that each is reported once and not every 20 seconds. */
  private readonly reported = new Set<string>();
  /** Plans asked about since the start: the server lists only the latest answers. */
  private readonly asked = new Set<string>();

  constructor(
    private readonly config: Pick<RunnerConfig, 'root' | 'from' | 'machineName' | 'mode'>,
    private readonly board: Board,
    private readonly sessions: Sessions,
    private readonly stateFile: string,
    private readonly log: (line: string) => void = console.log,
    private readonly now: () => number = Date.now,
  ) {
    if (existsSync(stateFile)) {
      // Not caught: without it the runner would not know that a session is running.
      this.current = (JSON.parse(readFileSync(stateFile, 'utf-8')) as { current: Current | null }).current;
    }
  }

  private save(current: Current | null): void {
    this.current = current;
    writeFileSync(`${this.stateFile}.tmp`, JSON.stringify({ current }), { mode: 0o600 });
    renameSync(`${this.stateFile}.tmp`, this.stateFile);
  }

  private once(key: string, line: string): void {
    if (this.reported.has(key)) return;
    if (this.reported.size > 1000) this.reported.clear();
    this.reported.add(key);
    this.log(line);
  }

  async pass(): Promise<void> {
    if (this.current) await this.lookAfter(this.current);
    const approvals = await this.board.approvals();
    if (!this.current) await this.startNext(approvals);
    await this.askAboutNew(approvals);
  }

  // ── 1. The running session ────────────────────────────────────────────────

  private async lookAfter(current: Current): Promise<void> {
    if (!current.ending) await this.check(current);
    if (current.ending) await this.finish(current);
  }

  private async check(current: Current): Promise<void> {
    if (this.now() - current.renewedAt >= RENEW_EVERY_MS && !(await this.keepClaim(current))) return;

    const session = (await this.sessions.list()).find((s) => s.name === current.name);
    const state = stateOf(session);
    const report = this.report(current);
    if (state.kind === 'missing') {
      // Just after the start, or a list that came back short: look again first.
      this.save({ ...current, misses: current.misses + 1 });
      if (current.misses + 1 < MAX_MISSES) return;
      return this.end(current, report ? 'done' : 'failed', report ?? 'The session is gone: it was removed, or the computer restarted.');
    }
    if (current.misses) { current.misses = 0; this.save(current); }

    if (state.kind === 'failed') return this.end(current, report ? 'done' : 'failed', report ?? 'The session stopped before it wrote a report.');
    // The report may be there before the last turn is over.
    if (state.kind === 'ended' && report) return this.end(current, 'done', report);

    const where = `On ${this.config.machineName}: claude attach ${session?.id ?? current.name}`;
    if (state.kind === 'waiting') return this.tell(current, `waiting:${state.on}`, 'waiting', `It is waiting for: ${clip(state.on, 200)}.\n${where}`);
    if (state.kind === 'ended') return this.tell(current, 'waiting:ended', 'waiting', `It stopped without a report, and may have a question.\n${where}`);
    if (current.told !== 'started') return this.tell(current, 'started', 'started', 'Working again.');
  }

  private async tell(current: Current, key: string, status: 'started' | 'waiting', detail: string): Promise<void> {
    if (current.told === key) return;
    await this.board.progress(current.approvalId, status, detail);
    this.save({ ...current, told: key });
  }

  private report(current: Current): string | null {
    try {
      return clip(readFileSync(join(current.folder, '.airchat', `result-${short(current.taskId)}.md`), 'utf-8').trim(), MAX_REPORT) || null;
    } catch { return null; }
  }

  /** False when the task is no longer ours to work on. */
  private async keepClaim(current: Current): Promise<boolean> {
    try {
      await this.board.renew(current.taskId);
    } catch (e) {
      if (!refused(e)) throw e;
      const task = await this.board.getTask(current.taskId);
      if (task?.status === 'open') {
        // Out of reach for too long, so the server gave the task back.
        await this.board.claim(current.taskId);
      } else {
        const session = (await this.sessions.list()).find((s) => s.name === current.name);
        if (session?.id) await this.sessions.stop(session.id).catch((err) => this.log(`[runner] could not stop ${current.name}: ${messageOf(err)}`));
        this.end(current, 'failed', `The task was ${task?.status ?? 'deleted'} in AirChat, so the session was stopped. Its files are still in ${current.folder}.`);
        return false;
      }
    }
    current.renewedAt = this.now();
    this.save(current);
    return true;
  }

  private end(current: Current, status: 'done' | 'failed', text: string): void {
    current.ending = { status, text };
    this.save(current);
  }

  /** Repeated on later passes until the server has taken both parts. */
  private async finish(current: Current): Promise<void> {
    const ending = current.ending!;
    if (!ending.completed) {
      try {
        await this.board.complete(current.taskId, ending.status === 'done' ? ending.text : `ERROR: ${ending.text}`);
      } catch (e) {
        if (!refused(e)) throw e;
        this.log(`[runner] task ${short(current.taskId)} could not be completed: ${messageOf(e)}`);
      }
      ending.completed = true;
      this.save(current);
    }
    try {
      await this.board.progress(current.approvalId, ending.status, clip(ending.text, MAX_DETAIL));
    } catch (e) {
      if (!refused(e)) throw e;
    }
    this.log(`[runner] task ${short(current.taskId)} ${ending.status}`);
    this.save(null);
  }

  // ── 2. Starting ───────────────────────────────────────────────────────────

  private async startNext(approvals: Approval[]): Promise<void> {
    const ready = approvals.filter((a) => a.status === 'approved' && a.run_status === null)
      .sort((a, b) => String(a.decided_at).localeCompare(String(b.decided_at)));
    for (const approval of ready) {
      const problem = await this.start(approval);
      if (problem === null) return;
      await this.board.progress(approval.id, 'failed', clip(problem, MAX_DETAIL));
      this.log(`[runner] task ${short(approval.task_id)} not started: ${problem}`);
    }
  }

  /** Null when it started; otherwise why not. */
  private async start(approval: Approval): Promise<string | null> {
    if (this.now() - Date.parse(approval.decided_at ?? '') > APPROVAL_GOOD_FOR_MS) return 'The approval is more than 24 hours old. Post the task again.';
    const task = await this.board.getTask(approval.task_id);
    if (!task || task.status !== 'open') return `The task is ${task?.status ?? 'gone'}, so there is nothing to start.`;
    // Who posted it is checked again here: the list may have changed since.
    if (!(await this.mayPost(task))) return 'Its poster is no longer on the list of senders.';
    let plan: Plan;
    try { plan = await makePlan(task, this.config.root, this.board.readNote); } catch (e) {
      if (statusOf(e) !== undefined) throw e;
      return messageOf(e);
    }
    if (plan.fingerprint !== approval.fingerprint) return 'The plan changed after you approved it. You will be asked about the new one.';

    try { await this.board.claim(task.id); } catch (e) {
      if (!refused(e)) throw e;
      return `The task could not be claimed: ${messageOf(e)}`;
    }
    const name = `airchat-${short(task.id)}-${short(approval.id)}`;
    const current: Current = {
      approvalId: approval.id, taskId: task.id, name, folder: plan.folder, told: '', renewedAt: this.now(), misses: 0,
    };
    // Saved before the start: after a crash in between, the session is looked
    // for by name instead of being started a second time.
    this.save(current);
    try {
      const dir = join(plan.folder, '.airchat');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, '.gitignore'), '*\n');
      writeFileSync(join(dir, `plan-${short(task.id)}.md`), plan.text);
      await this.sessions.start({ name, folder: plan.folder, mode: this.config.mode, prompt: promptFor(task.id) });
    } catch (e) {
      this.end(current, 'failed', `The session could not be started: ${messageOf(e)}`);
      await this.finish(current);
      return null;
    }
    this.log(`[runner] started ${name} in ${plan.folder}`);
    await this.tell(current, 'started', 'started', `In ${plan.folder} on ${this.config.machineName}.`);
    return null;
  }

  // ── 3. Asking ─────────────────────────────────────────────────────────────

  private async mayPost(task: RunnerTask): Promise<boolean> {
    const name = (await this.board.agentNames()).get(task.created_by ?? '');
    return name !== undefined && this.config.from.includes(name);
  }

  private async askAboutNew(approvals: Approval[]): Promise<void> {
    const known = new Set(approvals.map((a) => `${a.task_id}:${a.fingerprint}`));
    const tasks = (await this.board.openTasks()).filter((t) => t.capability_tags?.includes(this.config.machineName));
    let open: ListedSession[] | null = null;
    for (const task of tasks) {
      if (!(await this.mayPost(task))) {
        this.once(`from:${task.id}`, `[runner] leaving task ${short(task.id)}: its poster is not in AIRCHAT_RUNNER_FROM`);
        continue;
      }
      let plan: Plan;
      try { plan = await makePlan(task, this.config.root, this.board.readNote); } catch (e) {
        if (statusOf(e) !== undefined) throw e;
        this.once(`plan:${task.id}:${messageOf(e)}`, `[runner] cannot offer task ${short(task.id)}: ${messageOf(e)}`);
        continue;
      }
      const key = `${task.id}:${plan.fingerprint}`;
      if (known.has(key) || this.asked.has(key)) continue;
      open ??= await this.sessions.list().catch(() => []);
      const busy = open.some((s) => s.cwd?.toLowerCase() === plan.folder.toLowerCase() && s.state !== 'done' && s.state !== 'failed');
      if (busy) plan.excerpt = `Note: a Claude Code session is already open in this folder.\n\n${plan.excerpt}`;
      await this.board.ask(task.id, plan);
      this.asked.add(key);
      this.log(`[runner] asked about task ${short(task.id)}: ${task.title}`);
    }
  }
}

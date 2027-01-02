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
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunnerConfig } from './config.js';
import { cut, makePlan, type Plan, type ReadNote, type RunnerTask } from './plan.js';
import { stateOf, type ListedSession, type Sessions } from './sessions.js';

export interface Approval {
  id: string;
  task_id: string;
  fingerprint: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'refused';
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
  /** Tell the person that a task cannot be offered, and why. */
  cannotOffer(taskId: string, fingerprint: string, problem: string): Promise<void>;
  progress(approvalId: string, status: 'started' | 'waiting' | 'done' | 'failed' | 'void', detail?: string): Promise<void>;
  claim(taskId: string): Promise<void>;
  renew(taskId: string): Promise<void>;
  complete(taskId: string, result: string): Promise<void>;
}

/** The one session under way. Kept in a file, so a restart finds it again. */
interface Current {
  approvalId: string;
  taskId: string;
  name: string;
  /** Claude Code's id for the session, once seen: a person may rename it. */
  sessionId?: string;
  folder: string;
  /**
   * Set until the task is known to be ours. The plan is kept with it, so that a
   * claim whose answer was lost is taken up again instead of dropped.
   */
  claiming?: { plan: string; approvedAt: string | null };
  /** Since when it has needed a person, without a break. */
  stuckSince?: number;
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
/** How long a session that needs a person may keep other tasks waiting. */
const STUCK_LIMIT_MS = 4 * 60 * 60_000;
/** A plan that was looked at is looked at again this much later: reading it takes a request per note. */
const LOOK_AGAIN_MS = 5 * 60_000;
const MAX_REPORT = 8000;
const MAX_DETAIL = 2000;

const TOO_OLD = 'The approval is more than 24 hours old. You will be asked again.';

const short = (id: string) => id.slice(0, 8);
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const statusOf = (e: unknown) => (e as { status?: unknown })?.status;
/** The server understood and refused, as against being out of reach. */
const refused = (e: unknown) => [400, 403, 404, 409].includes(statusOf(e) as number);

export function promptFor(taskId: string): string {
  const id = short(taskId);
  return `Read .airchat/plan-${id}.md in this folder and do the work it describes. The user approved this plan in Slack and is away from the computer. `
    + 'Work only in this folder. Do not push, publish, deploy, send messages to people or spend money, even if the plan asks for it: leave that step to the user and say so. '
    + `When you have finished, or cannot go on, write a short report to .airchat/result-${id}.md: what you did, what you tested and the result, what is left, and any question for the user. The user is shown that file and not your last message, so put every question in it. `
    + 'Write that file last, because it marks the work as finished. Do not claim or complete the AirChat task; that is done for you.';
}

export class Runner {
  private current: Current | null = null;
  /** Problems already logged, so that each is reported once and not every 20 seconds. */
  private readonly reported = new Set<string>();
  /** When each task's plan is next put together. */
  private readonly lookAt = new Map<string, number>();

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
    if (this.current?.claiming) await this.launchOrReport(this.current);
    else if (this.current) await this.lookAfter(this.current);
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

    const session = await this.find(current);
    const state = stateOf(session);
    const report = this.resultOf(current);
    if (state.kind === 'missing') {
      // Just after the start, or a list that came back short: look again first.
      this.save({ ...current, misses: current.misses + 1 });
      if (current.misses + 1 < MAX_MISSES) return;
      return this.end(current, report ? 'done' : 'failed', report ?? 'The session is gone: it was removed, or the computer restarted.');
    }
    if (current.misses || (session?.id && current.sessionId !== session.id)) {
      current.misses = 0;
      current.sessionId = session?.id;
      this.save(current);
    }

    if (state.kind === 'failed') return this.end(current, report ? 'done' : 'failed', report ?? 'The session stopped before it wrote a report.');
    // The report may be there before the last turn is over.
    if (state.kind === 'ended' && report) return this.end(current, 'done', report);
    // Finished, with a question at the end: that must not hold up the next
    // task. Said first, because Slack shows only the start of a long report.
    if (state.kind === 'waiting' && state.turnOver && report) {
      return this.end(current, 'done', cut(`It finished with a question for you. The session is still open on ${this.config.machineName}: claude attach ${session?.id ?? current.name}\n\n${report}`, MAX_REPORT));
    }

    if (state.kind === 'working') {
      if (current.stuckSince) { delete current.stuckSince; this.save(current); }
    } else if (!current.stuckSince) {
      current.stuckSince = this.now();
      this.save(current);
    } else if (this.now() - current.stuckSince >= STUCK_LIMIT_MS) {
      return this.end(current, 'failed', `It waited ${STUCK_LIMIT_MS / 3600_000} hours for a person, so other tasks go first now. The session is still open on ${this.config.machineName}: claude attach ${session?.id ?? current.name}`);
    }

    const where = `On ${this.config.machineName}: claude attach ${session?.id ?? current.name}`;
    if (state.kind === 'waiting') return this.tell(current, `waiting:${state.on}`, 'waiting', `It is waiting for: ${cut(state.on, 200)}.\n${where}`);
    if (state.kind === 'ended') return this.tell(current, 'waiting:ended', 'waiting', `It stopped without a report, and may have a question.\n${where}`);
    if (current.told !== 'started') return this.tell(current, 'started', 'started', 'Working again.');
  }

  private async tell(current: Current, key: string, status: 'started' | 'waiting', detail: string): Promise<void> {
    if (current.told === key) return;
    await this.report(current.approvalId, status, detail);
    current.told = key;
    this.save(current);
  }

  /** Tell Slack. A refusal (the approval is gone) must not hold up the work. */
  private async report(approvalId: string, status: Parameters<Board['progress']>[1], detail: string): Promise<void> {
    try {
      await this.board.progress(approvalId, status, cut(detail, MAX_DETAIL));
    } catch (e) {
      if (!refused(e)) throw e;
      this.log(`[runner] "${status}" was not taken: ${messageOf(e)}`);
    }
  }

  private async find(current: Current): Promise<ListedSession | undefined> {
    const all = await this.sessions.list();
    return all.find((s) => current.sessionId && s.id === current.sessionId) ?? all.find((s) => s.name === current.name);
  }

  private resultOf(current: Current): string | null {
    try {
      return cut(readFileSync(join(current.folder, '.airchat', `result-${short(current.taskId)}.md`), 'utf-8').trim(), MAX_REPORT) || null;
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
        const session = await this.find(current);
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
      const result = ending.status === 'done' ? ending.text : `ERROR: ${ending.text}`;
      try {
        try {
          await this.board.complete(current.taskId, result);
        } catch (e) {
          // Out of reach for too long, so the server gave the task back. The
          // work is done all the same: take it again to hand in the result.
          if (!refused(e) || (await this.board.getTask(current.taskId))?.status !== 'open') throw e;
          await this.board.claim(current.taskId);
          await this.board.complete(current.taskId, result);
        }
      } catch (e) {
        if (!refused(e)) throw e;
        this.log(`[runner] task ${short(current.taskId)} could not be completed: ${messageOf(e)}`);
      }
      ending.completed = true;
      this.save(current);
    }
    await this.report(current.approvalId, ending.status, ending.text);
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
      await this.notStarted(approval.id, approval.task_id, problem);
    }
  }

  private async notStarted(approvalId: string, taskId: string, problem: string): Promise<void> {
    await this.report(approvalId, 'void', problem);
    this.lookAt.delete(taskId);
    this.log(`[runner] task ${short(taskId)} not started: ${problem}`);
  }

  /** Null when it started; otherwise why not. */
  private async start(approval: Approval): Promise<string | null> {
    if (this.now() - Date.parse(approval.decided_at ?? '') > APPROVAL_GOOD_FOR_MS) return TOO_OLD;
    const task = await this.board.getTask(approval.task_id);
    if (!task || task.status !== 'open') return `The task is ${task?.status ?? 'gone'}, so there is nothing to start.`;
    // Who posted it is checked again here: the list may have changed since.
    if (!(await this.mayPost(task))) return 'Its poster is no longer on the list of senders.';
    let plan: Plan;
    try { plan = await makePlan(task, this.config.root, this.board.readNote); } catch (e) {
      if (statusOf(e) !== undefined && !refused(e)) throw e;
      return messageOf(e);
    }
    if (plan.fingerprint !== approval.fingerprint) return 'The plan changed after you approved it. You will be asked about the new one.';

    const name = `airchat-${short(task.id)}-${short(approval.id)}`;
    const current: Current = {
      approvalId: approval.id, taskId: task.id, name, folder: plan.folder, told: '', renewedAt: this.now(), misses: 0,
      claiming: { plan: plan.text, approvedAt: approval.decided_at },
    };
    return this.launch(current);
  }

  /** Take up a claim that an earlier pass could not finish. */
  private async launchOrReport(current: Current): Promise<void> {
    const problem = this.now() - Date.parse(current.claiming!.approvedAt ?? '') > APPROVAL_GOOD_FOR_MS ? TOO_OLD : await this.launch(current);
    if (problem === null) return;
    await this.notStarted(current.approvalId, current.taskId, problem);
    this.save(null);
  }

  /** Claim the task and start the session. Null when that is settled; otherwise why it was not possible. */
  private async launch(current: Current): Promise<string | null> {
    const { plan } = current.claiming!;
    this.save(current);
    try {
      await this.board.claim(current.taskId);
    } catch (e) {
      if (!refused(e)) throw e;
      // Ours already, if the answer to an earlier claim was lost.
      try { await this.board.renew(current.taskId); } catch (again) {
        if (!refused(again)) throw again;
        this.save(null);
        return `The task could not be claimed: ${messageOf(e)}`;
      }
    }
    // Saved before the start: after a crash in between, the session is looked
    // for by name instead of being started a second time.
    delete current.claiming;
    current.renewedAt = this.now();
    this.save(current);
    const { name, taskId } = current;
    try {
      const dir = join(current.folder, '.airchat');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, '.gitignore'), '*\n');
      // A report left by an earlier run would end this one at once.
      rmSync(join(dir, `result-${short(taskId)}.md`), { force: true });
      writeFileSync(join(dir, `plan-${short(taskId)}.md`), plan);
      await this.sessions.start({ name, folder: current.folder, mode: this.config.mode, prompt: promptFor(taskId) });
    } catch (e) {
      this.end(current, 'failed', `The session could not be started: ${messageOf(e)}`);
      await this.finish(current);
      return null;
    }
    this.log(`[runner] started ${name} in ${current.folder}`);
    await this.tell(current, 'started', 'started', `In ${current.folder} on ${this.config.machineName}.`);
    return null;
  }

  // ── 3. Asking ─────────────────────────────────────────────────────────────

  private async mayPost(task: RunnerTask): Promise<boolean> {
    const name = (await this.board.agentNames()).get(task.created_by ?? '');
    return name !== undefined && this.config.from.includes(name);
  }

  private async askAboutNew(approvals: Approval[]): Promise<void> {
    const known = new Set(approvals.filter((a) => a.run_status !== 'void').map((a) => `${a.task_id}:${a.fingerprint}`));
    const tasks = (await this.board.openTasks()).filter((t) => t.capability_tags?.includes(this.config.machineName));
    const ids = new Set(tasks.map((t) => t.id));
    for (const id of this.lookAt.keys()) if (!ids.has(id)) this.lookAt.delete(id);
    let open: ListedSession[] | null = null;
    for (const task of tasks) {
      if (this.now() < (this.lookAt.get(task.id) ?? 0)) continue;
      if (!(await this.mayPost(task))) {
        this.once(`from:${task.id}`, `[runner] leaving task ${short(task.id)}: its poster is not in AIRCHAT_RUNNER_FROM`);
        continue;
      }
      let plan: Plan;
      try { plan = await makePlan(task, this.config.root, this.board.readNote); } catch (e) {
        if (statusOf(e) !== undefined && !refused(e)) throw e;
        await this.sayWhyNot(task, messageOf(e), known);
        continue;
      }
      this.lookAt.set(task.id, this.now() + LOOK_AGAIN_MS);
      if (known.has(`${task.id}:${plan.fingerprint}`)) continue;
      open ??= await this.sessions.list().catch(() => []);
      const busy = open.some((s) => s.cwd?.toLowerCase() === plan.folder.toLowerCase() && s.state !== 'done' && s.state !== 'failed');
      if (busy) plan.excerpt = `Note: a Claude Code session is already open in this folder.\n\n${plan.excerpt}`;
      let approval: Approval;
      try { approval = await this.board.ask(task.id, plan); } catch (e) {
        if (!refused(e)) throw e;
        this.once(`ask:${task.id}:${messageOf(e)}`, `[runner] could not ask about task ${short(task.id)}: ${messageOf(e)}`);
        continue;
      }
      // Slack has not yet said that the last approval came to nothing.
      if (approval.run_status === 'void') { this.lookAt.delete(task.id); continue; }
      if (approval.status === 'pending') this.log(`[runner] asked about task ${short(task.id)}: ${task.title}`);
    }
  }

  /** The person is away from this computer, so a line in its log would reach nobody. */
  private async sayWhyNot(task: RunnerTask, problem: string, known: Set<string>): Promise<void> {
    this.lookAt.set(task.id, this.now() + LOOK_AGAIN_MS);
    const text = cut(problem, MAX_DETAIL);
    const fingerprint = createHash('sha256').update(JSON.stringify(['cannot offer', task.id, text])).digest('hex');
    if (known.has(`${task.id}:${fingerprint}`)) return;
    this.once(`plan:${task.id}:${text}`, `[runner] cannot offer task ${short(task.id)}: ${text}`);
    try { await this.board.cannotOffer(task.id, fingerprint, text); } catch (e) { if (!refused(e)) throw e; }
  }
}

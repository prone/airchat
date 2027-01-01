/** Claude Code background sessions: start one, see how it is doing, stop it. */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Mode } from './config.js';

export type SessionState =
  | { kind: 'working' }
  /** Stuck until someone answers, for example a permission question. */
  | { kind: 'waiting'; on: string }
  /** The turn is over. */
  | { kind: 'ended' }
  | { kind: 'failed' }
  | { kind: 'missing' };

export interface ListedSession {
  id?: string; name?: string; cwd?: string; kind?: string; status?: string; state?: string; waitingFor?: string;
}

export interface Sessions {
  list(): Promise<ListedSession[]>;
  start(opts: { name: string; folder: string; mode: Mode; prompt: string }): Promise<void>;
  stop(id: string): Promise<void>;
}

export function stateOf(session: ListedSession | undefined): SessionState {
  if (!session) return { kind: 'missing' };
  if (session.state === 'failed' || session.state === 'stopped') return { kind: 'failed' };
  if (session.state === 'blocked' || session.status === 'waiting') return { kind: 'waiting', on: session.waitingFor ?? 'an answer' };
  if (session.state === 'done') return { kind: 'ended' };
  return { kind: 'working' };
}

export function findClaude(configured: string | null, home = homedir(), exists = existsSync): string {
  if (configured) return configured;
  const local = join(home, '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  return exists(local) ? local : 'claude';
}

/** No shell: a name or a path is one argument, whatever is in it. */
function run(command: string, args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { cwd, timeout: 60_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      const said = `${stderr}\n${stdout}`.trim().slice(0, 600);
      reject(new Error(said || error.message.slice(0, 600)));
    }).stdin?.end();
  });
}

export class ClaudeSessions implements Sessions {
  constructor(private readonly claude: string) {}

  async list(): Promise<ListedSession[]> {
    const parsed: unknown = JSON.parse(await run(this.claude, ['agents', '--json', '--all']));
    if (!Array.isArray(parsed)) throw new Error('claude agents --json did not answer with a list');
    return parsed as ListedSession[];
  }

  async start({ name, folder, mode, prompt }: { name: string; folder: string; mode: Mode; prompt: string }): Promise<void> {
    await run(this.claude, ['--bg', '--name', name, '--permission-mode', mode, prompt], folder);
  }

  async stop(id: string): Promise<void> {
    await run(this.claude, ['stop', id]);
  }
}

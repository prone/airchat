/** Claude Code background sessions: start one, see how it is doing, stop it. */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type { Mode } from './config.js';

export type SessionState =
  | { kind: 'working' }
  /**
   * Needs a person. `turnOver`: it ended its turn with a question, as against
   * being stopped in the middle of one, for example by a permission question.
   */
  | { kind: 'waiting'; on: string; turnOver: boolean }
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
  if (session.state === 'blocked' || session.status === 'waiting') {
    return { kind: 'waiting', on: session.waitingFor ?? 'an answer', turnOver: session.status === 'idle' && !session.waitingFor };
  }
  if (session.state === 'done') return { kind: 'ended' };
  return { kind: 'working' };
}

/**
 * The claude program. Without a shell Windows starts only real programs, and
 * npm puts a claude.cmd in PATH, so there the .exe behind it is looked up.
 */
export function findClaude(
  configured: string | null, home = homedir(), exists: (path: string) => boolean = existsSync,
  windows = process.platform === 'win32', path = process.env.PATH ?? '',
): string {
  const behind = (shim: string) => join(dirname(shim), 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
  if (configured) return windows && /\.(cmd|ps1)$/i.test(configured) ? behind(configured) : configured;
  const local = join(home, '.local', 'bin', windows ? 'claude.exe' : 'claude');
  if (exists(local)) return local;
  if (windows) {
    for (const dir of path.split(delimiter).filter(Boolean)) {
      if (exists(join(dir, 'claude.exe'))) return join(dir, 'claude.exe');
      if (exists(join(dir, 'claude.cmd')) && exists(behind(join(dir, 'claude.cmd')))) return behind(join(dir, 'claude.cmd'));
    }
  }
  return 'claude';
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

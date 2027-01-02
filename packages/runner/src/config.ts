/** Settings from ~/.airchat/config (environment variables win). */
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, parse, relative, isAbsolute } from 'node:path';

/** `bypassPermissions` is left out on purpose: nobody is watching. */
export const MODES = ['auto', 'acceptEdits', 'dontAsk', 'manual'] as const;
export type Mode = (typeof MODES)[number];

export interface RunnerConfig {
  webUrl: string;
  machineName: string;
  /** Agents whose tasks are offered, lower case. */
  from: string[];
  /** The folder that holds the projects, with links resolved. */
  root: string;
  mode: Mode;
  claude: string | null;
  pollMs: number;
}

export function parseConfigFile(text: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    const eq = trimmed.indexOf('=');
    if (!trimmed || trimmed.startsWith('#') || eq === -1) continue;
    vars[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return vars;
}

/** Throws with what to fix. A setting that cannot be read never turns into a wider one. */
export function readConfig(
  get: (key: string) => string | undefined,
  realpath: (path: string) => string = (p) => realpathSync.native(p),
  home: string = homedir(),
): RunnerConfig {
  if ((get('AIRCHAT_RUNNER') ?? '').toLowerCase() !== 'on') {
    throw new Error('The runner is off. Set AIRCHAT_RUNNER=on in ~/.airchat/config to use it.');
  }
  const webUrl = get('AIRCHAT_WEB_URL');
  const machineName = get('MACHINE_NAME')?.toLowerCase();
  if (!webUrl || !machineName) throw new Error('Missing AIRCHAT_WEB_URL or MACHINE_NAME in ~/.airchat/config');

  // Tasks name the machine as a capability tag, which has this form.
  if (!/^[a-z0-9][a-z0-9-]{0,49}$/.test(machineName)) {
    throw new Error('The runner needs a MACHINE_NAME of at most 50 lowercase letters, digits and hyphens, because tasks are tagged with it.');
  }

  const from = (get('AIRCHAT_RUNNER_FROM') ?? '').split(',').map((s) => s.trim().replace(/^@/, '').toLowerCase()).filter(Boolean);
  if (from.length === 0) throw new Error('AIRCHAT_RUNNER_FROM is empty: list the agents whose tasks may be offered, separated by commas.');

  const rawRoot = get('AIRCHAT_RUNNER_ROOT');
  if (!rawRoot || !isAbsolute(rawRoot)) throw new Error('AIRCHAT_RUNNER_ROOT must be the full path of the folder that holds your projects.');
  let root: string;
  let realHome: string;
  try { root = realpath(rawRoot); } catch { throw new Error(`AIRCHAT_RUNNER_ROOT does not exist: ${rawRoot}`); }
  try { realHome = realpath(home); } catch { realHome = home; }
  // Home, or a folder above it, would let a task name ".ssh" as its project.
  const toHome = relative(root, realHome);
  if (root === parse(root).root || toHome === '' || (!toHome.startsWith('..') && !isAbsolute(toHome))) {
    throw new Error('AIRCHAT_RUNNER_ROOT must be a folder for projects, not your home folder or one above it.');
  }

  const mode = get('AIRCHAT_RUNNER_MODE') ?? 'auto';
  if (!MODES.includes(mode as Mode)) throw new Error(`AIRCHAT_RUNNER_MODE must be one of ${MODES.join(', ')}.`);

  return { webUrl, machineName, from, root, mode: mode as Mode, claude: get('AIRCHAT_RUNNER_CLAUDE') ?? null, pollMs: 20_000 };
}

export function loadConfig(): RunnerConfig {
  let vars: Record<string, string>;
  try {
    vars = parseConfigFile(readFileSync(join(homedir(), '.airchat', 'config'), 'utf-8'));
  } catch {
    throw new Error('Missing ~/.airchat/config — run "npx airchat" to set up.');
  }
  return readConfig((key) => process.env[key] || vars[key] || undefined);
}

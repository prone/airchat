import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync, execSync, spawn } from 'node:child_process';
import type { McpLaunch } from './harnesses.js';

// The checkout the MCP server and the hooks run from: fetch it, install and
// build it, and see that the server starts.

const REPO_URL = 'https://github.com/prone/airchat.git';
/** npm and tsc print a lot; the default limit of 1 MB ends the command. */
const RUN = { stdio: 'pipe' as const, maxBuffer: 64 * 1024 * 1024 };

export interface Step { ok: boolean; message: string }

/** The last lines of a program's output, without the stack frames that push the reason out of view. */
const lastLines = (text: string): string =>
  text.split('\n').filter((l) => l.trim() && !/^\s+at /.test(l)).slice(-6).join('\n    ');

/** Why a command failed. */
function reason(e: any): string {
  return lastLines(`${e?.stdout ?? ''}\n${e?.stderr ?? ''}`.trim() || String(e?.message ?? e));
}

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { ...RUN, encoding: 'utf-8' }).trim();

const newer = (a: string, b: string): boolean => {
  const [x, y] = [a, b].map((v) => v.replace(/^v/, '').split('.').map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};

/**
 * The version tag to move a checkout to, or null to leave it alone. Only a
 * checkout setup made itself is moved: one that sits on a release tag, with no
 * branch and no local changes. Anything else is somebody's working copy.
 */
export function upgradeTarget(dir: string, version: string): string | null {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return null;
  try {
    const current = git(dir, 'describe', '--tags', '--exact-match', 'HEAD');
    if (!/^v\d+\.\d+\.\d+$/.test(current) || !newer(version, current)) return null;
    if (git(dir, 'rev-parse', '--abbrev-ref', 'HEAD') !== 'HEAD') return null;
    if (git(dir, 'status', '--porcelain', '--untracked-files=no')) return null;
    return `v${version}`;
  } catch {
    return null;
  }
}

/**
 * Get the code. A release of this package installs the code of the same
 * release, not whatever the main branch holds that day.
 */
export function fetchRepo(dir: string, version: string): Step & { changed: boolean } {
  const tag = /^\d+\.\d+\.\d+$/.test(version) ? `v${version}` : null;
  try {
    if (!fs.existsSync(path.join(dir, 'packages', 'mcp-server'))) {
      if (fs.existsSync(dir) && fs.readdirSync(dir).length) {
        return { ok: false, changed: false, message: `${dir} exists and is not an AirChat checkout. Run "npx airchat" again and choose another folder.` };
      }
      execFileSync('git', ['clone', '--quiet', '--depth', '1', ...(tag ? ['--branch', tag] : []), '--', REPO_URL, dir], RUN);
      return { ok: true, changed: true, message: `Cloned AirChat ${tag ?? '(main branch)'} to ${dir}` };
    }
    const target = upgradeTarget(dir, version);
    if (!target) return { ok: true, changed: false, message: `Using the AirChat checkout at ${dir}` };
    git(dir, 'fetch', '--quiet', '--depth', '1', 'origin', `refs/tags/${target}:refs/tags/${target}`);
    git(dir, 'checkout', '--quiet', target);
    return { ok: true, changed: true, message: `Updated ${dir} to ${target}` };
  } catch (e) {
    return { ok: false, changed: false, message: `Could not fetch AirChat: ${reason(e)}` };
  }
}

/**
 * Install dependencies when they are missing or the code changed, and always
 * build: the MCP server imports @airchat/shared from its dist folder, which a
 * clone does not have.
 */
export function buildRepo(dir: string, opts: { reinstall: boolean; slack: boolean }): Step {
  // Fixed command lines, so a shell is safe here; on Windows npm needs one.
  try {
    if (opts.reinstall || !fs.existsSync(path.join(dir, 'node_modules', 'tsx'))) execSync('npm ci --no-audit --no-fund', { ...RUN, cwd: dir });
  } catch (e) {
    return { ok: false, message: `npm ci failed in ${dir}:\n    ${reason(e)}` };
  }
  try {
    const packages = ['@airchat/shared', '@airchat/mcp-server', ...(opts.slack ? ['@airchat/slack-bridge'] : [])];
    for (const name of packages) execSync(`npm run build --workspace ${name}`, { ...RUN, cwd: dir });
    return { ok: true, message: `Installed and built in ${dir}` };
  } catch (e) {
    return { ok: false, message: `The build failed in ${dir}:\n    ${reason(e)}` };
  }
}

export function mcpLaunch(dir: string, nodePath: string): McpLaunch {
  return {
    nodePath,
    // Not node_modules/.bin/tsx: on Windows that is a shell script, which
    // Node cannot run.
    tsxPath: path.join(dir, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
    serverPath: path.join(dir, 'packages', 'mcp-server', 'src', 'index.ts'),
  };
}

/** Start the MCP server as a harness would and wait for it to answer `initialize`. */
export function probeMcpServer(launch: McpLaunch, cwd: string, timeoutMs = 30_000): Promise<Step> {
  return new Promise((resolve) => {
    const child = spawn(launch.nodePath, [launch.tsxPath, launch.serverPath], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let settled = false;
    const finish = (step: Step) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.destroy();
      child.kill();
      resolve(step);
    };
    const failed = (what: string) => finish({
      ok: false,
      message: `The MCP server ${what}.\n    ${lastLines(err)}\n    Try it yourself: "${launch.nodePath}" "${launch.tsxPath}" "${launch.serverPath}"`,
    });
    const timer = setTimeout(() => failed(`did not answer within ${Math.round(timeoutMs / 1000)} seconds`), timeoutMs);
    child.stderr.on('data', (d) => { err = (err + d).slice(-8192); });
    child.stdout.on('data', (d) => {
      out = (out + d).slice(-65536);
      for (const line of out.split('\n')) {
        try {
          const message = JSON.parse(line);
          if (message?.id === 1 && message.result?.serverInfo) return finish({ ok: true, message: 'The MCP server starts and answers' });
        } catch { /* not a whole line yet */ }
      }
    });
    child.stdin.on('error', () => { /* it ended; the exit handler reports that */ });
    child.on('error', (e) => failed(`could not be started (${e.message})`));
    child.on('exit', (code) => failed(`stopped (exit code ${code}) instead of answering`));
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'airchat-setup', version: '1' } },
    }) + '\n');
  });
}

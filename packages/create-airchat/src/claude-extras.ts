import * as fs from 'node:fs';
import * as path from 'node:path';
import { addWakeHooks, addWorkHooks, buildHookCommand, claudeDir, hasWakeHooks, removeAirchatHooks, unregisterMcp } from './harnesses.js';
import type { Step } from './repo-install.js';
import { safeWrite } from './safe-write.js';

// What setup puts in Claude Code's own folder besides the MCP server, and
// taking all of it out again.

/** The slash commands setup installs. airchat-setup.md is among them. */
const COMMAND_FILE = /^airchat-(agents|check|handoff|post|read|search|setup|update)\.md$/;

/** Claude Code's settings, or a message saying why they cannot be changed. Never replaces what it cannot read. */
function readSettings(file: string): any {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch (e: any) {
    if (e?.code === 'ENOENT') return {};
    throw e;
  }
  if (!text.trim()) return {};
  let settings: unknown;
  try { settings = JSON.parse(text); } catch { throw new Error(`${file} is not valid JSON. It was left untouched; correct it and run "npx airchat" again.`); }
  if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) throw new Error(`${file} is not a JSON object. It was left untouched.`);
  return settings;
}

export function installHooks(home: string, opts: { repo: string; nodePath: string; wake: boolean }): Step {
  try {
    const file = path.join(claudeDir(home), 'settings.json');
    const settings = readSettings(file);
    // Each path is quoted as one shell word. Throws, and so fails this step
    // with a message, for a path that cannot be quoted.
    const script = (name: string) => buildHookCommand(opts.nodePath, path.join(opts.repo, 'scripts', name));
    const changed: string[] = addWorkHooks(settings, script('check-work.mjs'));
    // Hooks from an earlier run are kept working even when waking is off: the
    // config can turn it on again, and the gate must not be a dead path then.
    if (opts.wake || hasWakeHooks(settings)) {
      changed.push(...addWakeHooks(settings, {
        wait: script('wake-wait.mjs'), gate: script('wake-gate.mjs'), inject: script('wake-inject.mjs'),
      }).map((event) => `${event} (wake)`));
    }
    if (!changed.length) return { ok: true, message: `Hooks already in place in ${file}` };
    safeWrite(file, JSON.stringify(settings, null, 2) + '\n', { backup: true });
    return { ok: true, message: `Hooks → ${file} (${changed.join(', ')})` };
  } catch (e: any) {
    return { ok: false, message: `Hooks not installed: ${e.message}` };
  }
}

export function installSlashCommands(home: string, repo: string): Step {
  try {
    const from = path.join(repo, 'setup');
    const to = path.join(claudeDir(home), 'commands');
    const files = fs.readdirSync(from).filter((f) => COMMAND_FILE.test(f));
    for (const f of files) safeWrite(path.join(to, f), fs.readFileSync(path.join(from, f), 'utf-8'), { backup: true });
    return { ok: true, message: `${files.length} slash commands → ${to}` };
  } catch (e: any) {
    return { ok: false, message: `Slash commands not installed: ${e.message}` };
  }
}

/** Undo what setup did to the harnesses. ~/.airchat, the checkout and the server are left alone. */
export function uninstall(home: string): Step[] {
  const steps: Step[] = unregisterMcp(home);
  const file = path.join(claudeDir(home), 'settings.json');
  try {
    const settings = readSettings(file);
    if (removeAirchatHooks(settings)) {
      safeWrite(file, JSON.stringify(settings, null, 2) + '\n', { backup: true });
      steps.push({ ok: true, message: `Hooks removed from ${file}` });
    }
  } catch (e: any) {
    steps.push({ ok: false, message: e.message });
  }
  const commands = path.join(claudeDir(home), 'commands');
  let names: string[] = [];
  try { names = fs.readdirSync(commands).filter((f) => COMMAND_FILE.test(f)); } catch { /* none */ }
  for (const name of names) fs.rmSync(path.join(commands, name), { force: true });
  if (names.length) steps.push({ ok: true, message: `${names.length} slash commands removed from ${commands}` });
  return steps;
}

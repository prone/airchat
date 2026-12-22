import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// Harness commands (`claude mcp remove`) must not run against the real ones.
vi.mock('node:child_process', async (original) => ({
  ...await original<object>(), execFileSync: () => { throw new Error('not installed'); },
}));
const { installHooks, installSlashCommands, uninstall } = await import('../claude-extras.js');
const { safeWrite } = await import('../safe-write.js');

let base: string;
let home: string;
let claude: string;
const repo = path.resolve(__dirname, '../../../..');
const before = process.env.CLAUDE_CONFIG_DIR;
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'airchat-extras-'));
  home = path.join(base, 'home');
  // Not under the home folder: CLAUDE_CONFIG_DIR is what decides.
  claude = path.join(base, 'claude-work');
  fs.mkdirSync(home);
  fs.mkdirSync(claude);
  process.env.CLAUDE_CONFIG_DIR = claude;
});
afterEach(() => {
  if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before;
  fs.rmSync(base, { recursive: true, force: true });
});
const settingsFile = () => path.join(claude, 'settings.json');
const settings = () => JSON.parse(fs.readFileSync(settingsFile(), 'utf-8'));
const mine = { hooks: [{ type: 'command', command: '/my/own.sh' }] };

describe('installHooks', () => {
  it('writes to CLAUDE_CONFIG_DIR and not to ~/.claude', () => {
    expect(installHooks(home, { repo, nodePath: '/n/node', wake: false }).ok).toBe(true);
    expect(settings().hooks.Stop[0].hooks[0].command).toContain('check-work.mjs');
    expect(installSlashCommands(home, repo).ok).toBe(true);
    expect(fs.existsSync(path.join(claude, 'commands', 'airchat-check.md'))).toBe(true);
    expect(fs.existsSync(path.join(home, '.claude'))).toBe(false);
  });

  it('repairs hooks that point at a Node or a checkout that is gone, waking declined or not', () => {
    installHooks(home, { repo: '/gone/airchat', nodePath: '/gone/node', wake: true });
    const old = settings();
    old.hooks.Stop.push(mine);
    old.hooks.Stop[0].hooks[0].timeout = 99;
    // A gate that only sees one tool is no gate.
    old.hooks.PreToolUse[0].matcher = 'Bash';
    fs.writeFileSync(settingsFile(), JSON.stringify(old));
    installHooks(home, { repo: '/new/airchat', nodePath: '/new/node', wake: false });
    const now = settings();
    expect(JSON.stringify(now)).not.toContain('/gone');
    expect(now.hooks.Stop).toHaveLength(3);
    expect(now.hooks.Stop).toContainEqual(mine);
    expect(now.hooks.Stop[0].hooks[0].timeout).toBe(99);
    expect(now.hooks.PreToolUse).toEqual([{ matcher: '', hooks: [{ type: 'command', command: '/new/node /new/airchat/scripts/wake-gate.mjs', timeout: 10 }] }]);
    expect(JSON.parse(fs.readFileSync(`${settingsFile()}.airchat-bak`, 'utf-8'))).toEqual(old);
    expect(installHooks(home, { repo: '/new/airchat', nodePath: '/new/node', wake: false }).message).toContain('already in place');
  });

  it.each(['null', '[1]', '{"hooks": []}', '{ // comment\n}'])('leaves settings it cannot use as they are: %s', (text) => {
    fs.writeFileSync(settingsFile(), text);
    expect(installHooks(home, { repo, nodePath: '/n/node', wake: false }).ok).toBe(false);
    expect(fs.readFileSync(settingsFile(), 'utf-8')).toBe(text);
  });
});

describe('uninstall', () => {
  it('takes out what setup put in, and nothing else', () => {
    fs.writeFileSync(settingsFile(), JSON.stringify({ model: 'x', hooks: { Stop: [mine] } }));
    const cursor = path.join(home, '.cursor', 'mcp.json');
    fs.mkdirSync(path.dirname(cursor));
    fs.writeFileSync(cursor, JSON.stringify({ mcpServers: { airchat: {}, other: { command: 'o' } } }));
    installHooks(home, { repo, nodePath: '/n/node', wake: true });
    installSlashCommands(home, repo);
    fs.writeFileSync(path.join(claude, 'commands', 'airchat-mine.md'), 'mine');
    expect(uninstall(home).every((s) => s.ok)).toBe(true);
    expect(settings()).toEqual({ model: 'x', hooks: { Stop: [mine] } });
    expect(JSON.parse(fs.readFileSync(cursor, 'utf-8'))).toEqual({ mcpServers: { other: { command: 'o' } } });
    expect(fs.readdirSync(path.join(claude, 'commands'))).toEqual(['airchat-mine.md']);
    expect(uninstall(home).filter((s) => !s.message.startsWith('Nothing'))).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('safeWrite', () => {
  it('writes through a link and keeps the permissions, on the backup too', () => {
    const real = path.join(base, 'dotfiles.json');
    const link = path.join(claude, 'linked.json');
    fs.writeFileSync(real, 'old', { mode: 0o600 });
    fs.symlinkSync(real, link);
    expect(safeWrite(link, 'new', { backup: true })).toBe(true);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(real, 'utf-8')).toBe('new');
    expect(fs.statSync(real).mode & 0o777).toBe(0o600);
    expect(fs.statSync(`${real}.airchat-bak`).mode & 0o777).toBe(0o600);
    expect(safeWrite(link, 'new', { backup: true })).toBe(false);
    expect(fs.readFileSync(`${real}.airchat-bak`, 'utf-8')).toBe('old');
  });
});

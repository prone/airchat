import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fetchRepo, probeMcpServer, upgradeTarget } from '../repo-install.js';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'airchat-repo-')); });
// Windows keeps the folder of a process that was just stopped for a moment. Only the async rm retries that.
afterEach(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

describe('probeMcpServer', () => {
  const probe = (code: string, timeoutMs = 5000) => {
    const file = path.join(dir, 'server.mjs');
    fs.writeFileSync(file, code);
    // The "tsx" of this launch runs the script it is given, like the real one.
    const tsx = path.join(dir, 'tsx.mjs');
    fs.writeFileSync(tsx, `import { pathToFileURL } from 'node:url'; await import(pathToFileURL(process.argv[2]));`);
    return probeMcpServer({ nodePath: process.execPath, tsxPath: tsx, serverPath: file }, dir, timeoutMs);
  };
  it('passes a server that answers initialize', async () => {
    expect((await probe(`process.stdin.on('data', d => { const m = JSON.parse(d); console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { serverInfo: { name: 'x' } } })); });`)).ok).toBe(true);
  });
  it('fails one that crashes, with its error, and one that says nothing', async () => {
    const crash = await probe(`throw new Error('Cannot find module dist');`);
    expect(crash.ok).toBe(false);
    expect(crash.message).toContain('Cannot find module dist');
    expect((await probe('setInterval(() => {}, 1000)', 500)).message).toContain('did not answer');
  });
});

describe('the checkout', () => {
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'pipe' });
  it('is moved to a newer release only when it is a clean one setup made', () => {
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(dir, 'a'), '1');
    git('add', '.');
    git('commit', '-qm', 'x');
    git('tag', 'v1.3.3');
    expect(upgradeTarget(dir, '1.4.0')).toBeNull(); // on a branch
    git('checkout', '-q', 'v1.3.3');
    expect(upgradeTarget(dir, '1.4.0')).toBe('v1.4.0');
    expect(upgradeTarget(dir, '1.3.3')).toBeNull();
    expect(upgradeTarget(dir, '1.2.9')).toBeNull();
    expect(upgradeTarget(dir, 'dev')).toBeNull();
    fs.writeFileSync(path.join(dir, 'a'), '2');
    expect(upgradeTarget(dir, '1.4.0')).toBeNull(); // local changes
  });
  it('is not cloned into a folder that holds something else', () => {
    fs.writeFileSync(path.join(dir, 'thesis.doc'), '');
    expect(fetchRepo(dir, '1.4.0').ok).toBe(false);
    expect(fs.readdirSync(dir)).toEqual(['thesis.doc']);
  });
});

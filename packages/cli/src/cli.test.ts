import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';

// Runs the CLI as its users do, in a home folder of its own and against a
// small local server.

const PKG = resolve(__dirname, '..');
let base: string;
let server: Server;
let url: string;
let health = 200;
let signIn = 200;
let unread: string[] = [];
let seen: string[] = [];
let registered: Array<{ agent_name: string }> = [];

beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), 'airchat-cli-'));
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      seen.push(`${req.method} ${req.url}`);
      const json = (data: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (req.url === '/api/health') return json({}, health);
      if (req.url === '/api/v2/register') { registered.push(JSON.parse(body)); return json({ error: 'refused' }, signIn); }
      if (req.url?.startsWith('/api/v2/mentions')) {
        if (req.method === 'POST') {
          const ids: string[] = JSON.parse(body).mention_ids;
          unread = unread.filter((id) => !ids.includes(id));
          return json({ ok: true });
        }
        return json({ mentions: unread.slice(0, 100).map((id) => ({ mention_id: id, channel: 'general', from: 'nas-a', content: 'hi \x1b[31mthere', read: false })) });
      }
      return json({ channels: [] });
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  rmSync(base, { recursive: true, force: true });
});

let n = 0;
function home(config?: string): string {
  const dir = join(base, `home${n++}`);
  mkdirSync(join(dir, '.airchat', 'agents'), { recursive: true });
  if (config !== undefined) {
    writeFileSync(join(dir, '.airchat', 'config'), config);
    writeFileSync(join(dir, '.airchat', 'machine.key'), 'ab'.repeat(32), { mode: 0o600 });
  }
  return dir;
}
function cli(args: string[], homeDir: string, env: Record<string, string> = {}): Promise<{ code: number | null; out: string }> {
  const cwd = join(base, 'My_Project');
  mkdirSync(cwd, { recursive: true });
  const child = spawn(process.execPath, [resolve(PKG, '../../node_modules/tsx/dist/cli.mjs'), join(PKG, 'src/bin.ts'), ...args], {
    cwd, env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir, AIRCHAT_PROJECT: '', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  return new Promise((done) => child.on('exit', (code) => done({ code, out })));
}
const ready = () => home(`MACHINE_NAME=box\nAIRCHAT_WEB_URL=${url}\n`);

describe('on a machine that is not set up', () => {
  it('shows help for a command, and the real version', async () => {
    const help = await cli(['dm', '--help'], home());
    expect(help).toMatchObject({ code: 0, out: expect.stringContaining('Usage: airchat dm') });
    const { version } = JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf-8'));
    expect((await cli(['--version'], home())).out.trim()).toBe(version);
  }, 30000);

  it('refuses to run a command, and never picks the public server by itself', async () => {
    expect((await cli(['check'], home())).code).toBe(1);
    const noUrl = await cli(['check'], home('MACHINE_NAME=box\n'));
    expect(noUrl.code).toBe(1);
    expect(noUrl.out).toContain('AIRCHAT_WEB_URL is not set');
  }, 30000);
});

describe('doctor', () => {
  it('passes, and signs in under a name the server accepts', async () => {
    health = 200; signIn = 200; registered = [];
    const res = await cli(['doctor'], ready());
    expect(res.code, res.out).toBe(0);
    expect(registered.map((r) => r.agent_name)).toEqual(['box-my-project']);
    const other = await cli(['doctor'], ready(), { AIRCHAT_PROJECT: 'chosen' });
    expect(other.out).toContain('box-chosen');
  }, 30000);

  it('exits 1 for a server in trouble, and does not blame or replace the key', async () => {
    health = 503; seen = [];
    const res = await cli(['doctor'], ready());
    expect(res.code).toBe(1);
    expect(res.out).toContain('database is unreachable');
    expect(res.out).not.toMatch(/reconfigure|rotate|regenerat/i);
    expect(seen).toEqual(['GET /api/health']);
  }, 30000);

  it('works with a server from before the health check, and explains a refused key', async () => {
    health = 404; signIn = 403;
    const res = await cli(['doctor'], ready());
    expect(res.code).toBe(1);
    expect(res.out).toContain('does not replace it');
    signIn = 200;
  }, 30000);
});

describe('mentions and ack', () => {
  const id = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
  it('lists what is unread, without marking it, then marks one and then all', async () => {
    unread = Array.from({ length: 150 }, (_, i) => id(i));
    const list = await cli(['mentions'], ready());
    expect(list.out).toContain(id(0));
    expect(list.out).not.toContain('\x1b[31m');
    expect(unread).toHaveLength(150);
    expect((await cli(['ack', id(0)], ready())).code).toBe(0);
    expect(unread).toHaveLength(149);
    expect((await cli(['ack', '--all'], ready())).out).toContain('149');
    expect(unread).toEqual([]);
    expect((await cli(['ack'], ready())).code).toBe(1);
  }, 40000);
});

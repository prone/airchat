import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { finishRotation, loadOrCreateKey, manualRegisterCommand, prepareRotation, registerInDatabase, registerThroughServer, verifySignIn } from '../machine-key.js';

let home: string;
let server: Server;
let url: string;
let status = 200;
let location = '';
let seen: Array<{ path: string; body: any }>;
beforeEach(async () => {
  home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'airchat-key-')), '.airchat');
  seen = []; status = 200; location = '';
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      seen.push({ path: req.url!, body: body ? JSON.parse(body) : null });
      res.writeHead(status, { 'content-type': 'application/json', ...(location ? { location } : {}) });
      res.end('{"channels":[],"error":"x"}');
    });
  });
  await new Promise<void>((d) => server.listen(0, '127.0.0.1', d));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((d) => server.close(d));
  fs.rmSync(path.dirname(home), { recursive: true, force: true });
});
const read = (name: string) => fs.readFileSync(path.join(home, name), 'utf-8').trim();

describe('the machine key', () => {
  it('is made once, private, and kept by every later run', () => {
    const first = loadOrCreateKey(home);
    expect(first.created).toBe(true);
    if (process.platform !== 'win32') expect(fs.statSync(path.join(home, 'machine.key')).mode & 0o777).toBe(0o600);
    fs.rmSync(path.join(home, 'machine.pub'));
    const again = loadOrCreateKey(home);
    expect(again).toEqual({ pair: first.pair, created: false });
    expect(read('machine.pub')).toBe(first.pair.publicKey);
  });

  it('that cannot be read is an error, not a reason to make a new one', () => {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'machine.key'), '-----BEGIN PRIVATE KEY-----');
    expect(() => loadOrCreateKey(home)).toThrow(/left as it is/);
    expect(read('machine.key')).toContain('BEGIN');
  });

  it('is not replaced before the server accepted the new one, and a retry uses the same new one', () => {
    const { pair: old } = loadOrCreateKey(home);
    const next = prepareRotation(home);
    expect(read('machine.key')).toBe(old.privateKey);
    expect(prepareRotation(home)).toEqual(next);

    const agents = path.join(home, 'agents');
    fs.mkdirSync(agents);
    fs.writeFileSync(path.join(home, 'config'), `AIRCHAT_WEB_URL=${url}\n`);
    fs.writeFileSync(path.join(agents, 'box-a.key'), 'ab'.repeat(32));
    fs.writeFileSync(path.join(agents, 'box-b.key'), 'ab'.repeat(32));
    fs.writeFileSync(path.join(agents, 'box-b.server'), 'http://another:1');
    finishRotation(home, next, url);
    expect(read('machine.key')).toBe(next.privateKey);
    expect(read('machine.key.bak')).toBe(old.privateKey);
    expect(fs.existsSync(path.join(home, 'machine.key.new'))).toBe(false);
    // This server's agent keys are gone; another server's stay.
    expect(fs.existsSync(path.join(agents, 'box-a.key'))).toBe(false);
    expect(fs.existsSync(path.join(agents, 'box-b.key'))).toBe(true);
  });
});

describe('registering through the server', () => {
  const register = () => registerThroughServer({ webUrl: url, machineName: 'box', publicKey: 'cd'.repeat(32), adminSecret: 's3cret' });

  it('succeeds only when the server says so', async () => {
    expect((await register()).ok).toBe(true);
    for (const code of [400, 403, 429, 500, 501, 503]) {
      status = code;
      const res = await register();
      expect(res.ok, String(code)).toBe(false);
      expect(res.fix?.length).toBeGreaterThan(0);
      expect(JSON.stringify(res)).not.toContain('s3cret');
    }
    status = 501;
    expect((await register()).fix!.join()).toContain('ADMIN_REGISTRATION_SECRET');
  });

  it('does not hand the secret to wherever a redirect points, or call an unreachable server a success', async () => {
    status = 307; location = `${url}/elsewhere`;
    expect((await register()).ok).toBe(false);
    expect(seen.map((s) => s.path)).toEqual(['/api/v2/admin/register-machine']);
    expect((await registerThroughServer({ webUrl: 'http://127.0.0.1:1', machineName: 'b', publicKey: 'x', adminSecret: 'y' })).ok).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('prints a command that really does it', async () => {
    const { spawn } = await import('node:child_process');
    const child = spawn('/bin/sh', ['-c', manualRegisterCommand(url, 'box', 'cd'.repeat(32))], { env: { ...process.env, ADMIN_REGISTRATION_SECRET: 'a%s$x' }, stdio: 'ignore' });
    expect(await new Promise((d) => child.on('exit', d))).toBe(0);
    expect(seen[0].body).toEqual({ machine_name: 'box', public_key: 'cd'.repeat(32), admin_secret: 'a%s$x' });
  });
});

describe('verifySignIn', () => {
  it('asks the server even when an agent key is stored, and explains a refusal', async () => {
    const { pair } = loadOrCreateKey(home);
    fs.mkdirSync(path.join(home, 'agents'));
    fs.writeFileSync(path.join(home, 'agents', 'box-airchat.key'), 'ab'.repeat(32));
    const verify = () => verifySignIn({ airchatHome: home, webUrl: url, machineName: 'box', agentName: 'box-airchat', pair });
    expect((await verify()).ok).toBe(true);
    expect(seen[0].path).toBe('/api/v2/register');
    const key = read('agents/box-airchat.key');
    status = 503;
    expect((await verify()).ok).toBe(false);
    expect(read('agents/box-airchat.key')).toBe(key);
    status = 403;
    const refused = await verify();
    expect(refused.ok).toBe(false);
    expect(refused.fix!.join()).toContain('/api/v2/admin/register-machine');
  });
});

describe('registering in the database', () => {
  /** As much of supabase-js as registerInDatabase uses. */
  function db(row: { id: string; public_key: string } | null) {
    const writes: Array<[string, any]> = [];
    const client: any = { from: (table: string) => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: row, error: null }) }) }),
      upsert: (v: any) => { writes.push([table, v]); return { select: () => ({ single: async () => ({ data: { id: 'm1' }, error: null }) }) }; },
      update: (v: any) => { writes.push([table, v]); return { eq: async () => ({ error: null }) }; },
    }) };
    return { client, writes };
  }
  it('refuses to take over a name another key holds', async () => {
    const { client, writes } = db({ id: 'm1', public_key: 'other' });
    const res = await registerInDatabase(client, { machineName: 'box', publicKey: 'mine', rotating: false });
    expect(res.ok).toBe(false);
    expect(writes).toEqual([]);
  });
  it('registers the same key again, and on rotation ends the agent keys issued under the old one', async () => {
    const same = db({ id: 'm1', public_key: 'mine' });
    expect((await registerInDatabase(same.client, { machineName: 'box', publicKey: 'mine', rotating: false })).ok).toBe(true);
    expect(same.writes.map(([t]) => t)).toEqual(['machine_keys']);
    const rotated = db({ id: 'm1', public_key: 'old' });
    await registerInDatabase(rotated.client, { machineName: 'box', publicKey: 'new', rotating: true });
    expect(rotated.writes[1]).toEqual(['agents', { derived_key_hash: null }]);
  });
});

describe('the command line', () => {
  const run = (...args: string[]) => {
    try {
      const out = execFileSync(process.execPath, [path.resolve(__dirname, '../../../../node_modules/tsx/dist/cli.mjs'), path.resolve(__dirname, '../index.ts'), ...args], {
        env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, 'c') }, stdio: 'pipe', encoding: 'utf-8',
      });
      return { code: 0, out };
    } catch (e: any) {
      return { code: e.status as number, out: `${e.stdout}${e.stderr}` };
    }
  };
  it('never starts setup for help, a version or a mistyped command', () => {
    for (const args of [['--help'], ['-h'], ['help'], ['setup', '--help'], ['uninstall', '--help']]) {
      const { code, out } = run(...args);
      expect(code, args.join(' ')).toBe(0);
      expect(out).toContain('airchat uninstall');
      expect(out).not.toContain('What are you setting up');
    }
    for (const args of [['--version'], ['-v'], ['version']]) expect(run(...args)).toEqual({ code: 0, out: 'dev\n' });
    const typo = run('mentoins');
    expect(typo.code).toBe(1);
    expect(typo.out).toContain('Did you mean "mentions"?');
    expect(run('--reconfigur').code).toBe(1);
  }, 60000);
  it('setup without a terminal changes nothing and fails', () => {
    expect(run().code).toBe(1);
    expect(fs.existsSync(home)).toBe(false);
  }, 20000);
});

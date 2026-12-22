import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { AirChatRestClient } from '../rest-client.js';
import { AgentKeyStore } from '../agent-key-store.js';
import { derivePublicKey, hashKey, verifyRegistration, verifyRegistrationForServer } from '../crypto.js';
// @ts-expect-error plain .mjs, no types
import { keyStore } from '../../../../scripts/key-store.mjs';

/**
 * One key per server, one registration at a time, and existing installs keep
 * the key they have.
 */

const OLD = 'cd'.repeat(32);
const PRIVATE = 'ab'.repeat(32);
interface Fake { status?: number; bodies: any[]; server: Server; url: string; keys: string[]; registered: Array<Record<string, string>>; valid: string | null }

let dir: string;
let agents: string;
let fakes: Fake[];

async function fake(): Promise<Fake> {
  const f: Fake = { server: null as never, url: '', bodies: [], keys: [], registered: [], valid: null };
  f.server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/v2/register') {
        const parsed = JSON.parse(body);
        f.registered.push(parsed);
        // Slow enough that a second process would overlap.
        setTimeout(() => { f.valid = parsed.derived_key_hash; res.end('{"agent_id":"a"}'); }, 30);
        return;
      }
      const key = String(req.headers['x-agent-api-key']);
      f.keys.push(key);
      if (body) f.bodies.push(JSON.parse(body));
      if (f.status) res.statusCode = f.status;
      else if (hashKey(key) !== f.valid) res.statusCode = 401;
      res.end('{"mentions":[]}');
    });
  });
  await new Promise<void>((done) => f.server.listen(0, '127.0.0.1', done));
  f.url = `http://127.0.0.1:${(f.server.address() as AddressInfo).port}`;
  fakes.push(f);
  return f;
}
const client = (url: string) =>
  new AirChatRestClient({ webUrl: url, machineName: 'box', agentName: 'box-x', privateKeyHex: PRIVATE, cacheDir: agents });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'airchat-keys-'));
  agents = join(dir, 'agents');
  mkdirSync(agents);
  fakes = [];
});
afterEach(async () => {
  await Promise.all(fakes.map((f) => new Promise((done) => { f.server.closeAllConnections(); f.server.close(done); })));
  rmSync(dir, { recursive: true, force: true });
});

describe('an install from before keys were kept per server', () => {
  it('goes on using its key, in the same file, without registering', async () => {
    const a = await fake();
    a.valid = hashKey(OLD);
    writeFileSync(join(dir, 'config'), `MACHINE_NAME=box\nAIRCHAT_WEB_URL=${a.url}/\n`);
    writeFileSync(join(agents, 'box-x.key'), OLD);
    await client(a.url).checkWork();
    expect(a.keys).toEqual([OLD]);
    expect(a.registered).toEqual([]);
    expect(readFileSync(join(agents, 'box-x.key'), 'utf-8')).toBe(OLD);
  });

  it('does not show that key to another server, and still has it afterwards', async () => {
    const [a, b] = [await fake(), await fake()];
    a.valid = hashKey(OLD);
    writeFileSync(join(dir, 'config'), `AIRCHAT_WEB_URL=${a.url}\n`);
    writeFileSync(join(agents, 'box-x.key'), OLD);
    await client(b.url).checkWork();
    expect(b.keys).not.toContain(OLD);
    await client(a.url).checkWork();
    expect(a.keys).toEqual([OLD]);
  });

  it('changing the configured server later does not send it the old key', async () => {
    const [a, b] = [await fake(), await fake()];
    writeFileSync(join(dir, 'config'), `AIRCHAT_WEB_URL=${a.url}\n`);
    await client(a.url).checkWork();
    writeFileSync(join(dir, 'config'), `AIRCHAT_WEB_URL=${b.url}\n`);
    await client(b.url).checkWork();
    expect(b.keys).not.toContain(a.keys[0]);
  });
});

describe.each([
  ['clients', (url: string) => new AgentKeyStore(agents, 'box-x', url, 'https://d')],
  ['hooks', (url: string) => keyStore(agents, 'box-x', url)],
])('keys of agents that have not run since the upgrade (%s)', (_who, open) => {
  it('are not taken for another server\'s when the setting changes', () => {
    writeFileSync(join(dir, 'config'), 'AIRCHAT_WEB_URL=http://a:1\n');
    writeFileSync(join(agents, 'box-other.key'), OLD);
    open('http://a:1').load();
    writeFileSync(join(dir, 'config'), 'AIRCHAT_WEB_URL=http://b:1\n');
    expect(new AgentKeyStore(agents, 'box-other', 'http://b:1', 'https://d').load()).toBeNull();
    expect(new AgentKeyStore(agents, 'box-other', 'http://a:1', 'https://d').load()).toBe(OLD);
  });
});

describe('a 401', () => {
  it('takes the key another process stored instead of registering over it', async () => {
    const a = await fake();
    a.valid = hashKey(OLD);
    const store = new AgentKeyStore(agents, 'box-x', a.url, a.url);
    store.save(OLD);
    const c = client(a.url);
    await c.checkWork();
    const other = 'ef'.repeat(32);
    a.valid = hashKey(other);
    store.save(other);
    await c.checkWork();
    expect(a.registered).toEqual([]);
    expect(a.keys.at(-1)).toBe(other);
  });

  it('registers once when the key on disk is dead too, for all requests in flight', async () => {
    const a = await fake();
    const store = new AgentKeyStore(agents, 'box-x', a.url, a.url);
    store.save(OLD);
    const c = client(a.url);
    await Promise.all([c.checkWork(), c.checkWork(), c.checkWork()]);
    expect(a.registered).toHaveLength(1);
    expect(store.load()).not.toBe(OLD);
  });
});

describe('a server whose database is down (503)', () => {
  it('does not cost the agent its key', async () => {
    const a = await fake();
    a.status = 503;
    const store = new AgentKeyStore(agents, 'box-x', a.url, a.url);
    store.save(OLD);
    await expect(client(a.url).checkWork()).rejects.toMatchObject({ status: 503 });
    expect(a.registered).toEqual([]);
    expect(store.load()).toBe(OLD);
  });
});

describe('uploadFile', () => {
  it('sends the agent a direct-messages file is for, and nothing when there is none', async () => {
    const a = await fake();
    const c = client(a.url);
    await c.uploadFile('f', 'x', 'direct-messages', undefined, undefined, undefined, 'nas-a');
    await c.uploadFile('f', 'x', 'general');
    expect(a.bodies[0].target_agent).toBe('nas-a');
    expect(a.bodies[1]).not.toHaveProperty('target_agent');
  });
});

describe('several clients of one agent starting together', () => {
  it('register once between them and leave no lock', async () => {
    const a = await fake();
    await Promise.all(Array.from({ length: 6 }, () => client(a.url).checkWork()));
    expect(a.registered).toHaveLength(1);
    expect(readdirSync(agents).sort()).toEqual(['box-x.key', 'box-x.server']);
    if (process.platform !== 'win32') expect(statSync(join(agents, 'box-x.key')).mode & 0o077).toBe(0);
  });

  it('are not held up for ever by the lock of a process that died', async () => {
    const a = await fake();
    writeFileSync(join(agents, 'box-x.key.lock'), 'gone');
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(agents, 'box-x.key.lock'), old, old);
    await client(a.url).checkWork();
    expect(a.registered).toHaveLength(1);
    expect(existsSync(join(agents, 'box-x.key.lock'))).toBe(false);
  });
});

describe('the registration request', () => {
  it('keeps the signature every server checks and adds one that names the server', async () => {
    const a = await fake();
    await client(a.url).checkWork();
    const r = a.registered[0] as any;
    const pub = derivePublicKey(PRIVATE);
    expect(verifyRegistration(pub, r, r.signature)).toBe(true);
    expect(r.server).toBe(a.url);
    expect(verifyRegistrationForServer(pub, r, a.url, r.server_signature)).toBe(true);
    expect(verifyRegistrationForServer(pub, r, 'http://other', r.server_signature)).toBe(false);
  });
});

describe('the hooks\' copy of the rules', () => {
  it('picks the same file as the clients, for the labelled server and any other', () => {
    const urls = ['http://a:1', 'http://nas:3003', 'HTTPS://X.example:443/'];
    for (const url of urls) {
      expect(keyStore(agents, 'box-x', url).filePath(), url).toBe(new AgentKeyStore(agents, 'box-x', url, 'https://d').filePath());
    }
    // The same value is asserted in packages/python-sdk/tests/test_keystore.py.
    expect(keyStore(agents, 'box-x', 'http://nas:3003').filePath()).toBe(join(agents, 'box-x@1adec03ff21b.key'));
  });
});

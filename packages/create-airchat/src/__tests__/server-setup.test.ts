import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createFirstAdmin, envFiles, runMigrations, writeServerEnv } from '../server-setup.js';
import { closestCommand, isServiceRoleKey, normalizeServerUrl, parseEnv, splitPostgresPassword } from '../setup-helpers.js';

let repo: string;
beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'airchat-server-'));
  fs.mkdirSync(path.join(repo, 'apps', 'web'), { recursive: true });
});
afterEach(() => { fs.rmSync(repo, { recursive: true, force: true }); });

describe('writeServerEnv', () => {
  const write = () => writeServerEnv({ repo, supabaseUrl: 'https://x.supabase.co', serviceRoleKey: 'svc', anonKey: 'anon', port: 4000 });
  const env = (i: number) => parseEnv(fs.readFileSync(envFiles(repo)[i], 'utf-8'));
  it('makes an admin secret once, the same in both files, and never shows it', () => {
    const step = write();
    const secret = env(0).ADMIN_REGISTRATION_SECRET;
    expect(secret.length).toBeGreaterThanOrEqual(43);
    expect(env(1).ADMIN_REGISTRATION_SECRET).toBe(secret);
    expect(step.message).not.toContain(secret);
    expect(env(0).AIRCHAT_PORT).toBe('4000');
    if (process.platform !== 'win32') expect(fs.statSync(envFiles(repo)[0]).mode & 0o777).toBe(0o600);
    write();
    expect(env(0).ADMIN_REGISTRATION_SECRET).toBe(secret);
  });
  it('keeps the secret of a server that has one, and other settings', () => {
    fs.writeFileSync(envFiles(repo)[0], 'ADMIN_REGISTRATION_SECRET=theirs\nOTHER=1\n');
    write();
    expect(env(0)).toMatchObject({ ADMIN_REGISTRATION_SECRET: 'theirs', OTHER: '1' });
    expect(env(1).ADMIN_REGISTRATION_SECRET).toBe('theirs');
  });
});

describe.skipIf(process.platform === 'win32')('runMigrations', () => {
  it('keeps the database password out of the process arguments and the messages', async () => {
    const bin = path.join(repo, 'bin');
    fs.mkdirSync(bin);
    fs.mkdirSync(path.join(repo, 'supabase', 'migrations'), { recursive: true });
    fs.writeFileSync(path.join(bin, 'supabase'), `#!/bin/sh\necho "$@ | $PGPASSWORD" > "${repo}/log"\necho "failed for hunter2" >&2\nexit 1\n`, { mode: 0o755 });
    const PATH = process.env.PATH;
    process.env.PATH = `${bin}:${PATH}`;
    try {
      const missing: any = { from: () => ({ select: () => ({ limit: async () => ({ error: { code: 'PGRST205', message: 'x' } }) }) }) };
      const step = await runMigrations(missing, { repo, supabaseUrl: 'https://x.supabase.co', databaseUrl: 'postgresql://u:hunter2@db:5432/postgres' });
      expect(fs.readFileSync(path.join(repo, 'log'), 'utf-8')).toBe('db push --yes --db-url postgresql://u@db:5432/postgres | hunter2\n');
      expect(step.ok).toBe(false);
      expect(step.message).not.toContain('hunter2');
    } finally { process.env.PATH = PATH; }
  });
  it('a wrong key is not taken for an empty database', async () => {
    const refused: any = { from: () => ({ select: () => ({ limit: async () => ({ error: { code: '', message: 'Invalid API key' } }) }) }) };
    expect((await runMigrations(refused, { repo, supabaseUrl: 'https://x.supabase.co' })).message).toContain('Invalid API key');
  });
});

describe('createFirstAdmin', () => {
  const prompts = (answers: string[]): any => {
    const next = async () => answers.shift()!;
    return { askYesNo: async () => true, askValid: next, askSecret: next };
  };
  function db(opts: { admins?: number; createError?: any }) {
    const granted: string[] = [];
    const users: any[] = [];
    const client: any = {
      from: () => ({
        select: () => ({ limit: async () => ({ data: Array(opts.admins ?? 0).fill({}), error: null }) }),
        insert: async (r: any) => { granted.push(r.user_id); return { error: null }; },
      }),
      auth: { admin: { createUser: async (u: any) => { users.push(u); return opts.createError ? { data: null, error: opts.createError } : { data: { user: { id: 'u1' } }, error: null }; } } },
    };
    return { client, granted, users };
  }
  it('creates the account and makes it an admin, after a password typed twice', async () => {
    const { client, granted, users } = db({});
    const step = await createFirstAdmin(client, prompts(['me@example.com', 'short', 'long-enough-1', 'different-one', 'long-enough-1', 'long-enough-1']));
    expect(step?.ok).toBe(true);
    expect(granted).toEqual(['u1']);
    expect(users).toEqual([{ email: 'me@example.com', password: 'long-enough-1', email_confirm: true }]);
    expect(step?.message).not.toContain('long-enough');
  });
  it('does nothing when there is an admin, and does not promote an account that exists', async () => {
    const has = db({ admins: 1 });
    expect((await createFirstAdmin(has.client, prompts([])))?.ok).toBe(true);
    expect(has.users).toEqual([]);
    const taken = db({ createError: { code: 'email_exists', message: 'x' } });
    const step = await createFirstAdmin(taken.client, prompts(["o'x@example.com", 'long-enough-1', 'long-enough-1']));
    expect(step?.ok).toBe(false);
    expect(taken.granted).toEqual([]);
    expect(step?.message).toContain("o''x@example.com");
  });
});

describe('helpers', () => {
  it('normalizeServerUrl', () => {
    expect(normalizeServerUrl(' http://NAS:3003/ ')).toBe('http://nas:3003');
    expect(normalizeServerUrl('https://a.example/airchat/')).toBe('https://a.example/airchat');
    for (const bad of ['', 'nas:3003', 'ftp://x', 'https://u:p@x', 'https://x?a=1']) expect(normalizeServerUrl(bad), bad).toBeNull();
  });
  it('isServiceRoleKey', () => {
    const jwt = (role: string) => `h.${Buffer.from(JSON.stringify({ role })).toString('base64url')}.s`;
    expect(isServiceRoleKey(jwt('service_role'))).toBe(true);
    expect(isServiceRoleKey(['sb', 'secret', 'abc'].join('_'))).toBe(true);
    expect(isServiceRoleKey(jwt('anon'))).toBe(false);
    expect(isServiceRoleKey('')).toBe(false);
  });
  it('splitPostgresPassword decodes the password', () => {
    expect(splitPostgresPassword('postgresql://u:p%40ss@h:5432/db')).toEqual({ url: 'postgresql://u@h:5432/db', password: 'p@ss' });
  });
  it('closestCommand suggests only what is close', () => {
    expect(closestCommand('chekc', ['check', 'post'])).toBe('check');
    expect(closestCommand('frobnicate', ['check', 'post'])).toBeNull();
  });
});

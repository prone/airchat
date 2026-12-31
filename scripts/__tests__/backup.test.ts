import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
// @ts-expect-error plain JavaScript: it runs in a container without a build
import { backUp, due, folderSize, keep, localDay, localPath, prune, readBackup, readTables, restoreSql, settings } from '../../deploy/backup/backup.mjs';

const pk = { format: 'uuid', description: 'Note:\nThis is a Primary Key.<pk/>' };
const openapi = {
  definitions: {
    messages: { properties: { id: pk, body: { format: 'text' }, channel_id: { format: 'uuid', description: "<fk table='channels' column='id'/>" }, content_tsv: { format: 'tsvector' } } },
    channels: { properties: { id: pk, name: { format: 'text' } } },
    members: { properties: { a: pk, b: pk } },
    some_view: { properties: { x: { format: 'text' } } },
  },
};

let dir: string;
let server: http.Server;
let cfg: any;
let rows: Record<string, any[]>;
let files: Record<string, string>;
let requests: string[];

const id = (n: number) => String(n).padStart(6, '0');

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'airchat-backup-'));
  requests = [];
  rows = {
    channels: [{ id: 'c1', name: 'general' }],
    messages: Array.from({ length: 2345 }, (_, i) => ({ id: id(i), body: `line one\nline "two" $$ ${i}`, channel_id: 'c1' })),
    members: Array.from({ length: 1500 }, (_, i) => ({ a: id(i), b: 'x' })),
  };
  files = { 'general/one.txt': 'first', 'general/sub/two.txt': 'second' };
  server = http.createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    requests.push(`${req.method} ${url.pathname}`);
    if (req.headers.apikey !== 'service') { res.writeHead(401).end('no'); return; }
    const json = (body: unknown) => res.end(JSON.stringify(body).replace(/\},\{/g, '},\n{'));
    if (url.pathname === '/rest/v1/') return void json(openapi);
    if (url.pathname.startsWith('/rest/v1/')) {
      const table = url.pathname.slice('/rest/v1/'.length);
      const after = url.searchParams.get('id')?.replace(/^gt\./, '');
      const from = Number(url.searchParams.get('offset') ?? 0);
      return void json(rows[table].filter((r) => !after || r.id > after).slice(from, from + 1000));
    }
    if (url.pathname.startsWith('/storage/v1/object/list/')) {
      let body = '';
      req.on('data', (d) => { body += d; }).on('end', () => {
        const { prefix } = JSON.parse(body);
        const start = prefix ? `${prefix}/` : '';
        const seen = new Map<string, any>();
        for (const [name, text] of Object.entries(files)) {
          if (!name.startsWith(start)) continue;
          const [first, ...rest] = name.slice(start.length).split('/');
          seen.set(first, rest.length ? { name: first, id: null } : { name: first, id: 'f', updated_at: '2026-01-01T00:00:00Z', metadata: { size: text.length } });
        }
        json([...seen.values()]);
      });
      return;
    }
    const name = decodeURIComponent(url.pathname.slice('/storage/v1/object/bucket/'.length));
    if (files[name] === undefined) res.writeHead(404).end('missing');
    else res.end(files[name]);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cfg = { url: `http://127.0.0.1:${(server.address() as any).port}`, key: 'service', dir, bucket: 'bucket', hour: 3, maxBytes: 10 * 1024 * 1024 };
});

afterEach(() => {
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const now = new Date(2026, 11, 23, 3, 5);
const file = () => path.join(dir, 'db', 'airchat-2026-12-23.ndjson.gz');

describe('a backup', () => {
  it('holds every row past the page size, and every file', async () => {
    const status = await backUp(cfg, now);
    expect(status).toMatchObject({ ok: true, day: '2026-12-23', files: { total: 2, copied: 2 }, backups: 1 });
    expect(await readBackup(file())).toEqual({ messages: 2345, members: 1500, channels: 1 });
    const ids = new Set<string>();
    await readBackup(file(), async (table: string, r: any[]) => { if (table === 'messages') for (const m of r) ids.add(m.id); });
    expect(ids.size).toBe(2345);
    expect(fs.readFileSync(path.join(dir, 'files/general/sub/two.txt'), 'utf-8')).toBe('second');
  });

  // Windows has no owner, group and other modes; the backup runs in a Linux container.
  it.skipIf(process.platform === 'win32')('can be read by its owner only', async () => {
    await backUp(cfg, now);
    for (const f of [file(), path.join(dir, 'status.json'), path.join(dir, 'files/general/one.txt')]) expect(fs.statSync(f).mode & 0o077).toBe(0);
    for (const d of ['db', 'files', 'files/general']) expect(fs.statSync(path.join(dir, d)).mode & 0o077).toBe(0);
  });

  it('copies a file once, and keeps one that was deleted on the server', async () => {
    await backUp(cfg, now);
    delete files['general/one.txt'];
    requests = [];
    const status = await backUp(cfg, now);
    expect(status.files).toEqual({ total: 1, copied: 0 });
    expect(requests.some((r) => r.startsWith('GET /storage'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'files/general/one.txt'))).toBe(true);
  });

  it('leaves the previous backup alone when the server fails', async () => {
    await backUp(cfg, now);
    const before = fs.readFileSync(file());
    await expect(backUp({ ...cfg, key: 'wrong' }, now)).rejects.toThrow('HTTP 401');
    expect(fs.readFileSync(file()).equals(before)).toBe(true);
    expect(fs.readdirSync(path.join(dir, 'db'))).toHaveLength(1);
  });

  it('is not called good when files are over the limit, and says which', async () => {
    const good = await backUp(cfg, now);
    files['general/big.bin'] = 'x'.repeat(50_000);
    const status = await backUp({ ...cfg, maxBytes: folderSize(dir) + 1000 }, now);
    expect(status.ok).toBe(false);
    expect(status.problems[0]).toContain('general/big.bin');
    expect(status.last_good_at).toBe(good.last_good_at);
  });
});

describe('reading a backup', () => {
  it('refuses one that is cut short or has rows missing', async () => {
    await backUp(cfg, now);
    const lines = gunzipSync(fs.readFileSync(file())).toString().trimEnd().split('\n');
    const bad = path.join(dir, 'bad.gz');
    fs.writeFileSync(bad, gzipSync(lines.slice(0, -1).join('\n')));
    await expect(readBackup(bad)).rejects.toThrow('cut short');
    fs.writeFileSync(bad, gzipSync([...lines.slice(0, 1), ...lines.slice(2)].join('\n')));
    await expect(readBackup(bad)).rejects.toThrow('expected');
    fs.writeFileSync(bad, fs.readFileSync(file()).subarray(0, 2000));
    await expect(readBackup(bad)).rejects.toThrow();
  });
});

describe('restoring', () => {
  it('checks for messages first and never closes its own quoting', async () => {
    await backUp(cfg, now);
    let sql = '';
    for await (const part of restoreSql(file())) sql += part;
    expect(sql.indexOf('already has messages')).toBeLessThan(sql.indexOf('TRUNCATE'));
    const tags = [...sql.matchAll(/\(\$b[0-9a-f]{24}\$/g)].map((m) => m[0].slice(1));
    expect(tags.length).toBeGreaterThan(3);
    for (const tag of tags) expect(sql.split(tag)).toHaveLength(3);
  });
});

describe('tables', () => {
  it('skips views and search vectors, and puts referring tables first', () => {
    const tables = readTables(openapi);
    const names = tables.map((t: any) => t.name);
    expect(names).not.toContain('some_view');
    expect(names.indexOf('messages')).toBeLessThan(names.indexOf('channels'));
    expect(tables.find((t: any) => t.name === 'messages').columns).toEqual(['id', 'body', 'channel_id']);
  });
});

describe('space', () => {
  const days = Array.from({ length: 800 }, (_, i) => new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10));

  it('keeps two weeks daily, then weekly and monthly ones', () => {
    // Thinned every night, as it really runs.
    let have: string[] = [];
    for (const day of days) have = [...keep([...have, day])] as string[];
    have.sort();
    expect(have.slice(-14)).toEqual(days.slice(-14));
    expect(have.length).toBeLessThanOrEqual(14 + 8 + 12);
    expect(new Set(have.map((d) => d.slice(0, 7))).size).toBeGreaterThanOrEqual(12);
  });

  it('drops the oldest over the limit but never the newest three', () => {
    fs.mkdirSync(path.join(dir, 'db'));
    for (const day of days.slice(0, 10)) fs.writeFileSync(path.join(dir, 'db', `airchat-${day}.ndjson.gz`), 'x'.repeat(1000));
    fs.writeFileSync(path.join(dir, 'db', 'mine.txt'), 'kept');
    expect(prune({ dir, maxBytes: 6100 })).toBe(6);
    expect(prune({ dir, maxBytes: 10 })).toBe(3);
    expect(fs.readdirSync(path.join(dir, 'db')).sort()).toEqual([...days.slice(7, 10).map((d) => `airchat-${d}.ndjson.gz`), 'mine.txt']);
  });
});

describe('when and where', () => {
  it('runs at the first start, then once a night', () => {
    const good = { last_good_at: 'x', day: '2026-12-22' };
    expect(due({}, now, 3)).toBe(true);
    expect(due(good, new Date(2026, 11, 23, 2, 59), 3)).toBe(false);
    expect(due(good, now, 3)).toBe(true);
    expect(due({ ...good, day: localDay(now) }, now, 3)).toBe(false);
  });

  it('refuses file names that lead out of the folder', () => {
    expect(localPath('/b/files', 'general/a.txt')).toBe(path.resolve('/b/files/general/a.txt'));
    for (const name of ['../x', 'a/../../x', '/etc/passwd', 'a//b', 'a/./b', 'a\0b']) expect(localPath('/b/files', name)).toBeNull();
  });

  it('needs its settings', () => {
    expect(() => settings({})).toThrow('SUPABASE_URL');
    expect(() => settings({ SUPABASE_URL: 'u', SUPABASE_SERVICE_ROLE_KEY: 'k', BACKUP_DIR: 'd', BACKUP_MAX_MB: 'lots' })).toThrow('BACKUP_MAX_MB');
  });
});

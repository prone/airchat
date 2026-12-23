#!/usr/bin/env node
// Nightly backup of an AirChat server: every table, and the shared files.
//
//   node backup.mjs             back up every night (what the container runs)
//   node backup.mjs once        back up now
//   node backup.mjs check       exit 1 if the last good backup is too old
//   node backup.mjs sql <file>  print SQL that loads a backup into an empty
//                               database which has all the migrations
//
// It needs the server's Supabase URL and service-role key and nothing else: no
// database password and no packages. In BACKUP_DIR it keeps
//
//   db/airchat-2026-12-23.ndjson.gz   one file per night, thinned out over time
//   files/...                         the storage bucket, each file copied once
//   status.json                       when the last good backup was
//
// The files hold every message, direct ones included. Everything is written
// readable by its owner only.

import fs from 'node:fs';
import path from 'node:path';
import { createGzip, createGunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { Readable, pipeline as pipe } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';

const PAGE = 1000;
const NAME = /^airchat-(\d{4}-\d{2}-\d{2})\.ndjson\.gz$/;
/** Never deleted to save space, whatever the limit says. */
const ALWAYS_KEEP = 3;
/** One night missed is late. A little slack for a slow run. */
const STALE_MS = 30 * 60 * 60 * 1000;

export function settings(env = process.env) {
  const need = (name) => {
    if (!env[name]) throw new Error(`${name} is not set`);
    return env[name];
  };
  const number = (name, fallback) => {
    const n = env[name] ? Number(env[name]) : fallback;
    if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a whole number`);
    return n;
  };
  return {
    url: need('SUPABASE_URL').replace(/\/+$/, ''),
    key: need('SUPABASE_SERVICE_ROLE_KEY'),
    dir: need('BACKUP_DIR'),
    bucket: env.BACKUP_BUCKET || 'agentchat-files',
    hour: Math.min(number('BACKUP_HOUR', 3), 23),
    maxBytes: number('BACKUP_MAX_MB', 1024) * 1024 * 1024,
  };
}

async function request(cfg, route, init = {}) {
  const res = await fetch(cfg.url + route, {
    ...init,
    headers: { apikey: cfg.key, Authorization: `Bearer ${cfg.key}`, ...init.headers },
    redirect: 'error',
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    const reason = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`${init.method ?? 'GET'} ${route.split('?')[0]}: HTTP ${res.status} ${reason}`);
  }
  return res;
}

// ── Database ────────────────────────────────────────────────────────────────

/**
 * The tables, from the API's own description, so a new table is backed up
 * without a change here. Tables that refer to others come first: a row added
 * while the backup runs then never points at something the backup lacks.
 */
export function readTables(openapi) {
  const tables = new Map();
  for (const [name, def] of Object.entries(openapi.definitions ?? {})) {
    const columns = Object.entries(def.properties ?? {});
    const key = columns.filter(([, c]) => c.description?.includes('<pk/>')).map(([n]) => n);
    if (!key.length) continue; // a view
    tables.set(name, {
      name,
      key,
      // Search vectors are computed by the database.
      columns: columns.filter(([, c]) => c.format !== 'tsvector').map(([n]) => n),
      refs: columns.map(([, c]) => /<fk table='([^']+)'/.exec(c.description ?? '')?.[1]).filter(Boolean),
    });
  }
  const parentsFirst = [];
  const seen = new Set();
  const visit = (table) => {
    if (seen.has(table.name)) return;
    seen.add(table.name);
    for (const ref of table.refs) if (tables.has(ref)) visit(tables.get(ref));
    parentsFirst.push(table);
  };
  for (const table of tables.values()) visit(table);
  return parentsFirst.reverse();
}

/** Yield a table's pages as the API sent them, so no value is rounded on the way. */
async function* pages(cfg, table) {
  const base = `/rest/v1/${encodeURIComponent(table.name)}?select=${table.columns.map(encodeURIComponent).join(',')}`
    + `&order=${table.key.map((k) => `${encodeURIComponent(k)}.asc`).join(',')}&limit=${PAGE}`;
  let from = '';
  let count = 0;
  for (;;) {
    const text = await (await request(cfg, base + from)).text();
    const rows = JSON.parse(text);
    // An empty page ends it, not a short one: the server may allow fewer rows than asked for.
    if (!rows.length) return;
    count += rows.length;
    // A line break inside a JSON string is always escaped, so these are only layout.
    yield { text: text.replace(/[\r\n]+/g, ' ').trim(), count: rows.length };
    from = table.key.length === 1
      ? `&${encodeURIComponent(table.key[0])}=gt.${encodeURIComponent(String(rows.at(-1)[table.key[0]]))}`
      : `&offset=${count}`;
  }
}

async function* dump(cfg, tables, counts) {
  yield `${JSON.stringify({ airchat_backup: 1, created_at: new Date().toISOString() })}\n`;
  for (const table of tables) {
    counts[table.name] = 0;
    for await (const page of pages(cfg, table)) {
      counts[table.name] += page.count;
      yield `{"table":${JSON.stringify(table.name)},"rows":${page.text}}\n`;
    }
  }
  yield `${JSON.stringify({ end: true, counts })}\n`;
}

/** The lines of a compressed file. A damaged file throws where it is read. */
function linesOf(file) {
  const text = pipe(fs.createReadStream(file), createGunzip(), () => {});
  return (async function* () {
    let rest = '';
    const decoder = new TextDecoder();
    for await (const chunk of text) {
      const parts = (rest + decoder.decode(chunk, { stream: true })).split('\n');
      rest = parts.pop();
      yield* parts;
    }
    if (rest) yield rest;
  })();
}

/** Read a backup line by line. Throws unless it is complete and its row counts add up. */
export async function readBackup(file, onRows = async () => {}) {
  const counts = {};
  let end = null;
  for await (const line of linesOf(file)) {
    const record = JSON.parse(line);
    if (record.end) end = record.counts;
    if (!record.table) continue;
    counts[record.table] = (counts[record.table] ?? 0) + record.rows.length;
    await onRows(record.table, record.rows);
  }
  if (!end) throw new Error(`${path.basename(file)} is cut short`);
  for (const [table, n] of Object.entries(end)) {
    if ((counts[table] ?? 0) !== n) throw new Error(`${path.basename(file)}: ${table} has ${counts[table] ?? 0} rows, expected ${n}`);
  }
  return end;
}

async function backUpDatabase(cfg, day) {
  const tables = readTables(await (await request(cfg, '/rest/v1/', { headers: { Accept: 'application/openapi+json' } })).json());
  if (!tables.some((t) => t.name === 'messages')) throw new Error('the server did not list its tables');
  const file = path.join(cfg.dir, 'db', `airchat-${day}.ndjson.gz`);
  const tmp = `${file}.tmp`;
  const counts = {};
  try {
    await pipeline(Readable.from(dump(cfg, tables, counts)), createGzip({ level: 9 }), fs.createWriteStream(tmp, { mode: 0o600 }));
    await readBackup(tmp);
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return { counts, bytes: fs.statSync(file).size };
}

// ── Shared files ────────────────────────────────────────────────────────────

async function* listFiles(cfg, prefix = '') {
  for (let offset = 0; ; offset += PAGE) {
    const items = await (await request(cfg, `/storage/v1/object/list/${encodeURIComponent(cfg.bucket)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefix, limit: PAGE, offset, sortBy: { column: 'name', order: 'asc' } }),
    })).json();
    for (const item of items) {
      const name = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.id === null) yield* listFiles(cfg, name); // a folder
      else yield { name, size: Number(item.metadata?.size ?? 0), updated: Date.parse(item.updated_at) || 0 };
    }
    if (items.length < PAGE) return;
  }
}

/** Where a stored file goes on disk, or null if its name would lead outside the folder. */
export function localPath(root, name) {
  if (name.includes('\0') || name.split('/').some((part) => part === '' || part === '.' || part === '..')) return null;
  const target = path.resolve(root, name);
  return target.startsWith(path.resolve(root) + path.sep) ? target : null;
}

/** Copy files that are new or changed. One deleted on the server stays in the backup. */
async function backUpFiles(cfg, problems) {
  const root = path.join(cfg.dir, 'files');
  let room = cfg.maxBytes - folderSize(cfg.dir);
  let copied = 0;
  let total = 0;
  for await (const item of listFiles(cfg)) {
    total++;
    const target = localPath(root, item.name);
    if (!target) { problems.push(`not copied, unusable name: ${JSON.stringify(item.name)}`); continue; }
    const have = fs.statSync(target, { throwIfNoEntry: false });
    if (have?.size === item.size && have.mtimeMs >= item.updated - 1000) continue;
    if (item.size > room) { problems.push(`not copied, over the space limit: ${item.name}`); continue; }
    const tmp = `${target}.${process.pid}.tmp`;
    try {
      const res = await request(cfg, `/storage/v1/object/${encodeURIComponent(cfg.bucket)}/${item.name.split('/').map(encodeURIComponent).join('/')}`);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp, { mode: 0o600 }));
      fs.renameSync(tmp, target);
      room -= item.size;
      copied++;
    } catch (e) {
      problems.push(`not copied: ${item.name} (${e.message})`);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
  return { total, copied };
}

// ── Space ───────────────────────────────────────────────────────────────────

export function folderSize(dir) {
  let bytes = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) bytes += folderSize(full);
    else if (entry.isFile()) bytes += fs.statSync(full).size;
  }
  return bytes;
}

const weekOf = (day) => Math.floor((Date.parse(day) / 86_400_000 + 3) / 7); // weeks start on Monday

/** Which backups to keep: the newest 14, then one a week for 8 weeks and one a month for 12 months. */
export function keep(days) {
  const newest = [...days].sort().reverse();
  const kept = new Set(newest.slice(0, 14));
  const lastOf = (bucket, limit) => {
    const seen = new Set();
    for (const day of newest) {
      const b = bucket(day);
      if (seen.has(b)) continue;
      if (seen.size === limit) break;
      seen.add(b);
      kept.add(day);
    }
  };
  lastOf(weekOf, 8);
  lastOf((day) => day.slice(0, 7), 12);
  return kept;
}

/** Thin out old backups, then drop the oldest while the folder is over its limit. */
export function prune(cfg) {
  const dir = path.join(cfg.dir, 'db');
  const days = fs.readdirSync(dir).map((n) => NAME.exec(n)?.[1]).filter(Boolean).sort();
  const remove = (day) => fs.rmSync(path.join(dir, `airchat-${day}.ndjson.gz`));
  const kept = keep(days);
  const left = days.filter((day) => kept.has(day) || void remove(day));
  while (left.length > ALWAYS_KEEP && folderSize(cfg.dir) > cfg.maxBytes) remove(left.shift());
  return left.length;
}

// ── Running ─────────────────────────────────────────────────────────────────

const two = (n) => String(n).padStart(2, '0');
/** The date by the local clock (TZ). */
export const localDay = (now) => `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

function readStatus(cfg) {
  try { return JSON.parse(fs.readFileSync(path.join(cfg.dir, 'status.json'), 'utf-8')); } catch { return {}; }
}

export async function backUp(cfg, now = new Date()) {
  for (const sub of ['db', 'files']) fs.mkdirSync(path.join(cfg.dir, sub), { recursive: true, mode: 0o700 });
  const day = localDay(now);
  const db = await backUpDatabase(cfg, day);
  const problems = [];
  let files = { total: 0, copied: 0 };
  try {
    files = await backUpFiles(cfg, problems);
  } catch (e) {
    problems.push(`files: ${e.message}`);
  }
  const backups = prune(cfg);
  const used = folderSize(cfg.dir);
  if (used > cfg.maxBytes) problems.push(`the backups use ${mb(used)}, over the limit of ${mb(cfg.maxBytes)}`);
  const rows = Object.values(db.counts).reduce((a, b) => a + b, 0);
  const status = { day, ok: problems.length === 0, finished_at: new Date().toISOString(), rows, tables: db.counts, files, backups, used_bytes: used, problems };
  // The last fully good run is remembered through bad ones.
  status.last_good_at = status.ok ? status.finished_at : readStatus(cfg).last_good_at ?? null;
  fs.writeFileSync(path.join(cfg.dir, 'status.json'), `${JSON.stringify(status, null, 2)}\n`, { mode: 0o600 });
  console.log(`[backup] ${day}: ${rows} rows in ${Object.keys(db.counts).length} tables (${mb(db.bytes)}), ${files.copied} new of ${files.total} files, ${backups} backups kept, ${mb(used)} used`);
  for (const p of problems.slice(0, 20)) console.error(`[backup] ${p}`);
  return status;
}

/** Whether tonight's run is still to do. The first start does not wait for the night. */
export function due(status, now, hour) {
  if (!status.last_good_at) return true;
  return now.getHours() >= hour && status.day !== localDay(now);
}

async function everyNight(cfg) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0));
  console.log(`[backup] every night after ${two(cfg.hour)}:00, at most ${mb(cfg.maxBytes)}`);
  let retryAt = 0;
  for (;;) {
    if (Date.now() >= retryAt && (due(readStatus(cfg), new Date(), cfg.hour) || retryAt)) {
      let ok = false;
      try { ok = (await backUp(cfg)).ok; } catch (e) { console.error(`[backup] failed: ${e.message}`); }
      retryAt = ok ? 0 : Date.now() + 60 * 60 * 1000;
    }
    await sleep(5 * 60 * 1000);
  }
}

// ── Restoring ───────────────────────────────────────────────────────────────

const ident = (name) => `"${name.replace(/"/g, '""')}"`;

/**
 * SQL for psql. It refuses a database that already has messages. Dashboard
 * admins are left out: their accounts belong to Supabase and are created again
 * in the new project.
 */
export async function* restoreSql(file) {
  const counts = await readBackup(file);
  const tables = Object.keys(counts).filter((t) => t !== 'admin_users');
  yield '\\set ON_ERROR_STOP on\nBEGIN;\n';
  yield `DO $$ BEGIN IF EXISTS (SELECT 1 FROM public.messages) THEN RAISE EXCEPTION 'This database already has messages. Restore into an empty one.'; END IF; END $$;\n`;
  // Triggers and foreign keys are off while rows go in, for this transaction only.
  yield 'SET LOCAL session_replication_role = replica;\n';
  yield `TRUNCATE ${tables.map((t) => `public.${ident(t)}`).join(', ')};\n`;
  for await (const line of linesOf(file)) {
    const record = JSON.parse(line);
    if (!tables.includes(record.table)) continue;
    const columns = Object.keys(record.rows[0]).map(ident).join(', ');
    const table = `public.${ident(record.table)}`;
    const tag = `$b${randomBytes(12).toString('hex')}$`;
    yield `INSERT INTO ${table} (${columns}) SELECT ${columns} FROM json_populate_recordset(NULL::${table}, (${tag}${line}${tag}::json)->'rows');\n`;
  }
  yield 'COMMIT;\n';
}

async function main([command, file]) {
  if (command === 'sql') {
    if (!file) throw new Error('usage: backup.mjs sql <file>');
    await pipeline(Readable.from(restoreSql(file)), process.stdout);
    return;
  }
  const cfg = settings();
  if (command === 'check') {
    const last = Date.parse(readStatus(cfg).last_good_at ?? '') || 0;
    if (Date.now() - last > STALE_MS) throw new Error(last ? `the last good backup was ${new Date(last).toISOString()}` : 'no good backup yet');
  } else if (command === 'once') {
    if (!(await backUp(cfg)).ok) process.exitCode = 1;
  } else if (command === undefined) {
    await everyNight(cfg);
  } else {
    throw new Error(`unknown command: ${command}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`[backup] ${e.message}`);
    process.exit(1);
  });
}

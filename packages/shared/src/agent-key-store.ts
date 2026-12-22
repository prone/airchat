/**
 * The agent's key on disk: which file belongs to which server, how it is
 * written, and the lock that keeps two processes from registering at once.
 *
 * Several programs share one agent: the MCP server, the CLI, and a hook on
 * every prompt. scripts/key-store.mjs (hooks) and airchat/keystore.py (Python)
 * repeat these rules and must agree with them.
 *
 * Which file:
 *
 *   <agent>.key                  the key for the server named in
 *   <agent>.server               ... this file
 *   <agent>@<12 hex>.key         the key for any other server
 *
 * A key is a password for one server. When the file name did not say which
 * server, changing AIRCHAT_WEB_URL sent the old server's key to the new one.
 * Installs from before the .server file have only <agent>.key. The first use
 * with the server in ~/.airchat/config labels that file and goes on using it,
 * so nobody has to register again, and older clients still find it.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const KEY_RE = /^[0-9a-f]{64}$/;
/** A lock older than this was left by a process that died. Longer than a registration may take. */
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 20_000;

/** scheme://host[:port], the part of an address that says whose key it is. */
export function serverOrigin(webUrl: string): string {
  return new URL(webUrl).origin;
}

/** The server in the config file next to the agents folder. Null when there is no config file. */
function configuredOrigin(cacheDir: string, defaultUrl: string): string | null {
  let text: string;
  try {
    text = fs.readFileSync(path.join(path.dirname(cacheDir), 'config'), 'utf-8');
  } catch {
    return null;
  }
  let url = defaultUrl;
  for (const line of text.split('\n')) {
    const m = /^\s*AIRCHAT_WEB_URL\s*=(.*)$/.exec(line);
    if (m && m[1].trim()) url = m[1].trim();
  }
  try { return serverOrigin(url); } catch { return ''; }
}

function readText(file: string): string | null {
  try { return fs.readFileSync(file, 'utf-8').trim(); } catch { return null; }
}

/** Write through a temporary file, so a reader never sees half a key and the mode is right from the start. */
function writePrivate(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * Label every key that has no label yet as belonging to `webUrl`'s server.
 *
 * Unlabelled keys were made with the server that was configured at the time.
 * They are all labelled while that is still known: at the first use after an
 * upgrade, and by setup before it changes the server. Labelled one by one as
 * each agent next ran, those left over when the setting changed would have
 * been taken for the new server's and sent to it.
 */
export function labelKeyFiles(cacheDir: string, webUrl: string): void {
  let names: string[];
  try { names = fs.readdirSync(cacheDir); } catch { return; }
  const present = new Set(names);
  for (const name of names) {
    const agent = /^([a-z0-9-]+)\.key$/.exec(name)?.[1];
    if (!agent || present.has(`${agent}.server`)) continue;
    try { writePrivate(path.join(cacheDir, `${agent}.server`), serverOrigin(webUrl)); } catch { /* read-only */ }
  }
}

export class AgentKeyStore {
  private readonly origin: string;

  /**
   * @param defaultUrl the server a config file with no AIRCHAT_WEB_URL meant
   *   in releases that fell back to one.
   */
  constructor(
    private readonly cacheDir: string,
    private readonly agentName: string,
    webUrl: string,
    private readonly defaultUrl: string,
  ) {
    this.origin = serverOrigin(webUrl);
  }

  /** The key file for this server. Labels an unlabelled one that is ours. */
  filePath(): string {
    const plain = path.join(this.cacheDir, `${this.agentName}.key`);
    const labelFile = path.join(this.cacheDir, `${this.agentName}.server`);
    const label = readText(labelFile);
    if (label === this.origin) return plain;
    if (!label) {
      const configured = configuredOrigin(this.cacheDir, this.defaultUrl);
      if (!readText(plain) || configured === null || configured === this.origin) {
        if (configured === this.origin) labelKeyFiles(this.cacheDir, this.origin);
        try { writePrivate(labelFile, this.origin); } catch { /* read-only: the key is still ours to use */ }
        return plain;
      }
    }
    const hash = crypto.createHash('sha256').update(this.origin).digest('hex').slice(0, 12);
    return path.join(this.cacheDir, `${this.agentName}@${hash}.key`);
  }

  load(): string | null {
    const key = readText(this.filePath());
    return key && KEY_RE.test(key) ? key : null;
  }

  save(key: string): void {
    writePrivate(this.filePath(), key);
  }

  /**
   * Run `work` while no other process is registering this agent. A server
   * keeps one key per agent, so two registrations at once leave one of the
   * two processes holding a key that is already dead. If the lock cannot be
   * had in time the work runs anyway: a second registration is recoverable,
   * a client that never starts is not.
   */
  async withLock<T>(work: () => Promise<T>): Promise<T> {
    const lock = `${this.filePath()}.lock`;
    const mine = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    const deadline = Date.now() + LOCK_WAIT_MS;
    let held = false;
    for (;;) {
      try {
        fs.mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(lock, mine, { flag: 'wx', mode: 0o600 });
        held = true;
        break;
      } catch (e: any) {
        if (e?.code !== 'EEXIST') break; // read-only folder: no lock to be had
      }
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) { fs.rmSync(lock, { force: true }); continue; }
      } catch { continue; /* released meanwhile */ }
      if (Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    try {
      return await work();
    } finally {
      if (held && readText(lock) === mine) fs.rmSync(lock, { force: true });
    }
  }
}

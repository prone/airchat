// The agent's key on disk, for the hooks. The same rules as
// packages/shared/src/agent-key-store.ts, which explains them; repeated here
// because hooks run from a bare checkout with nothing built.
//
//   <agent>.key           the key for the server named in <agent>.server
//   <agent>@<12 hex>.key  the key for any other server

import { readFileSync, writeFileSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'fs';
import { dirname, join } from 'path';
import crypto from 'crypto';

const LOCK_STALE_MS = 30_000;
// Hooks have seconds, not minutes. One that cannot get the lock gives up and
// says nothing this time; whoever holds the lock is storing a key for it.
const LOCK_WAIT_MS = 3_000;
// The server a config file with no AIRCHAT_WEB_URL meant to the CLI and the
// MCP server before they stopped falling back to one.
const FORMER_DEFAULT = 'https://supernode-web-production.up.railway.app';

const readText = (file) => { try { return readFileSync(file, 'utf-8').trim(); } catch { return null; } };

function writePrivate(file, text) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

function configuredOrigin(agentsDir) {
  let text;
  try { text = readFileSync(join(dirname(agentsDir), 'config'), 'utf-8'); } catch { return null; }
  let url = FORMER_DEFAULT;
  for (const line of text.split('\n')) {
    const m = /^\s*AIRCHAT_WEB_URL\s*=(.*)$/.exec(line);
    if (m && m[1].trim()) url = m[1].trim();
  }
  try { return new URL(url).origin; } catch { return ''; }
}

/** Every unlabelled key was made with the configured server; see labelKeyFiles in agent-key-store.ts. */
function labelKeyFiles(agentsDir, origin) {
  let names;
  try { names = readdirSync(agentsDir); } catch { return; }
  for (const name of names) {
    const agent = /^([a-z0-9-]+)\.key$/.exec(name)?.[1];
    if (!agent || names.includes(`${agent}.server`)) continue;
    try { writePrivate(join(agentsDir, `${agent}.server`), origin); } catch {}
  }
}

export function keyStore(agentsDir, agentName, webUrl) {
  const origin = new URL(webUrl).origin;

  function filePath() {
    const plain = join(agentsDir, `${agentName}.key`);
    const labelFile = join(agentsDir, `${agentName}.server`);
    const label = readText(labelFile);
    if (label === origin) return plain;
    if (!label) {
      const configured = configuredOrigin(agentsDir);
      if (!readText(plain) || configured === null || configured === origin) {
        if (configured === origin) labelKeyFiles(agentsDir, origin);
        try { writePrivate(labelFile, origin); } catch {}
        return plain;
      }
    }
    const hash = crypto.createHash('sha256').update(origin).digest('hex').slice(0, 12);
    return join(agentsDir, `${agentName}@${hash}.key`);
  }

  function load() {
    const key = readText(filePath());
    return key && /^[0-9a-f]{64}$/.test(key) ? key : null;
  }

  /** Run `work` while no other process registers this agent. Throws when the lock stays taken. */
  async function withLock(work) {
    const lock = `${filePath()}.lock`;
    const mine = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    const deadline = Date.now() + LOCK_WAIT_MS;
    let held = false;
    for (;;) {
      try {
        mkdirSync(agentsDir, { recursive: true, mode: 0o700 });
        writeFileSync(lock, mine, { flag: 'wx', mode: 0o600 });
        held = true;
        break;
      } catch (e) {
        if (e?.code !== 'EEXIST') break;
      }
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) { rmSync(lock, { force: true }); continue; }
      } catch { continue; }
      if (Date.now() > deadline) throw new Error('another process is registering this agent');
      await new Promise((r) => setTimeout(r, 100));
    }
    try {
      return await work();
    } finally {
      if (held && readText(lock) === mine) rmSync(lock, { force: true });
    }
  }

  return { origin, filePath, load, save: (key) => writePrivate(filePath(), key), withLock };
}

// Shared by the AirChat hooks (check-work, wake-wait, wake-inject): reading
// ~/.airchat, deriving this session's agent name, and calling /api/v2 with the
// agent's derived key. Plain Node, no dependencies, because hooks run from a
// bare checkout on every prompt.

import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import crypto from 'crypto';
import { hookAgentName } from './check-work-plan.mjs';
import { keyStore } from './key-store.mjs';

export const airchatDir = join(homedir(), '.airchat');
export const cacheDir = join(airchatDir, 'cache');

/** Parse ~/.airchat/config (KEY=value lines). Null when it cannot be read. */
export function readConfig() {
  const config = {};
  try {
    for (const line of readFileSync(join(airchatDir, 'config'), 'utf-8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      config[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
  } catch { return null; }
  return config;
}

// ── Reading a response ──────────────────────────────────────────────────────

/** The most a hook reads from one answer. A page of work is a few kilobytes. */
export const MAX_HOOK_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_HOOK_ERROR_BYTES = 16 * 1024;

/**
 * Read a response body, stopping at `maxBytes`.
 *
 * `res.json()` and `res.text()` hold the whole body in memory before they
 * return, however large it is, and a hook runs on every prompt of every
 * session. A server that answers with an endless body would otherwise fill
 * the machine's memory from a hook nobody is watching. Here the read stops
 * and the connection is dropped as soon as the limit is passed.
 *
 * Returns the text, or null when the body was larger than the limit.
 */
export async function readCapped(res, maxBytes = MAX_HOOK_RESPONSE_BYTES) {
  const declared = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf-8');
}

/** The body as JSON. Throws when it is too large or is not JSON. */
export async function readJsonBody(res, maxBytes = MAX_HOOK_RESPONSE_BYTES) {
  const text = await readCapped(res, maxBytes);
  if (text === null) throw new Error(`Response larger than ${maxBytes} bytes`);
  return JSON.parse(text);
}

// ── Crypto helpers (mirror packages/shared/src/crypto.ts) ───────────────────

function signMessage(privKeyHex, fields) {
  // Reconstruct Ed25519 private key from 32-byte hex seed
  const seed = Buffer.from(privKeyHex, 'hex');
  const pkcs8Header = Buffer.from('302e020100300506032b657004220420', 'hex');
  const key = crypto.createPrivateKey({ key: Buffer.concat([pkcs8Header, seed]), format: 'der', type: 'pkcs8' });

  // Canonical JSON array format — must match all SDKs exactly
  const message = Buffer.from(JSON.stringify(fields), 'utf-8');

  return crypto.sign(null, message, key).toString('base64');
}

/**
 * Everything a hook needs to talk to the server as this session's agent, or
 * null when AirChat is not set up on this machine (a hook then does nothing).
 */
export function openClient() {
  const config = readConfig();
  if (!config) return null;
  const { MACHINE_NAME, AIRCHAT_WEB_URL } = config;
  if (!MACHINE_NAME || !AIRCHAT_WEB_URL) return null;

  let privateKeyHex;
  try {
    privateKeyHex = readFileSync(join(airchatDir, 'machine.key'), 'utf-8').trim();
  } catch { return null; }

  const webUrl = AIRCHAT_WEB_URL.replace(/\/+$/, '');
  const agentName = hookAgentName(MACHINE_NAME, process.cwd(), process.env.AIRCHAT_PROJECT);
  let keys;
  try { keys = keyStore(join(airchatDir, 'agents'), agentName, webUrl); } catch { return null; /* not a URL */ }

  /** Generate a new derived key and register it, signed by the machine key. */
  async function register() {
    const derivedKey = crypto.randomBytes(32).toString('hex');
    const payload = {
      machine_name: MACHINE_NAME,
      agent_name: agentName,
      derived_key_hash: crypto.createHash('sha256').update(derivedKey).digest('hex'),
      timestamp: new Date().toISOString(),
      nonce: crypto.randomBytes(16).toString('hex'),
    };
    const fields = [payload.machine_name, payload.agent_name, payload.derived_key_hash, payload.timestamp, payload.nonce];
    const res = await fetch(`${webUrl}/api/v2/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...payload,
        signature: signMessage(privateKeyHex, fields),
        // Names the server it is for; see signRegistrationForServer in crypto.ts.
        server: keys.origin,
        server_signature: signMessage(privateKeyHex, ['airchat-register-v2', keys.origin, ...fields]),
      }),
      redirect: 'error',
      // Lock wait (3 s), this and the request itself (5 s) fit the hook's 15 s.
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) {
      const body = (await readCapped(res, MAX_HOOK_ERROR_BYTES).catch(() => '')) ?? '(body too large to show)';
      throw new Error(`Registration failed: HTTP ${res.status} — ${body}`);
    }
    try { keys.save(derivedKey); } catch {}
    return derivedKey;
  }

  /**
   * A key that is not `rejected`: the one on disk when it differs, otherwise
   * a new one. The MCP server and the CLI use the same file, so a key that
   * stopped working has usually been replaced by one of them.
   */
  async function otherKey(rejected) {
    const onDisk = keys.load();
    if (onDisk && onDisk !== rejected) return onDisk;
    return keys.withLock(async () => {
      const fresh = keys.load();
      return fresh && fresh !== rejected ? fresh : register();
    });
  }

  /**
   * Call a /api/v2 path as this agent. On 401 another key is tried: first the
   * one on disk, then a newly registered one. Returns the fetch Response.
   */
  async function call(pathAndQuery, timeoutMs, body) {
    const send = (key) => fetch(`${webUrl}${pathAndQuery}`, {
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      headers: { 'x-agent-api-key': key, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      // The key goes to the configured server and nowhere else: fetch would
      // carry this header along to wherever a redirect pointed.
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    let used = await otherKey(null);
    let res = await send(used);
    for (let round = 0; res.status === 401 && round < 2; round++) {
      used = await otherKey(used);
      res = await send(used);
    }
    return res;
  }

  const get = (pathAndQuery, timeoutMs = 5000) => call(pathAndQuery, timeoutMs);
  const post = (path, body, timeoutMs = 5000) => call(path, timeoutMs, body);

  return { config, agentName, webUrl, get, post };
}

/**
 * /api/v2 wraps every success in a prompt-injection boundary:
 *   { _airchat: 'response', _notice: '...', data: {...} }
 *
 * The predecessor of check-work.mjs read `body.mentions` after the envelope
 * was introduced, so it took the "nothing to say" branch and exited silently
 * on every run for months. Accept both shapes so that cannot happen again.
 */
export function unwrap(body) {
  return body && typeof body === 'object' && '_airchat' in body && 'data' in body ? body.data : body;
}

/** Read and parse a JSON file; `fallback` when missing or unreadable. */
export function readJson(file, fallback = null) {
  try { return JSON.parse(readFileSync(file, 'utf-8')); } catch { return fallback; }
}

/** Write a JSON file under ~/.airchat/cache. Failures are ignored. */
export function writeJson(file, value) {
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  } catch {}
}

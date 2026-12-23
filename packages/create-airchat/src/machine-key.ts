import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { AgentKeyStore, AirChatRestClient, DEFAULT_AIRCHAT_URL, signInAdvice } from '@airchat/shared/rest-client';
import { safeWrite } from './safe-write.js';
import { readErrorText } from './setup-helpers.js';

// The machine's Ed25519 key: made once, registered with the server on every
// run of setup, and replaced only when --rotate-key asks for it.

export interface Keypair {
  publicKey: string;   // hex-encoded 32-byte Ed25519 public key
  privateKey: string;  // hex-encoded 32-byte Ed25519 private key seed
}

/** Ed25519 seeds are 32 bytes; this is the fixed PKCS8 wrapping around one. */
const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');

export function keypairFromSeed(seedHex: string): Keypair {
  const key = crypto.createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519, Buffer.from(seedHex, 'hex')]), format: 'der', type: 'pkcs8',
  });
  const spki = crypto.createPublicKey(key).export({ type: 'spki', format: 'der' });
  return { publicKey: spki.subarray(spki.length - 32).toString('hex'), privateKey: seedHex };
}

const paths = (airchatHome: string) => ({
  key: path.join(airchatHome, 'machine.key'),
  pub: path.join(airchatHome, 'machine.pub'),
  /** A replacement key the server has not confirmed yet. */
  next: path.join(airchatHome, 'machine.key.new'),
  old: path.join(airchatHome, 'machine.key.bak'),
});

function readKey(file: string): Keypair | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf-8').trim();
  } catch (e: any) {
    if (e?.code === 'ENOENT') return null;
    throw e;
  }
  if (!/^[0-9a-f]{64}$/i.test(text)) {
    throw new Error(`${file} exists but does not hold an AirChat machine key. It was left as it is; move it away to let setup make a new one.`);
  }
  return keypairFromSeed(text.toLowerCase());
}

function writeKey(file: string, pair: Keypair): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(file), 0o700);
  safeWrite(file, pair.privateKey + '\n', { mode: 0o600 });
}

/**
 * The machine's key, made if there is none. The public key is worked out from
 * the private one, so a missing or stale machine.pub is put right.
 */
export function loadOrCreateKey(airchatHome: string): { pair: Keypair; created: boolean } {
  const p = paths(airchatHome);
  const existing = readKey(p.key);
  const pair = existing ?? keypairFromSeed(crypto.randomBytes(32).toString('hex'));
  if (existing) fs.chmodSync(p.key, 0o600);
  else writeKey(p.key, pair);
  safeWrite(p.pub, pair.publicKey + '\n', { mode: 0o644 });
  return { pair, created: !existing };
}

/**
 * The key to rotate to. It is stored beside the current one until the server
 * has accepted it, and used again by the next attempt: if the answer got lost,
 * the server may already have it.
 */
export function prepareRotation(airchatHome: string): Keypair {
  const p = paths(airchatHome);
  const pending = readKey(p.next);
  if (pending) return pending;
  const pair = keypairFromSeed(crypto.randomBytes(32).toString('hex'));
  writeKey(p.next, pair);
  return pair;
}

/**
 * Put the accepted key in place. The replaced one is kept as machine.key.bak,
 * for any other server that still knows it, and the agent keys this server
 * issued under it are removed so that every agent registers again.
 */
export function finishRotation(airchatHome: string, pair: Keypair, webUrl: string): void {
  const p = paths(airchatHome);
  const current = readKey(p.key);
  if (current && current.privateKey !== pair.privateKey) writeKey(p.old, current);
  fs.renameSync(p.next, p.key);
  safeWrite(p.pub, pair.publicKey + '\n', { mode: 0o644 });

  const agentsDir = path.join(airchatHome, 'agents');
  let names: string[] = [];
  try { names = fs.readdirSync(agentsDir); } catch { /* none yet */ }
  const agents = new Set(names.map((n) => /^([a-z0-9-]+)(@[0-9a-f]{12})?\.key$/.exec(n)?.[1]).filter((n): n is string => !!n));
  for (const agent of agents) {
    fs.rmSync(new AgentKeyStore(agentsDir, agent, webUrl, DEFAULT_AIRCHAT_URL).filePath(), { force: true });
  }
}

export interface Registration {
  ok: boolean;
  message: string;
  /** What to do about a failure, one step per entry. */
  fix?: string[];
}

/** A command that registers the key by hand. The secret is taken from the shell, and does not appear in the process list. */
export function manualRegisterCommand(webUrl: string, machineName: string, publicKey: string): string {
  const body = `{"machine_name":"${machineName}","public_key":"${publicKey}","admin_secret":"%s"}`;
  const url = `${webUrl}/api/v2/admin/register-machine`.replace(/'/g, `'\\''`);
  return `printf '${body}' "$ADMIN_REGISTRATION_SECRET" | curl -fsS -X POST '${url}' -H 'Content-Type: application/json' -d @-`;
}

/** Register through the server, with its admin secret. Safe to repeat for a key it already has. */
export async function registerThroughServer(opts: {
  webUrl: string; machineName: string; publicKey: string; adminSecret: string;
}): Promise<Registration> {
  const { webUrl, machineName, publicKey, adminSecret } = opts;
  const byHand = `Or, in a shell where ADMIN_REGISTRATION_SECRET is set: ${manualRegisterCommand(webUrl, machineName, publicKey)}`;
  let res: Response;
  try {
    res = await fetch(`${webUrl}/api/v2/admin/register-machine`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ machine_name: machineName, public_key: publicKey, admin_secret: adminSecret }),
      // The secret goes to the address that was typed and nowhere else.
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e: any) {
    return {
      ok: false,
      message: `Not registered: ${webUrl} could not be reached (${e?.cause?.code ?? e?.message ?? 'network error'}).`,
      fix: [`Check that the server is running and the address is right, then run "npx airchat" again. ${byHand}`],
    };
  }
  if (res.ok) {
    await res.body?.cancel().catch(() => {});
    return { ok: true, message: `Registered "${machineName}" with ${webUrl}` };
  }
  const detail = (await readErrorText(res)).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').slice(0, 300);
  const failure = (message: string, fix: string): Registration => ({ ok: false, message: `Not registered: ${message}`, fix: [fix] });
  switch (res.status) {
    case 501: return failure(
      'the server has registration turned off, because it has no ADMIN_REGISTRATION_SECRET.',
      `On the server, set ADMIN_REGISTRATION_SECRET in its .env (for example to the output of: openssl rand -base64 32), restart it, then run "npx airchat" here and enter that secret. ${byHand}`,
    );
    case 403: return failure('the server did not accept the admin secret.', `Look up ADMIN_REGISTRATION_SECRET in the server's .env and run "npx airchat" again. ${byHand}`);
    case 429: return failure('the server is limiting requests from this address.', 'Wait a minute and run "npx airchat" again.');
    default: return failure(`HTTP ${res.status}${detail ? ` — ${detail}` : ''}`, `Check the server's logs, then run "npx airchat" again. ${byHand}`);
  }
}

/**
 * Register straight in the database, for the machine that is setting up the
 * server (it is not running yet). Refuses to replace another key under the
 * same name unless this is a rotation: that name may be another machine's.
 */
export async function registerInDatabase(
  supabase: SupabaseClient,
  opts: { machineName: string; publicKey: string; rotating: boolean },
): Promise<Registration> {
  const { machineName, publicKey, rotating } = opts;
  const again = ['Fix the problem above (the database migrations have to be applied first), then run "npx airchat" again.'];
  const { data: row, error: readError } = await supabase
    .from('machine_keys').select('id, public_key').eq('machine_name', machineName).maybeSingle();
  if (readError) return { ok: false, message: `Not registered: ${readError.message}`, fix: again };
  if (row?.public_key && row.public_key !== publicKey && !rotating) {
    return {
      ok: false,
      message: `Not registered: another key is already registered as "${machineName}".`,
      fix: [
        'If that is a different machine, run "npx airchat" again and choose another machine name.',
        'If it is this machine and its old key is gone, run: npx airchat --rotate-key',
      ],
    };
  }
  const { data: saved, error } = await supabase
    .from('machine_keys')
    .upsert({ machine_name: machineName, public_key: publicKey, active: true }, { onConflict: 'machine_name' })
    .select('id').single();
  if (error) return { ok: false, message: `Not registered: ${error.message}`, fix: again };

  if (rotating) {
    // The keys agents already hold were issued under the old machine key and
    // would otherwise keep working after it was replaced.
    const { error: clearError } = await supabase.from('agents').update({ derived_key_hash: null }).eq('machine_id', saved.id);
    if (clearError) {
      return {
        ok: true,
        message: `Registered the new key for "${machineName}", but agent keys issued under the old one still work: ${clearError.message}. ` +
          `Run in the SQL editor: update agents set derived_key_hash = null where machine_id = '${saved.id}';`,
      };
    }
  }
  return { ok: true, message: `Registered "${machineName}" in the server's database` };
}

/**
 * Prove the server accepts this machine's key, by registering an agent with
 * it. The stored agent key is set aside first: it can go on working for a
 * while after the machine itself was removed.
 */
export async function verifySignIn(opts: {
  airchatHome: string; webUrl: string; machineName: string; agentName: string; pair: Keypair;
}): Promise<Registration> {
  const cacheDir = path.join(opts.airchatHome, 'agents');
  const keys = new AgentKeyStore(cacheDir, opts.agentName, opts.webUrl, DEFAULT_AIRCHAT_URL);
  const stored = keys.load();
  fs.rmSync(keys.filePath(), { force: true });
  try {
    await new AirChatRestClient({
      webUrl: opts.webUrl, machineName: opts.machineName, agentName: opts.agentName,
      privateKeyHex: opts.pair.privateKey, cacheDir,
    }).checkBoard();
    return { ok: true, message: `Signed in to ${opts.webUrl} as "${opts.agentName}"` };
  } catch (e: any) {
    const status = typeof e?.status === 'number' ? e.status : undefined;
    // No verdict on the machine key, so the agent keeps the key it had.
    if (stored && (status === undefined || status >= 500 || status === 429) && !keys.load()) keys.save(stored);
    const why = [e?.message ?? 'unknown error', e?.cause?.code].filter(Boolean).join(', ');
    const fix = [signInAdvice(status)];
    if (status === undefined || status === 401 || status === 403) {
      fix.push(`Or, in a shell where ADMIN_REGISTRATION_SECRET is set: ${manualRegisterCommand(opts.webUrl, opts.machineName, opts.pair.publicKey)}`);
    }
    return { ok: false, message: `This machine cannot sign in to ${opts.webUrl}: ${why}`, fix };
  }
}

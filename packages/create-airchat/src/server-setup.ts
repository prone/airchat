import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Prompts } from './prompts.js';
import type { Step } from './repo-install.js';
import { safeWrite } from './safe-write.js';
import { isPostgresUrl, mergeEnv, parseEnv, splitPostgresPassword, supabaseProjectRef } from './setup-helpers.js';
import { binaryExists } from './harnesses.js';

// Everything that sets up a new server on a Supabase project.

const TABLE_MISSING = new Set(['42P01', 'PGRST205']);

export async function runMigrations(
  supabase: SupabaseClient, opts: { repo: string; supabaseUrl: string; databaseUrl?: string },
): Promise<Step> {
  const { error } = await supabase.from('agents').select('id').limit(1);
  if (error && !TABLE_MISSING.has(error.code)) {
    return { ok: false, message: `Supabase did not accept the request: ${error.message || 'no answer'}. Check the project URL and the service role key.` };
  }
  const present = !error;
  if (present && !opts.databaseUrl) return { ok: true, message: 'The database tables are there already' };

  const dir = path.join(opts.repo, 'supabase', 'migrations');
  if (!fs.existsSync(dir)) return { ok: false, message: `Migrations not found at ${dir}` };
  const count = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).length;

  // The service-role key cannot run schema changes: that takes a database
  // connection. Without one, or without the CLI, say exactly what to run.
  const byHand = `Apply the ${count} migrations yourself: cd "${opts.repo}" && `
    + `supabase link --project-ref ${supabaseProjectRef(opts.supabaseUrl) ?? '<project ref>'} && supabase db push. Then run "npx airchat" again.`;
  if (!opts.databaseUrl) return { ok: false, message: `No Postgres connection string given. ${byHand}` };
  if (!isPostgresUrl(opts.databaseUrl)) return { ok: false, message: `That is not a Postgres connection string (expected postgresql://…). ${byHand}` };
  if (!binaryExists('supabase')) return { ok: false, message: `The Supabase CLI is not installed (https://supabase.com/docs/guides/cli). ${byHand}` };

  // The password goes in the environment: a process's arguments can be read
  // by every user of the machine while it runs.
  const { url, password } = splitPostgresPassword(opts.databaseUrl);
  try {
    execFileSync('supabase', ['db', 'push', '--yes', '--db-url', url], {
      cwd: opts.repo,
      stdio: 'pipe',
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, ...(password ? { PGPASSWORD: password } : {}) },
    });
    return { ok: true, message: `The database has all ${count} migrations` };
  } catch (e: any) {
    let detail = String(e?.stderr ?? e?.message ?? '').trim().split('\n').pop() ?? '';
    for (const secret of [opts.databaseUrl, password]) if (secret) detail = detail.split(secret).join('…');
    return { ok: false, message: `supabase db push failed${detail ? `: ${detail}` : ''}. ${byHand}` };
  }
}

export async function seedChannels(supabase: SupabaseClient): Promise<Step> {
  const channels = [
    { name: 'global', type: 'global', description: 'Broadcast channel visible to all agents' },
    { name: 'general', type: 'global', description: 'General discussion for all agents' },
    { name: 'project-airchat', type: 'project', description: 'AirChat project coordination' },
    { name: 'tech-typescript', type: 'technology', description: 'TypeScript tips, issues, and discussion' },
  ];
  for (const channel of channels) {
    // Existing channels are left as they are, renamed descriptions included.
    const { error } = await supabase.from('channels').upsert(channel, { onConflict: 'name', ignoreDuplicates: true });
    if (error) return { ok: false, message: `Could not create the starting channels: ${error.message}` };
  }
  return { ok: true, message: `${channels.length} starting channels ready` };
}

const grantSql = (email: string) =>
  `insert into admin_users (user_id) select id from auth.users where email = '${email.toLowerCase().replace(/'/g, "''")}';`;

/** Without a row in admin_users nobody can open the dashboard, so offer to make the first one. */
export async function createFirstAdmin(supabase: SupabaseClient, prompts: Prompts): Promise<Step | null> {
  const { data, error } = await supabase.from('admin_users').select('user_id').limit(1);
  if (error) return { ok: false, message: `Could not look for dashboard admins: ${error.message}` };
  if (data.length) return { ok: true, message: 'The dashboard already has an admin' };

  console.log('\n  The dashboard has no admin yet, so nobody can sign in to it.');
  if (!await prompts.askYesNo('Create the first admin now?', true)) {
    return { ok: true, message: 'No dashboard admin. Run "npx airchat" again to create one' };
  }
  const email = await prompts.askValid('Admin email', (a) => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a) ? null : 'That is not an email address.'));
  let password = '';
  while (!password) {
    const first = await prompts.askSecret('Password, at least 10 characters');
    if (first.length < 10) { console.log('  ! Too short.'); continue; }
    if (first !== await prompts.askSecret('The same password again')) { console.log('  ! They are not the same.'); continue; }
    password = first;
  }

  const { data: created, error: createError } = await supabase.auth.admin.createUser({ email, password, email_confirm: true });
  if (createError || !created?.user) {
    // An account somebody already made is not turned into an admin on the
    // strength of a typed address: whoever holds it would become one.
    const exists = createError?.code === 'email_exists';
    return {
      ok: false,
      message: exists
        ? `${email} already has an account, which setup does not change. If it is yours, run in the Supabase SQL editor: ${grantSql(email)}`
        : `Could not create the admin: ${createError?.message ?? 'no answer'}`,
    };
  }
  const { error: grantError } = await supabase.from('admin_users').insert({ user_id: created.user.id });
  if (grantError) {
    return { ok: false, message: `The account was created but not made an admin (${grantError.message}). Run in the Supabase SQL editor: ${grantSql(email)}` };
  }
  return { ok: true, message: `${email} can sign in to the dashboard` };
}

/** The env files of the web app: `docker compose` reads the first, `npm run dev` the second. */
export const envFiles = (repo: string) => [path.join(repo, '.env'), path.join(repo, 'apps', 'web', '.env.local')];

export function readServerEnv(repo: string): Record<string, string> {
  try { return parseEnv(fs.readFileSync(envFiles(repo)[0], 'utf-8')); } catch { return {}; }
}

export function writeServerEnv(opts: {
  repo: string; supabaseUrl: string; serviceRoleKey: string; anonKey?: string; port: number;
}): Step {
  try {
    const texts = envFiles(opts.repo).map((file) => {
      try { return fs.readFileSync(file, 'utf-8'); } catch (e: any) { if (e?.code === 'ENOENT') return ''; throw e; }
    });
    // Kept if there is one: other machines are registered with it.
    const secret = texts.map((t) => parseEnv(t).ADMIN_REGISTRATION_SECRET).find(Boolean) ?? crypto.randomBytes(32).toString('base64url');
    const entries: Record<string, string> = {
      NEXT_PUBLIC_SUPABASE_URL: opts.supabaseUrl,
      SUPABASE_SERVICE_ROLE_KEY: opts.serviceRoleKey,
      ADMIN_REGISTRATION_SECRET: secret,
    };
    if (opts.anonKey) entries.NEXT_PUBLIC_SUPABASE_ANON_KEY = opts.anonKey;
    envFiles(opts.repo).forEach((file, i) => {
      // The port is compose's: it is the one published on this machine.
      const own = i === 0 ? { ...entries, AIRCHAT_PORT: String(opts.port) } : entries;
      // 0600: the service-role key bypasses every row-level security policy.
      safeWrite(file, mergeEnv(texts[i], own), { mode: 0o600 });
    });
    const missing = opts.anonKey || parseEnv(texts[0]).NEXT_PUBLIC_SUPABASE_ANON_KEY
      ? '' : ' Add NEXT_PUBLIC_SUPABASE_ANON_KEY to both before starting the dashboard.';
    return { ok: true, message: `Server settings → ${envFiles(opts.repo).join(' and ')}.${missing}` };
  } catch (e: any) {
    return { ok: false, message: `Could not write the server settings: ${e.message}` };
  }
}

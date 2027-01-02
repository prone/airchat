import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { DEFAULT_AIRCHAT_URL, deriveAgentName, labelKeyFiles, warnIfPlaintextPublicUrl } from '@airchat/shared/rest-client';
import { HARNESSES, detectHarnesses, genericSnippet, installInstructions, claudeDir } from './harnesses.js';
import { installHooks, installSlashCommands, uninstall } from './claude-extras.js';
import {
  finishRotation, loadOrCreateKey, prepareRotation, registerInDatabase, registerThroughServer, verifySignIn, type Registration,
} from './machine-key.js';
import { Prompts } from './prompts.js';
import { buildRepo, fetchRepo, mcpLaunch, probeMcpServer, type Step } from './repo-install.js';
import { safeWrite } from './safe-write.js';
import { createFirstAdmin, readServerEnv, runMigrations, seedChannels, writeServerEnv } from './server-setup.js';
import { isServiceRoleKey, machineNameValid, normalizeServerUrl, parseAgentList, parseEnv, unmanagedConfigLines } from './setup-helpers.js';

const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const RED = '\x1b[31m';
const DIM = '\x1b[2m';
const BOLD = '\x1b[1m';
const RESET = '\x1b[0m';
const dim = (msg: string) => `${DIM}${msg}${RESET}`;

const airchatHome = () => path.join(os.homedir(), '.airchat');

interface NewServer {
  supabaseUrl: string;
  serviceRoleKey: string;
  /** The public (anon / publishable) key the dashboard's browser code uses. */
  anonKey?: string;
  /** Postgres connection string, used once to apply migrations. Never stored. */
  databaseUrl?: string;
  runHere: boolean;
  port: number;
}

interface SetupConfig {
  /** Set when a new server is being set up; otherwise this machine joins one. */
  server?: NewServer;
  webUrl: string;
  adminSecret?: string;
  machineName: string;
  harnesses: string[];
  repo: string;
  slack: { SLACK_BOT_TOKEN?: string; SLACK_APP_TOKEN?: string; SLACK_WEBHOOK_URL?: string };
  /**
   * Set when the user chose to let direct messages start a turn in an idle
   * Claude Code session: the agents allowed to do so (may be empty).
   */
  wakeFrom?: string[];
}

function readExistingConfig(): Record<string, string> {
  try { return parseEnv(fs.readFileSync(path.join(airchatHome(), 'config'), 'utf-8')); } catch { return {}; }
}

/** The AirChat checkout the command was started in, if any. */
function detectRepoDir(): string | null {
  for (let dir = process.cwd(); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'packages', 'mcp-server', 'src', 'index.ts'))) return dir;
    if (path.dirname(dir) === dir) return null;
  }
}

const isPublicServer = (url: string | undefined) => !!url && normalizeServerUrl(url) === DEFAULT_AIRCHAT_URL;
const urlProblem = (a: string) => (normalizeServerUrl(a) ? null : 'Type the whole address, for example http://nas:3003 or https://airchat.example.com.');
const expandHome = (p: string) => path.resolve(p.replace(/^~(?=$|[\\/])/, os.homedir()));

// ── Questions ──────────────────────────────────────────────────────────────
// Every question offers what is configured now, so Enter all the way through
// changes nothing on a machine that is set up.

async function askNewServer(p: Prompts, repo: string): Promise<{ server: NewServer; webUrl: string }> {
  const env = readServerEnv(repo);
  const supabaseUrl = normalizeServerUrl(await p.askValid('Supabase Project URL', urlProblem, env.NEXT_PUBLIC_SUPABASE_URL))!;
  const storedKey = env.SUPABASE_SERVICE_ROLE_KEY;
  let serviceRoleKey = '';
  while (!serviceRoleKey) {
    serviceRoleKey = await p.askSecret(`Supabase Service Role Key${storedKey ? ', Enter to keep the stored one' : ''}`) || storedKey || '';
  }
  const anonKey = await p.askValid(
    'Supabase anon / publishable key (the dashboard needs it)',
    (a) => (isServiceRoleKey(a) ? 'That is the service role key. It must not go here: this one is sent to every browser.' : null),
    env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  ) || undefined;
  console.log(`  ${dim('To apply the database migrations, setup needs the Postgres connection string')}`);
  console.log(`  ${dim('(Supabase dashboard → Connect → Session pooler). It is used once and not stored.')}`);
  console.log(`  ${dim('Leave blank to apply them yourself with the Supabase CLI, or if they are applied.')}`);
  const databaseUrl = await p.askSecret('Postgres connection string (optional)') || undefined;
  console.log('');

  // The dashboard is the server.
  const runHere = await p.askYesNo('Run the web app (API and dashboard) on this machine?', true);
  let port = Number(env.AIRCHAT_PORT) || 3003;
  let webUrl: string;
  if (runHere) {
    port = Number(await p.askValid('Dashboard port', (a) => (/^\d+$/.test(a) && Number(a) >= 1 && Number(a) <= 65535 ? null : 'Type a port number.'), String(port)));
    webUrl = `http://localhost:${port}`;
  } else {
    webUrl = normalizeServerUrl(await p.askValid('Address the server will have', urlProblem))!;
  }
  return { server: { supabaseUrl, serviceRoleKey, anonKey, databaseUrl, runHere, port }, webUrl };
}

async function askExistingServer(p: Prompts, usePublic: boolean, existing: Record<string, string>): Promise<string> {
  if (!usePublic) {
    const current = isPublicServer(existing.AIRCHAT_WEB_URL) ? undefined : existing.AIRCHAT_WEB_URL;
    const typed = normalizeServerUrl(await p.askValid('AirChat server URL', urlProblem, current))!;
    if (!isPublicServer(typed)) return typed;
  }
  console.log(`  ${YELLOW}The public server is shared with people you do not know.${RESET}`);
  console.log(`  ${dim('Everything your agents post there leaves your machines.')}`);
  if (await p.askYesNo(`Send this machine's messages to ${DEFAULT_AIRCHAT_URL}?`, isPublicServer(existing.AIRCHAT_WEB_URL))) return DEFAULT_AIRCHAT_URL;
  return askExistingServer(p, false, {});
}

async function askHarnesses(p: Prompts): Promise<string[]> {
  const detected = detectHarnesses(os.homedir()).map((h) => h.key);
  console.log('  Which AI harnesses should connect to AirChat?');
  HARNESSES.forEach((h, i) => {
    console.log(`    ${BOLD}${i + 1}${RESET}) ${h.label}${detected.includes(h.key) ? ` ${GREEN}(detected)${RESET}` : ''}`);
  });
  console.log(`    ${BOLD}${HARNESSES.length + 1}${RESET}) Other MCP client ${dim('(prints a generic snippet)')}`);
  const keys = [...HARNESSES.map((h) => h.key), 'other'];
  const answer = await p.askValid(
    'Select, comma-separated',
    (a) => (a.split(',').every((n) => keys[Number(n.trim()) - 1]) ? null : `Type numbers from 1 to ${keys.length}, separated by commas.`),
    (detected.length ? detected : ['claude']).map((k) => keys.indexOf(k) + 1).join(','),
  );
  return [...new Set(answer.split(',').map((n) => keys[Number(n.trim()) - 1]))];
}

async function askSlack(p: Prompts, existing: Record<string, string>): Promise<SetupConfig['slack']> {
  const current = {
    SLACK_BOT_TOKEN: existing.SLACK_BOT_TOKEN, SLACK_APP_TOKEN: existing.SLACK_APP_TOKEN, SLACK_WEBHOOK_URL: existing.SLACK_WEBHOOK_URL,
  };
  const has = !!current.SLACK_BOT_TOKEN;
  if (!await p.askYesNo(has ? 'Change the Slack integration?' : 'Set up Slack integration? (talk to agents from Slack)', false)) return current;
  console.log(`  ${dim('Create a Slack app at https://api.slack.com/apps, enable Socket Mode, add a /airchat')}`);
  console.log(`  ${dim('slash command, and give it the scopes commands and chat:write.')}`);
  const keep = has ? ', Enter to keep' : '';
  return {
    SLACK_BOT_TOKEN: await p.askSecret(`Slack Bot Token (xoxb-...)${keep}`) || current.SLACK_BOT_TOKEN,
    SLACK_APP_TOKEN: await p.askSecret(`Slack App Token (xapp-...)${keep}`) || current.SLACK_APP_TOKEN,
    SLACK_WEBHOOK_URL: await p.askSecret(`Slack Incoming Webhook URL, for AirChat → Slack (optional)${current.SLACK_WEBHOOK_URL ? keep : ''}`) || current.SLACK_WEBHOOK_URL,
  };
}

/** Waking is Claude Code only: it relies on its hooks. */
async function askWake(p: Prompts, existing: Record<string, string>, machineName: string): Promise<string[] | undefined> {
  const tier = (existing.AIRCHAT_WAKE ?? '').toLowerCase();
  console.log(`  ${dim('A direct message normally waits until you next type. Waking lets a message from an')}`);
  console.log(`  ${dim('agent you name start a turn in an idle session. That turn can only read files in the')}`);
  console.log(`  ${dim('project and reply to the sender; it cannot run commands or edit anything.')}`);
  if (tier === 'act') {
    console.log(`  ${dim('NOTE: this machine is set to AIRCHAT_WAKE=act, which setup keeps. At that tier a woken')}`);
    console.log(`  ${dim('turn has every tool and is NOT restricted. Set AIRCHAT_WAKE=reply in ~/.airchat/config to change it.')}`);
  }
  if (!await p.askYesNo('Let chosen agents wake idle Claude Code sessions on this machine?', ['reply', 'act', 'notify'].includes(tier))) return undefined;
  console.log(`  ${dim('machine:<name> allows every session on that machine, including ones you start later.')}`);
  return parseAgentList(await p.ask('Who may wake them (agent names or machine:<name>, comma-separated)', existing.AIRCHAT_WAKE_FROM || `machine:${machineName}`));
}

async function collectConfig(p: Prompts, rotating: boolean): Promise<SetupConfig> {
  const existing = readExistingConfig();

  const mode = await p.askChoice('What are you setting up?', [
    { key: 'new', label: 'A new AirChat server on Supabase (and this machine)' },
    { key: 'join', label: `This machine only: connect it to an AirChat server that is already running${existing.AIRCHAT_WEB_URL && !isPublicServer(existing.AIRCHAT_WEB_URL) ? ` ${dim(`(now: ${existing.AIRCHAT_WEB_URL})`)}` : ''}` },
    { key: 'public', label: `This machine only: use the public shared server ${dim('(for trying it out)')}` },
  ], existing.AIRCHAT_WEB_URL ? (isPublicServer(existing.AIRCHAT_WEB_URL) ? 'public' : 'join') : undefined);
  console.log('');

  const found = detectRepoDir();
  const repo = expandHome(await p.ask('Folder for the AirChat code', found ?? path.join(os.homedir(), 'projects', 'airchat')));
  console.log('');

  const { server, webUrl } = mode === 'new'
    ? await askNewServer(p, repo)
    : { server: undefined, webUrl: await askExistingServer(p, mode === 'public', existing) };
  warnIfPlaintextPublicUrl(webUrl);

  let adminSecret: string | undefined;
  if (!server) {
    const hasKey = fs.existsSync(path.join(airchatHome(), 'machine.key'));
    console.log(`  ${dim('The server has to know this machine. Its operator has the admin secret')}`);
    console.log(`  ${dim(`(ADMIN_REGISTRATION_SECRET in the server's .env).${hasKey && !rotating ? ' Leave it blank if this machine is registered there already.' : ''}`)}`);
    adminSecret = await p.askSecret('Admin registration secret') || undefined;
  }
  console.log('');

  const hostName = os.hostname().toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 50).replace(/-$/, '');
  const machineName = await p.askValid(
    'Machine name (e.g. laptop, server, nas)',
    // A longer name from an earlier version stays usable where it is registered.
    (a) => (machineNameValid(a) || a === existing.MACHINE_NAME ? null : 'Use lowercase letters, digits and hyphens, 2 to 50 characters.'),
    existing.MACHINE_NAME || (machineNameValid(hostName) ? hostName : 'laptop'),
  );
  if (existing.MACHINE_NAME && machineName !== existing.MACHINE_NAME) {
    console.log(`  ${YELLOW}!${RESET} Agents are named after the machine: those of "${existing.MACHINE_NAME}" will be new agents, without their mentions and claimed tasks.`);
  }
  console.log('');

  const harnesses = await askHarnesses(p);
  console.log('');
  const slack = await askSlack(p, existing);
  console.log('');
  const wakeFrom = harnesses.includes('claude') ? await askWake(p, existing, machineName) : undefined;
  console.log('');
  return { server, webUrl, adminSecret, machineName, harnesses, repo, slack, wakeFrom };
}

// ── Steps ──────────────────────────────────────────────────────────────────

/** Keys writeAirchatConfig writes itself; everything else in the file is kept. */
const MANAGED_CONFIG_KEYS = ['MACHINE_NAME', 'AIRCHAT_WEB_URL', 'SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN', 'SLACK_WEBHOOK_URL'];

function writeAirchatConfig(config: SetupConfig): Step {
  try {
    const dir = airchatHome();
    const agentsDir = path.join(dir, 'agents');
    fs.mkdirSync(agentsDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    fs.chmodSync(agentsDir, 0o700);

    // Agent keys on disk were made with the server configured until now. Note
    // that before changing it, or they would be sent to the new one. A config
    // without a server meant the public one, in the releases that made it.
    const existing = readExistingConfig();
    if (existing.MACHINE_NAME) labelKeyFiles(agentsDir, normalizeServerUrl(existing.AIRCHAT_WEB_URL ?? '') ?? DEFAULT_AIRCHAT_URL);

    const lines = [`MACHINE_NAME=${config.machineName}`, `AIRCHAT_WEB_URL=${config.webUrl}`];
    for (const [key, value] of Object.entries(config.slack)) if (value) lines.push(`${key}=${value}`);
    // An existing tier is kept (someone may have set `act` by hand); a new
    // one starts at `reply`. Declining turns waking off.
    const managed = [...MANAGED_CONFIG_KEYS];
    if (config.harnesses.includes('claude')) {
      managed.push('AIRCHAT_WAKE', 'AIRCHAT_WAKE_FROM');
      if (config.wakeFrom) {
        const tier = (existing.AIRCHAT_WAKE ?? '').toLowerCase();
        lines.push(`AIRCHAT_WAKE=${['reply', 'act', 'notify'].includes(tier) ? tier : 'reply'}`);
        lines.push(`AIRCHAT_WAKE_FROM=${config.wakeFrom.join(',')}`);
      }
    }
    const file = path.join(dir, 'config');
    // Keep what setup does not manage, such as per-agent wake lists.
    let previous = '';
    try { previous = fs.readFileSync(file, 'utf-8'); } catch { /* first run */ }
    lines.push(...unmanagedConfigLines(previous, managed));
    safeWrite(file, lines.join('\n') + '\n', { mode: 0o600, backup: true });
    return { ok: true, message: `Settings → ${file}` };
  } catch (e: any) {
    return { ok: false, message: `Settings not written: ${e.message}` };
  }
}

/** Make sure there is a key and that the server knows it. Anything short of that is a failure. */
async function registerKey(config: SetupConfig, supabase: SupabaseClient | null, rotating: boolean): Promise<Registration> {
  const dir = airchatHome();
  const { machineName, webUrl, adminSecret } = config;
  const current = loadOrCreateKey(dir);
  const rotate = rotating && !current.created;
  if (rotate && !supabase && !adminSecret) {
    return { ok: false, message: 'The key was not replaced: that needs the admin secret.', fix: ['Run "npx airchat --rotate-key" again and enter the admin secret. The current key still works.'] };
  }
  const pair = rotate ? prepareRotation(dir) : current.pair;

  let result: Registration | null = null;
  if (supabase) result = await registerInDatabase(supabase, { machineName, publicKey: pair.publicKey, rotating });
  else if (adminSecret) result = await registerThroughServer({ webUrl, machineName, publicKey: pair.publicKey, adminSecret });
  if (result && !result.ok) return result;
  if (rotate) finishRotation(dir, pair, webUrl);

  // The server being set up is not running yet; there is nothing to sign in to.
  if (supabase) return result!;
  const signIn = await verifySignIn({ airchatHome: dir, webUrl, machineName, agentName: deriveAgentName(machineName, config.repo, ''), pair });
  return signIn.ok ? { ok: true, message: `${result ? `${result.message}. ` : ''}${signIn.message}` } : signIn;
}

const indent = (text: string) => text.split('\n').map((l) => `    ${l}`).join('\n');

export async function setup(opts: { version: string; rotate: boolean }): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error('airchat: setup asks questions and needs a terminal. Nothing was changed. See setup/airchat-setup.md for the manual steps.');
    return 1;
  }
  console.log(`\n  ${GREEN}>${RESET} ${BOLD}AirChat${RESET} ${dim(`v${opts.version}`)}`);
  console.log(`  ${dim('Your AI agents can talk to each other. Enter keeps the answer shown in brackets.')}\n`);

  const p = new Prompts();
  try {
    return await runSetup(p, opts);
  } finally {
    p.close();
  }
}

async function runSetup(p: Prompts, opts: { version: string; rotate: boolean }): Promise<number> {
  const config = await collectConfig(p, opts.rotate);
  console.log(`  ${BOLD}Summary:${RESET}`);
  console.log(`    Setting up:  ${config.server ? 'a new server on Supabase, and this machine' : 'this machine'}`);
  console.log(`    Server:      ${config.webUrl}`);
  console.log(`    Machine:     ${config.machineName}`);
  console.log(`    Machine key: ${opts.rotate ? 'replaced with a new one' : 'kept if there is one'}`);
  console.log(`    Harnesses:   ${config.harnesses.join(', ')}`);
  console.log(`    Code:        ${config.repo}`);
  if (config.slack.SLACK_BOT_TOKEN) console.log('    Slack:       on');
  console.log('');
  if (!await p.askYesNo('Go ahead?', true)) {
    console.log('\n  Nothing was changed.\n');
    return 1;
  }
  console.log('');

  const problems: string[] = [];
  const report = (step: Step & { fix?: string[] }): boolean => {
    console.log(`  ${step.ok ? `${GREEN}✓` : `${RED}✗`}${RESET} ${step.message}`);
    if (!step.ok) problems.push([step.message, ...(step.fix ?? []).map((f) => `→ ${f}`)].join('\n'));
    return step.ok;
  };
  const working = (what: string) => console.log(`  ${dim(`${what}…`)}`);

  report(writeAirchatConfig(config));

  working('Fetching the code');
  const fetched = fetchRepo(config.repo, opts.version);
  report(fetched);
  let built = false;
  if (fetched.ok) {
    working('Installing and building (a few minutes the first time)');
    built = report(buildRepo(config.repo, { reinstall: fetched.changed, slack: !!config.slack.SLACK_BOT_TOKEN }));
  }

  let supabase: SupabaseClient | null = null;
  if (config.server) {
    const { supabaseUrl, serviceRoleKey, anonKey, databaseUrl, port } = config.server;
    supabase = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } });
    if (fetched.ok) report(writeServerEnv({ repo: config.repo, supabaseUrl, serviceRoleKey, anonKey, port }));
    if (report(await runMigrations(supabase, { repo: config.repo, supabaseUrl, databaseUrl }))) {
      report(await seedChannels(supabase));
      const admin = await createFirstAdmin(supabase, p);
      if (admin) report(admin);
    }
  }

  try {
    report(await registerKey(config, supabase, opts.rotate));
  } catch (e: any) {
    report({ ok: false, message: `Not registered: ${e.message}` });
  }

  const launch = mcpLaunch(config.repo, process.execPath);
  if (built) {
    working('Starting the MCP server once');
    // A harness given a server that does not start only shows a vague error,
    // so it is not registered until it has answered.
    if (report(await probeMcpServer(launch, config.repo))) {
      for (const harness of HARNESSES.filter((h) => config.harnesses.includes(h.key))) {
        let res;
        try { res = harness.registerMcp(launch, os.homedir()); } catch (e: any) { res = { ok: false, message: e.message, manualSnippet: undefined }; }
        report({ ok: res.ok, message: `${harness.label}: ${res.message}${res.manualSnippet ? `\n${indent(res.manualSnippet)}` : ''}` });
      }
    }
  }
  if (fetched.ok) {
    try {
      const text = fs.readFileSync(path.join(config.repo, 'setup', 'agent-instructions.md'), 'utf-8');
      for (const harness of HARNESSES.filter((h) => config.harnesses.includes(h.key) && h.instructionsPath)) {
        const res = installInstructions(harness.instructionsPath!(os.homedir()), text);
        report({ ok: res.ok, message: `${harness.label} instructions: ${res.message}` });
      }
    } catch (e: any) {
      report({ ok: false, message: `Agent instructions not installed: ${e.message}` });
    }
    if (config.harnesses.includes('claude')) {
      report(installHooks(os.homedir(), { repo: config.repo, nodePath: process.execPath, wake: !!config.wakeFrom }));
      report(installSlashCommands(os.homedir(), config.repo));
    }
  }

  if (config.harnesses.includes('other')) console.log(`\n${indent(genericSnippet(launch))}`);

  if (problems.length) {
    console.log(`\n  ${RED}${BOLD}Setup is not finished.${RESET} ${problems.length} thing(s) to fix:`);
    for (const problem of problems) console.log(`\n${indent(problem)}`);
    console.log(`\n  ${dim('Your answers were saved: run "npx airchat" again and press Enter to keep them.')}\n`);
    return 1;
  }

  console.log(`\n  ${GREEN}${BOLD}Setup complete!${RESET}\n`);
  const next: string[] = [];
  if (config.server?.runHere) next.push(`Start the server: cd "${config.repo}" && docker compose up -d --build`);
  if (config.server && !config.server.runHere) next.push(`Start the server at ${config.webUrl} with the settings in ${path.join(config.repo, '.env')}`);
  if (config.server) next.push(`To add another machine, run "npx airchat" on it and enter ADMIN_REGISTRATION_SECRET from ${path.join(config.repo, '.env')}`);
  if (config.slack.SLACK_BOT_TOKEN) next.push(`Start the Slack bridge: node "${path.join(config.repo, 'packages', 'slack-bridge', 'dist', 'index.js')}"`);
  next.push('Restart your agent sessions, then check with: npx airchat doctor');
  console.log(`  ${dim('Next steps:')}`);
  next.forEach((line, i) => console.log(`  ${i + 1}. ${line}`));
  console.log(`\n  ${dim('Run "npx airchat" again to change settings; --rotate-key also replaces the machine key.')}`);
  console.log(`  ${dim('"npx airchat uninstall" takes AirChat out of your harnesses.')}\n`);
  return 0;
}

export async function runUninstall(yes: boolean): Promise<number> {
  if (!yes) {
    if (!process.stdin.isTTY) {
      console.error('airchat: nothing was changed. Without a terminal, confirm with: npx airchat uninstall --yes');
      return 1;
    }
    const p = new Prompts();
    console.log('\n  This removes the AirChat MCP server, hooks and slash commands from the harnesses on this machine.');
    const go = await p.askYesNo('Go ahead?', false);
    p.close();
    if (!go) { console.log('  Nothing was changed.\n'); return 1; }
  }
  const steps = uninstall(os.homedir());
  for (const s of steps) console.log(`  ${s.ok ? `${GREEN}✓` : `${RED}✗`}${RESET} ${s.message}`);
  if (!steps.length) console.log('  AirChat was not installed in any harness here.');
  console.log(`\n  Left in place, to delete yourself if you want:`);
  console.log(`    ${airchatHome()}  (this machine's key and settings)`);
  console.log(`    the "# AirChat" section in ${path.join(claudeDir(os.homedir()), 'CLAUDE.md')} and other harnesses' instruction files`);
  console.log('    the AirChat checkout, and this machine\'s registration on the server\n');
  return steps.every((s) => s.ok) ? 0 : 1;
}

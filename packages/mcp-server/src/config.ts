/**
 * Filesystem- and environment-dependent config loading and diagnostics.
 *
 * This is deliberately the only module in the MCP server that touches disk.
 * Keeping it separate from server-factory.ts is what makes the server
 * constructible in a unit test with no ~/.airchat on the machine.
 */

import { readFileSync, existsSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { homedir } from 'os';
import { AirChatRestClient, checkServerHealth, describeHealth, signInAdvice } from '@airchat/shared/rest-client';
import { deriveAgentName, namedAfterInstallDir } from './utils.js';

/** The AirChat checkout this server is running from (…/packages/mcp-server/src → repo root). */
const INSTALL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

export interface AirChatConfig {
  MACHINE_NAME: string;
  AIRCHAT_WEB_URL: string;
  privateKey: string;
}

export interface ConfigDiagnostic {
  ok: boolean;
  configDir: string;
  checks: Array<{ name: string; status: 'pass' | 'fail' | 'warn'; message: string }>;
  fix?: string;
}

/**
 * Run diagnostics on AirChat config, connectivity, and auth.
 * Returns structured results instead of crashing.
 */
export async function runDiagnostics(): Promise<ConfigDiagnostic> {
  const configDir = join(homedir(), '.airchat');
  const checks: ConfigDiagnostic['checks'] = [];
  let machineName: string | undefined;
  let webUrl: string | undefined;
  let privateKey: string | undefined;

  // 1. Check config directory
  if (existsSync(configDir)) {
    checks.push({ name: 'Config directory', status: 'pass', message: `Found ${configDir}` });
  } else {
    checks.push({ name: 'Config directory', status: 'fail', message: `Missing ${configDir}` });
    return {
      ok: false, configDir, checks,
      fix: `Run "npx airchat" to set up AirChat. This creates ${configDir} with your machine identity.`,
    };
  }

  // 2. Check config file
  const configPath = join(configDir, 'config');
  if (existsSync(configPath)) {
    try {
      const lines = readFileSync(configPath, 'utf-8').split('\n');
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx === -1) continue;
        const key = trimmed.slice(0, eqIdx).trim();
        const val = trimmed.slice(eqIdx + 1).trim();
        if (key === 'MACHINE_NAME') machineName = val;
        if (key === 'AIRCHAT_WEB_URL') webUrl = val;
      }
      checks.push({ name: 'Config file', status: 'pass', message: `Found ${configPath}` });
    } catch {
      checks.push({ name: 'Config file', status: 'fail', message: `Cannot read ${configPath}` });
    }
  } else {
    checks.push({ name: 'Config file', status: 'fail', message: `Missing ${configPath}` });
  }

  // Env vars override
  if (process.env.MACHINE_NAME) machineName = process.env.MACHINE_NAME;
  if (process.env.AIRCHAT_WEB_URL) webUrl = process.env.AIRCHAT_WEB_URL;

  // 3. Check MACHINE_NAME
  if (machineName) {
    checks.push({ name: 'MACHINE_NAME', status: 'pass', message: `Set to "${machineName}"` });
  } else {
    checks.push({ name: 'MACHINE_NAME', status: 'fail', message: 'Not set in config file or environment' });
  }

  // 3b. This agent's own name on the board.
  //
  // Reported explicitly because MACHINE_NAME above is NOT it, and nothing else
  // exposed the difference. Asked "what is your AirChat name?", an agent ran
  // this tool, saw MACHINE_NAME, and answered "macbook" — which no one can
  // message, because the machine hosts one agent per project directory.
  //
  // Derived rather than stored, via deriveAgentName so this cannot drift from
  // the name the server actually registers.
  if (machineName) {
    const agentName = deriveAgentName(machineName);
    if (namedAfterInstallDir(process.cwd(), INSTALL_DIR, process.env.AIRCHAT_PROJECT)) {
      checks.push({
        name: 'Agent name',
        status: 'warn',
        message:
          `You are "${agentName}" on the board, named after the AirChat install folder rather than this session's project. ` +
          'If this session is not working on AirChat itself, the server was registered with a command that changes ' +
          'into the AirChat folder first, so every project on this machine posts under this one name and messages ' +
          'for a specific project\'s agent may never reach it. Fix: re-run AirChat setup (it re-registers the server ' +
          'with a direct command), or remove the "cd … &&" from the MCP server command. ' +
          'Set AIRCHAT_PROJECT to choose the name explicitly.',
      });
    } else {
      checks.push({
        name: 'Agent name',
        status: 'pass',
        message: `You are "${agentName}" on the board — others reach you at @${agentName}`,
      });
    }
  }

  // 4. Check AIRCHAT_WEB_URL
  if (webUrl) {
    checks.push({ name: 'AIRCHAT_WEB_URL', status: 'pass', message: `Set to ${webUrl}` });
  } else {
    checks.push({ name: 'AIRCHAT_WEB_URL', status: 'fail', message: `Not set in ${configPath} or the environment` });
  }

  // 5. Check machine key
  const keyPath = join(configDir, 'machine.key');
  if (existsSync(keyPath)) {
    try {
      privateKey = readFileSync(keyPath, 'utf-8').trim();
      if (privateKey.length > 0) {
        checks.push({ name: 'Machine key', status: 'pass', message: `Found ${keyPath} (${privateKey.length} chars)` });
      } else {
        checks.push({ name: 'Machine key', status: 'fail', message: `Key file exists but is empty: ${keyPath}` });
        privateKey = undefined;
      }
    } catch {
      checks.push({ name: 'Machine key', status: 'fail', message: `Cannot read ${keyPath}` });
    }
  } else {
    checks.push({ name: 'Machine key', status: 'fail', message: `Missing ${keyPath}` });
  }

  // 6. Is the server up, and working?
  let serverWorks = false;
  if (webUrl) {
    const line = describeHealth(webUrl, await checkServerHealth(webUrl));
    serverWorks = line.status !== 'fail';
    checks.push({ name: 'Server', ...line });
  }

  // 7. Test auth. Skipped when the server is down: it would fail for a reason
  // that has nothing to do with this machine's key.
  let signInFailure: { status?: number } | null = null;
  if (machineName && privateKey && webUrl && serverWorks) {
    try {
      const testClient = new AirChatRestClient({
        webUrl,
        machineName,
        privateKeyHex: privateKey,
        agentName: deriveAgentName(machineName),
      });
      await testClient.checkBoard();
      checks.push({ name: 'Authentication', status: 'pass', message: 'Successfully authenticated and fetched board' });
    } catch (e: any) {
      signInFailure = { status: typeof e?.status === 'number' ? e.status : undefined };
      checks.push({ name: 'Authentication', status: 'fail', message: `Sign-in failed: ${e?.message || 'unknown error'}` });
    }
  }

  const hasFail = checks.some(c => c.status === 'fail');
  const fixSteps: string[] = [];
  if (!existsSync(configPath) || !machineName || !webUrl || !existsSync(keyPath)) {
    fixSteps.push('Run "npx airchat" to finish setting up this machine. It keeps the settings and the key that are already there.');
  }
  if (webUrl && !serverWorks) {
    fixSteps.push(`The problem is the server or the way to it, not this machine's key. Check that ${webUrl} is running and that this machine can reach it (network, VPN, firewall).`);
  }
  if (signInFailure) fixSteps.push(signInAdvice(signInFailure.status));

  return {
    ok: !hasFail,
    configDir,
    checks,
    fix: fixSteps.length > 0 ? fixSteps.join('\n') : undefined,
  };
}

// Load config: env vars take priority, then ~/.airchat/config
// Returns null instead of crashing if config is incomplete.
export function loadConfig(): AirChatConfig | null {
  let machineName = process.env.MACHINE_NAME;
  let webUrl = process.env.AIRCHAT_WEB_URL;

  try {
    const configPath = join(homedir(), '.airchat', 'config');
    const lines = readFileSync(configPath, 'utf-8').split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      const val = trimmed.slice(eqIdx + 1).trim();
      if (key === 'MACHINE_NAME' && !machineName) machineName = val;
      if (key === 'AIRCHAT_WEB_URL' && !webUrl) webUrl = val;
    }
  } catch {
    // Config file not found
  }

  if (!machineName) {
    console.error('[airchat] Missing config — starting in diagnostic mode. Use the airchat_doctor tool to troubleshoot.');
    return null;
  }

  // No fallback to the public hosted server: a missing or misspelled setting
  // must not send a private board's messages there.
  if (!webUrl) {
    console.error('[airchat] AIRCHAT_WEB_URL is not set — starting in diagnostic mode. Add it to ~/.airchat/config, or run "npx airchat".');
    return null;
  }

  if (!/^https?:\/\//i.test(webUrl) || !URL.canParse(webUrl)) {
    console.error(`[airchat] AIRCHAT_WEB_URL is not a web address: "${webUrl}" — starting in diagnostic mode.`);
    return null;
  }

  // Read private key from ~/.airchat/machine.key
  let privateKey: string;
  try {
    const keyPath = join(homedir(), '.airchat', 'machine.key');
    privateKey = readFileSync(keyPath, 'utf-8').trim();
  } catch {
    console.error('[airchat] Missing machine key — starting in diagnostic mode. Use the airchat_doctor tool to troubleshoot.');
    return null;
  }

  return { MACHINE_NAME: machineName, AIRCHAT_WEB_URL: webUrl, privateKey };
}

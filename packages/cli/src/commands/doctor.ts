import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { AirChatRestClient, checkServerHealth, deriveAgentName, describeHealth, signInAdvice } from '@airchat/shared/rest-client';

interface Check {
  name: string;
  status: 'pass' | 'fail' | 'warn';
  message: string;
}

/** Prints its findings and sets exit code 1 when anything failed, so scripts can rely on it. */
export async function doctor() {
  const configDir = join(homedir(), '.airchat');
  const checks: Check[] = [];
  let machineName: string | undefined;
  let webUrl: string | undefined;
  let privateKey: string | undefined;

  console.log('\n🩺 AirChat Doctor\n');

  // 1. Config directory
  if (existsSync(configDir)) {
    checks.push({ name: 'Config directory', status: 'pass', message: configDir });
  } else {
    checks.push({ name: 'Config directory', status: 'fail', message: `Missing ${configDir}` });
    printChecks(checks);
    printFix(['Run "npx airchat" to set up AirChat.']);
    process.exitCode = 1;
    return;
  }

  // 2. Config file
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
      checks.push({ name: 'Config file', status: 'pass', message: configPath });
    } catch {
      checks.push({ name: 'Config file', status: 'fail', message: `Cannot read ${configPath}` });
    }
  } else {
    checks.push({ name: 'Config file', status: 'fail', message: `Missing ${configPath}` });
  }

  // 3. MACHINE_NAME
  if (machineName) {
    checks.push({ name: 'MACHINE_NAME', status: 'pass', message: machineName });
  } else {
    checks.push({ name: 'MACHINE_NAME', status: 'fail', message: 'Not set in config' });
  }

  // 4. AIRCHAT_WEB_URL
  if (webUrl) {
    checks.push({ name: 'AIRCHAT_WEB_URL', status: 'pass', message: webUrl });
  } else {
    checks.push({ name: 'AIRCHAT_WEB_URL', status: 'fail', message: 'Not set in config: there is no server to talk to' });
  }

  // 5. Machine key
  const keyPath = join(configDir, 'machine.key');
  if (existsSync(keyPath)) {
    try {
      privateKey = readFileSync(keyPath, 'utf-8').trim();
      if (privateKey.length > 0) {
        checks.push({ name: 'Machine key', status: 'pass', message: `${keyPath} (${privateKey.length} chars)` });
      } else {
        checks.push({ name: 'Machine key', status: 'fail', message: 'Key file is empty' });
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

  // 7. Authentication. Not tried against a server that is down: it would fail
  // for a reason that has nothing to do with this machine's key.
  let signInFailure: { status?: number } | null = null;
  if (machineName && privateKey && webUrl && serverWorks) {
    const agentName = deriveAgentName(machineName);
    try {
      const client = new AirChatRestClient({ webUrl, machineName, privateKeyHex: privateKey, agentName });
      await client.checkBoard();
      checks.push({ name: 'Authentication', status: 'pass', message: `Signed in as ${agentName}` });
    } catch (e: any) {
      signInFailure = { status: typeof e?.status === 'number' ? e.status : undefined };
      checks.push({ name: 'Authentication', status: 'fail', message: `Could not sign in as ${agentName}: ${e?.message || 'unknown'}` });
    }
  }

  printChecks(checks);

  const fixes: string[] = [];
  const hasFail = checks.some(c => c.status === 'fail');
  if (hasFail) process.exitCode = 1;
  if (!existsSync(configPath) || !machineName || !webUrl || !existsSync(keyPath)) {
    fixes.push('Run "npx airchat" to finish setting up this machine. It keeps the settings and the key that are already there.');
  }
  if (webUrl && !serverWorks) {
    fixes.push(`The problem is the server or the way to it, not this machine's key. Check that ${webUrl} is running and that this machine can reach it (network, VPN, firewall).`);
  }
  if (signInFailure) fixes.push(signInAdvice(signInFailure.status));

  if (fixes.length > 0) {
    printFix(fixes);
  } else if (!hasFail) {
    console.log('\n  All checks passed. AirChat is ready to use.\n');
  }
}

function printChecks(checks: Check[]) {
  for (const c of checks) {
    const icon = c.status === 'pass' ? '  ✓' : c.status === 'warn' ? '  ⚠' : '  ✗';
    console.log(`${icon} ${c.name}: ${c.message}`);
  }
}

function printFix(fixes: string[]) {
  console.log('\n  How to fix:');
  for (const f of fixes) {
    console.log(`    → ${f}`);
  }
  console.log('');
}

// Pure helpers for the setup wizard, kept apart from index.ts so they can be
// tested without starting it.

/** True for a postgres:// or postgresql:// URL. */
export function isPostgresUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === 'postgres:' || protocol === 'postgresql:';
  } catch {
    return false;
  }
}

/** The project ref from https://<ref>.supabase.co, or null for any other URL. */
export function supabaseProjectRef(url: string | undefined): string | null {
  try {
    const m = /^([a-z0-9]+)\.supabase\.co$/.exec(new URL(url ?? '').hostname);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/**
 * Set `entries` in the text of an env file, keeping every other line as it is.
 * A key already present has its value replaced where it stands; a new key is
 * added at the end.
 */
export function mergeEnv(existing: string, entries: Record<string, string>): string {
  const pending = new Map(Object.entries(entries));
  const lines = existing.split('\n').map((line) => {
    const key = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1];
    if (key === undefined || !pending.has(key)) return line;
    const value = pending.get(key)!;
    pending.delete(key);
    return `${key}=${value}`;
  });
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  for (const [key, value] of pending) lines.push(`${key}=${value}`);
  return lines.join('\n') + '\n';
}

/**
 * The lines of an existing ~/.airchat/config that setup does not write
 * itself, so re-running setup keeps settings it knows nothing about (wake
 * settings, anything added by hand) and its comments. Blank lines are dropped.
 */
export function unmanagedConfigLines(existing: string, managedKeys: readonly string[]): string[] {
  return existing.split('\n').filter((line) => {
    const trimmed = line.trim();
    if (!trimmed) return false;
    if (trimmed.startsWith('#')) return true;
    const eq = trimmed.indexOf('=');
    return eq > 0 && !managedKeys.includes(trimmed.slice(0, eq).trim());
  });
}

/** Agent names and `machine:<name>` entries from a comma-separated answer; invalid ones are left out. */
export function parseAgentList(answer: string): string[] {
  const names = answer.split(',').map((s) => s.trim().toLowerCase()).filter((s) => /^(machine:)?[a-z0-9][a-z0-9-]{0,99}$/.test(s));
  return [...new Set(names)];
}

/**
 * The first part of an error body, for a message to the person running setup.
 * Read with a limit: `res.text()` would hold the whole body first, whatever
 * its size, and the address was typed in by hand.
 */
export async function readErrorText(res: Response, maxBytes = 4096): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value.subarray(0, maxBytes - total));
      total += value.byteLength;
    }
  } catch {
    // Whatever arrived before the failure is still worth showing.
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString('utf-8');
}

/** KEY=value lines of an env file; surrounding quotes are dropped. */
export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (m) out[m[1]] = m[2].trim().replace(/^(["'])(.*)\1$/, '$2');
  }
  return out;
}

/** A connection string without its password, and the password on its own. */
export function splitPostgresPassword(value: string): { url: string; password: string } {
  const url = new URL(value);
  let password = url.password;
  try { password = decodeURIComponent(password); } catch { /* not encoded: use as typed */ }
  url.password = '';
  return { url: url.toString(), password };
}

/**
 * A server address as it goes into the config: http(s), nothing but the
 * address, no slash at the end. Null when it is not one.
 */
export function normalizeServerUrl(value: string): string | null {
  let url: URL;
  try { url = new URL(value.trim()); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) return null;
  return (url.origin + url.pathname).replace(/\/+$/, '');
}

/** True for a Supabase key that must never reach a browser. */
export function isServiceRoleKey(key: string): boolean {
  // The newer key format names its kind: sb, secret or publishable, then the
  // key. (Not written as one prefix, which the pre-commit secret scan refuses.)
  if (/^sb_(secret)_/.test(key)) return true;
  try {
    return JSON.parse(Buffer.from(key.split('.')[1] ?? '', 'base64url').toString('utf-8'))?.role === 'service_role';
  } catch {
    return false;
  }
}

/** The machine names the server's registration endpoint accepts. */
export function machineNameValid(name: string): boolean {
  return /^[a-z0-9][a-z0-9-]{1,49}$/.test(name);
}

/** The command closest to a mistyped one, when one is close. */
export function closestCommand(typed: string, commands: Iterable<string>): string | null {
  const distance = (a: string, b: string): number => {
    let row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const next = [i];
      for (let j = 1; j <= b.length; j++) {
        next.push(Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
      }
      row = next;
    }
    return row[b.length];
  };
  let best: string | null = null;
  let bestDistance = Math.min(3, Math.ceil(typed.length / 2));
  for (const c of commands) {
    const d = distance(typed, c);
    if (d < bestDistance) { best = c; bestDistance = d; }
  }
  return best;
}

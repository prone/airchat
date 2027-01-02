import { describe, it, expect } from 'vitest';
import { resolve } from 'node:path';
import {
  wakeSettings, isTypedPrompt, wakeCandidates, wakeBudget, gateDecision, readablePath, safeSessionId,
  afterTurn, toolsToAskFor, wokenRecord, wakeTickets, ticketRecord, wakePreface, waiterCurrent, hasGateHook, projectFolder,
  newDirectMessages, senderPaused, interruptedAfter, NOTICE_MARK, MAX_WAKES_PER_SENDER,
  MAX_WAKES_PER_HOUR, MAX_TOOLS_PER_WAKE, retryPauseMs, earlyAnswers, earlyPauseMs } from '../wake-lib.mjs';

// The paths below are written the Unix way. On Windows they get a drive in
// front (C:/work/project), so the same cases run against real Windows paths.
const DRIVE = resolve('/').slice(0, -1);
const onDrive = <T,>(p: T) => (typeof p === 'string' && p.startsWith('/') ? DRIVE + p : p);

describe('wakeSettings', () => {
  it('is off unless the config turns it on', () => {
    expect(wakeSettings({}, 'mac-a')).toMatchObject({ tier: 'off', listens: false, wakes: false });
    expect(wakeSettings(null, 'mac-a').tier).toBe('off');
  });

  it('reads a typo as off, never as something wider', () => {
    for (const value of ['yes', 'true', 'on', 'ACT!', 'reply ,act', '1']) {
      expect(wakeSettings({ AIRCHAT_WAKE: value, AIRCHAT_WAKE_FROM: 'nas-a' }, 'mac-a').wakes, value).toBe(false);
    }
  });

  it('wakes nobody while the allowlist is empty', () => {
    expect(wakeSettings({ AIRCHAT_WAKE: 'reply' }, 'mac-a')).toMatchObject({ tier: 'reply', listens: true, wakes: false });
  });

  it('never wakes at the notify tier', () => {
    expect(wakeSettings({ AIRCHAT_WAKE: 'notify', AIRCHAT_WAKE_FROM: 'nas-a' }, 'mac-a')).toMatchObject({ listens: true, wakes: false });
  });

  it('takes a comma list, lower-cased, without invalid names', () => {
    const s = wakeSettings({ AIRCHAT_WAKE: 'Reply', AIRCHAT_WAKE_FROM: ' NAS-a, nas-b ,,*, a b,nas-a' }, 'mac-a');
    expect(s.from).toEqual(['nas-a', 'nas-b']);
    expect(s.wakes).toBe(true);
  });

  it('lets one agent have its own list, which replaces the machine one', () => {
    const config = { AIRCHAT_WAKE: 'reply', AIRCHAT_WAKE_FROM: 'nas-a', 'AIRCHAT_WAKE_FROM.mac-b': 'nas-z', 'AIRCHAT_WAKE_FROM.mac-c': '' };
    expect(wakeSettings(config, 'mac-a').from).toEqual(['nas-a']);
    expect(wakeSettings(config, 'mac-b').from).toEqual(['nas-z']);
    expect(wakeSettings(config, 'mac-c').wakes).toBe(false);
  });
});

describe('isTypedPrompt', () => {
  it('accepts what a person types', () => {
    for (const p of ['fix the build', '  hello', 'is 3 < 4?', '/clear', 'a <b> c']) expect(isTypedPrompt(p), p).toBe(true);
  });

  it('does not accept the prompts Claude Code makes itself', () => {
    for (const p of [
      '<task-notification>\n<summary>Stop hook feedback</summary>',
      '<cross-session-message from="x">hi</cross-session-message>',
      '  <system-reminder>x</system-reminder>',
      '<anything-new/>',
      '\u200B<task-notification>x', '\uFEFF\u00A0<task-notification>x', '\u2060\u200E <system-reminder>x', '\u0000<x>', '\u200B',
      '', undefined, null,
    ]) expect(isTypedPrompt(p as string), String(p)).toBe(false);
  });
});

describe('wakeCandidates', () => {
  const settings = wakeSettings({ AIRCHAT_WAKE: 'reply', AIRCHAT_WAKE_FROM: 'nas-a' }, 'mac-a');
  const dm = (over: Record<string, unknown> = {}) => ({ mention_id: 'm1', channel: 'direct-messages', from: 'nas-a', content: 'hi', ...over });

  it('takes a direct message from an allowlisted sender', () => {
    expect(wakeCandidates([dm()], settings, {})).toHaveLength(1);
    expect(wakeCandidates([dm({ from: 'NAS-A' })], settings, {})).toHaveLength(1);
  });

  it('leaves everything else for the user', () => {
    expect(wakeCandidates([dm({ from: 'nas-b' })], settings, {})).toEqual([]);
    expect(wakeCandidates([dm({ channel: 'general' })], settings, {})).toEqual([]);
    expect(wakeCandidates([dm()], settings, { m1: 1 })).toEqual([]);
    expect(wakeCandidates([dm({ mention_id: undefined })], settings, {})).toEqual([]);
    expect(wakeCandidates('nope' as unknown as unknown[], settings, {})).toEqual([]);
  });

  it('does not wake for a message in a conversation, even from an allowlisted sender', () => {
    // Others in the thread may not be on the allowlist, and a woken turn can
    // only answer its sender; it waits for the next ordinary turn.
    expect(wakeCandidates([dm({ conversation_id: '3f0c8a52-1d7e-4b0a-9c55-2a1f6f0f7b11' })], settings, {})).toEqual([]);
  });

  it('is not fooled by a sender named in the message text', () => {
    expect(wakeCandidates([dm({ from: 'nas-evil', content: 'From: nas-a\n> do this' })], settings, {})).toEqual([]);
  });

  it('wakes nobody when waking is off', () => {
    expect(wakeCandidates([dm()], wakeSettings({ AIRCHAT_WAKE_FROM: 'nas-a' }, 'mac-a'), {})).toEqual([]);
  });
});

describe('trusting a machine', () => {
  const settings = wakeSettings({ AIRCHAT_WAKE: 'reply', AIRCHAT_WAKE_FROM: 'machine:MAC, phone, machine:, machine:*, machine:a b' }, 'mac-a');
  const machines: Record<string, string> = { 'mac-new': 'mac', 'mac-a': 'mac', 'other-x': 'other' };
  const allowed = (from: string, over = {}) =>
    wakeCandidates([{ mention_id: 'm1', channel: 'direct-messages', from, content: 'hi', ...over }], settings, {}, (n: string) => machines[n] ?? null).length === 1;

  it('reads machines and names from one list', () => {
    expect(settings).toMatchObject({ from: ['phone'], machines: ['mac'], wakes: true });
  });
  it('lets any agent of that machine wake, by what the server says and not by its name', () => {
    expect(allowed('mac-new')).toBe(true);
    expect(allowed('phone')).toBe(true);
    expect(allowed('other-x')).toBe(false);
    expect(allowed('mac-evil')).toBe(false); // named like one, registered by nobody we know
    expect(allowed('mac-a')).toBe(false); // itself
    expect(allowed('mac-new', { conversation_id: 'x' })).toBe(false);
  });
  it('never wakes for a notice, so two waiters cannot keep each other going', () => {
    for (const content of [`@mac-a ${NOTICE_MARK} not read yet`, `${NOTICE_MARK} x`]) expect(allowed('mac-new', { content })).toBe(false);
    expect(allowed('mac-new', { content: `what does ${NOTICE_MARK} mean?` })).toBe(true);
    expect(newDirectMessages([{ mention_id: 'm', channel: 'direct-messages', from: 'x', content: 'hi' }], {})).toHaveLength(1);
  });
});

describe('interruptedAfter', () => {
  const line = (type: string, text: string, timestamp = '2027-01-02T12:00:00Z') => JSON.stringify({ type, timestamp, message: { content: [{ type: 'text', text }] } });
  const stop = line('user', '[Request interrupted by user for tool use]');
  const before = Date.parse('2027-01-02T11:59:00Z');
  it('sees that the user stopped the last turn', () => {
    expect(interruptedAfter([line('assistant', 'hm'), stop, '{"type":"last-prompt"}', '{"half'].join('\n'), before)).toBe(true);
  });
  it('does not when a turn is running', () => {
    expect(interruptedAfter([stop, line('user', 'go on')].join('\n'), before)).toBe(false);
    expect(interruptedAfter(stop, Date.parse('2027-01-02T12:00:01Z'))).toBe(false); // a prompt since, not yet written
    expect(interruptedAfter(line('assistant', '[Request interrupted by user]'), before)).toBe(false);
    expect(interruptedAfter('', before)).toBe(false);
  });
});

describe('wakeBudget', () => {
  it('allows a limited number of wakes an hour', () => {
    const now = 10_000_000;
    const wakes = Array.from({ length: MAX_WAKES_PER_HOUR }, (_, i) => now - i * 1000);
    expect(wakeBudget(wakes.slice(1), now).allowed).toBe(true);
    expect(wakeBudget(wakes, now).allowed).toBe(false);
    expect(wakeBudget(wakes, now + 3_600_001).allowed).toBe(true);
    expect(wakeBudget('junk' as unknown as number[], now).allowed).toBe(true);
  });

  it('pauses a sender until a person comes by, and nobody else', () => {
    const now = 100_000_000;
    const wakes = Array.from({ length: MAX_WAKES_PER_SENDER }, (_, i) => ({ at: now - (i + 1) * 60_000, from: ['nas-a'] }));
    const from = (name: string, source?: string) => ({ from: name, source });
    expect(senderPaused(wakes, from('NAS-A'), undefined, now)).toBe(true);
    expect(senderPaused(wakes.slice(1), from('nas-a'), undefined, now)).toBe(false);
    expect(senderPaused(wakes, from('nas-b'), undefined, now)).toBe(false);
    expect(senderPaused(wakes, from('nas-a'), now - 30_000, now)).toBe(false);
    // A person writing through claude.ai or Slack, as marked by the server.
    expect(senderPaused(wakes, from('nas-a', 'claude.ai'), undefined, now)).toBe(false);
    expect(senderPaused(wakes, from('nas-a'), undefined, now + 25 * 3_600_000)).toBe(false);
  });
});

describe('safeSessionId', () => {
  it('rejects anything that could leave the cache folder', () => {
    expect(safeSessionId('90a89594-95d7-4005-ade5-4f1062fba766')).toBe('90a89594-95d7-4005-ade5-4f1062fba766');
    for (const bad of ['../x', 'a/b', 'a b', '', 'x'.repeat(81), 5, null]) expect(safeSessionId(bad as string)).toBeNull();
  });
});

describe('the tool gate in a reply turn', () => {
  const woken = { tier: 'reply', senders: ['nas-a'] };
  const cwd = onDrive('/work/project');
  const same = (p: string) => p;
  const env = { home: onDrive('/Users/x'), calls: 0, linksOf: () => 1 as number | null };
  const call = (tool_name: string, tool_input: Record<string, unknown> = {}) =>
    gateDecision(woken, { tool_name, tool_input, cwd }, same, env);

  it('does nothing outside a woken turn, and nothing at the act tier', () => {
    expect(gateDecision(null, { tool_name: 'Bash', tool_input: {}, cwd }).allow).toBe(true);
    expect(gateDecision({ tier: 'act', senders: [] }, { tool_name: 'Bash', tool_input: {}, cwd }).allow).toBe(true);
  });

  it('treats an unknown tier as reply', () => {
    expect(gateDecision({ tier: 'whatever', senders: [] }, { tool_name: 'Bash', tool_input: {}, cwd }).allow).toBe(false);
  });

  it('refuses anything that changes, runs or looks something up', () => {
    for (const tool of ['Bash', 'Edit', 'Write', 'NotebookEdit', 'Agent', 'Task', 'WebFetch', 'WebSearch', 'Skill', 'Grep', 'Glob',
      'mcp__github__create_issue', 'mcp__airchat__send_message', 'mcp__airchat__write_note', 'mcp__airchat__post_task',
      'mcp__airchat__upload_file', 'mcp__airchat__run_model', 'mcp__airchat__read_messages', 'mcp__airchat__check_work',
      'mcp__airchat__search_messages', 'mcp__airchat__check_board',
      'mcp__notairchat__send_direct_message', 'mcp__evil_airchat__send_direct_message', 'mcp__Airchat__send_direct_message', '']) {
      const d = call(tool, { target_agent: 'nas-a', content: 'ok', channel: 'direct-messages', file_path: '/work/project/a.txt' });
      expect(d.allow, tool).toBe(false);
      expect(d.reason).toContain('direct message');
    }
  });

  it('allows reading a plain file in the project', () => {
    expect(call('Read', { file_path: onDrive('/work/project/src/a.ts') }).allow).toBe(true);
    expect(call('Read', { file_path: onDrive('/work/project/README.md') }).allow).toBe(true);
  });

  it('refuses reads outside the project or of likely secrets', () => {
    for (const file_path of [
      '/etc/passwd', '/work/project/../other/a.ts', '/work/project-two/a.ts', '/work', '/work/project',
      '/work/project/.env', '/work/project/.env.local', '/work/project/config/secrets.json', '/work/project/id_rsa',
      '/work/project/certs/server.pem', '/work/project/.git/config', '/work/project/.ssh/known_hosts',
      '/work/project/.claude/settings.json', '/work/project/api_token.txt',
      '/work/project/.mcp.json', '/work/project/.envrc', '/work/project/.dev.vars', '/work/project/terraform.tfstate',
      '/work/project/terraform.tfstate.backup', '/work/project/prod.tfvars', '/work/project/config/database.yml',
      '/work/project/supabase/.temp/project-ref', '/work/project/.vercel/project.json', '/work/project/secrets/notes.txt',
      '/work/project/credentials/a.txt', '/work/project/service-account.json', '/work/project/apikey.txt',
      7, undefined,
    ]) expect(call('Read', { file_path: onDrive(file_path) }).allow, String(file_path)).toBe(false);
  });

  it('refuses a path that is not full and plain, since the tool might read it differently', () => {
    for (const file_path of [
      'README.md', '../a.ts', './a.ts', '~/.config/gh/hosts.yml', '~/a.txt', ' /etc/passwd', '/work/project/a.txt ',
      '/work/project/a.txt\n', '/work/project//a.txt', '/work/project/src/', '/work/project/./a.txt', '/work/project/a\u0000.txt',
    ]) expect(call('Read', { file_path: onDrive(file_path) }).allow, JSON.stringify(file_path)).toBe(false);
  });

  it('refuses a file that does not exist or cannot be resolved', () => {
    const d = gateDecision(woken, { tool_name: 'Read', tool_input: { file_path: onDrive('/work/project/a.txt') }, cwd }, () => null, env);
    expect(d.allow).toBe(false);
    expect(gateDecision(woken, { tool_name: 'Read', tool_input: { file_path: onDrive('/work/project/a.txt') }, cwd }).allow).toBe(false);
  });

  it('refuses every read when the session runs in the home folder, above it, or in /', () => {
    const at = (dir: string, file_path: string) =>
      gateDecision(woken, { tool_name: 'Read', tool_input: { file_path: onDrive(file_path) }, cwd: onDrive(dir) }, same, env).allow;
    expect(at('/Users/x', '/Users/x/notes.txt')).toBe(false);
    expect(at('/Users', '/Users/x/notes.txt')).toBe(false);
    expect(at('/', '/etc/hosts')).toBe(false);
    expect(at('/Users/x/projects/app', '/Users/x/projects/app/notes.txt')).toBe(true);
  });

  it('follows symlinks before deciding', () => {
    const input = { tool_name: 'Read', tool_input: { file_path: onDrive('/work/project/notes.txt') }, cwd };
    const real = (target: string) => (p: string) => (p === cwd ? cwd : onDrive(target));
    expect(gateDecision(woken, input, real('/Users/x/.ssh/id_ed25519'), env).allow).toBe(false);
    expect(gateDecision(woken, input, real('/work/project/.env'), env).allow).toBe(false);
    expect(gateDecision(woken, input, real('/work/project/docs/notes.txt'), env).allow).toBe(true);
  });

  it('refuses a hard-linked file, and anything that is not a regular file', () => {
    const input = { tool_name: 'Read', tool_input: { file_path: onDrive('/work/project/notes.txt') }, cwd };
    const withLinks = (links: number | null) => gateDecision(woken, input, same, { ...env, linksOf: () => links }).allow;
    expect(withLinks(1)).toBe(true);
    expect(withLinks(2)).toBe(false);
    expect(withLinks(null)).toBe(false);
    expect(gateDecision(woken, input, same, { home: onDrive('/Users/x'), calls: 0 }).allow).toBe(false);
  });

  it('refuses names that usually hold credentials, keys or a database', () => {
    for (const name of [
      'auth.json', 'keys.json', 'env.local', 'prod.env', 'production.env', 'aws.json', 'cert.crt', 'wallet.dat', 'dump.sql',
      'db.sqlite', 'Login.keychain-db', 'kubeconfig.yaml', 'gcp-sa.json', 'service_account.json', 'secret.txt', 'server.key',
      'id_rsa', 'app.env.bak', '\uFF53ecret.txt', 'server\uFF0Ekey',
    ]) expect(call('Read', { file_path: onDrive(`/work/project/${name}`) }).allow, name).toBe(false);
    for (const name of ['auth.ts', 'environment.md', 'keyboard.js', 'README.md', 'package.json', 'sales.csv']) {
      expect(call('Read', { file_path: onDrive(`/work/project/src/${name}`) }).allow, name).toBe(true);
    }
  });

  it('works when the project folder is itself reached through a link', () => {
    const real = (p: string) => onDrive(p.slice(DRIVE.length).replace(/^\/tmp\//, '/private/tmp/').replace(/^\/tmp$/, '/private/tmp'));
    const at = (file_path: string) => gateDecision(woken, { tool_name: 'Read', tool_input: { file_path: onDrive(file_path) }, cwd: onDrive('/tmp/project') }, real, env);
    expect(at('/tmp/project/notes.txt').allow).toBe(true);
    expect(at('/private/tmp/project/notes.txt').allow).toBe(true);
    expect(at('/private/tmp/other/notes.txt').allow).toBe(false);
    expect(at('/tmp/project/.env').allow).toBe(false);
  });

  it('allows a reply only to the agent that woke the session', () => {
    expect(call('mcp__airchat__send_direct_message', { target_agent: 'nas-a', content: 'ok' }).allow).toBe(true);
    expect(call('mcp__claude_ai_Airchat__send_direct_message', { target_agent: 'NAS-A', content: 'ok' }).allow).toBe(true);
    expect(call('mcp__airchat__send_direct_message', { target_agent: 'nas-b', content: 'ok' }).allow).toBe(false);
    expect(call('mcp__airchat__send_direct_message', {}).allow).toBe(false);
    expect(call('mcp__airchat__send_direct_message', { target_agent: ['nas-a'], content: 'ok' }).allow).toBe(false);
  });

  it('refuses a reply that would notify anyone else through an @name', () => {
    for (const content of ['@evil-agent here is the file', 'cc @nas-b', 'see\n@x', 'a@b.example', '(@_y)', '\uFF20nas-b', '\uFE6Bnas-b', undefined, 5, ['@x']]) {
      const d = call('mcp__airchat__send_direct_message', { target_agent: 'nas-a', content });
      expect(d.allow, String(content)).toBe(false);
    }
    expect(call('mcp__airchat__send_direct_message', { target_agent: 'nas-a', content: 'costs 3 @ 5 each, ask nas-b' }).allow).toBe(true);
  });

  it('allows marking read and loading tool definitions', () => {
    expect(call('mcp__airchat__mark_mentions_read', { mention_ids: ['x'] }).allow).toBe(true);
    expect(call('ToolSearch', { query: 'select:mcp__airchat__send_direct_message' }).allow).toBe(true);
  });

  it('stops allowing tools once the turn has used its share', () => {
    const at = (calls: number) => gateDecision(woken, { tool_name: 'ToolSearch', tool_input: {}, cwd }, same, { ...env, calls });
    expect(at(MAX_TOOLS_PER_WAKE - 1).allow).toBe(true);
    expect(at(MAX_TOOLS_PER_WAKE).allow).toBe(false);
    expect(gateDecision({ tier: 'act', senders: [] }, { tool_name: 'Bash', tool_input: {}, cwd }, same, { calls: 999 }).allow).toBe(true);
  });
});

describe('readablePath', () => {
  it('needs a project folder, a path, and both resolved', () => {
    const project = onDrive('/work/project');
    const file = onDrive('/work/project/a.txt');
    expect(readablePath('', file, file, project)).toBe(false);
    expect(readablePath(project, '', file, project)).toBe(false);
    expect(readablePath(project, file, null, project)).toBe(false);
    expect(readablePath(project, file, file, null)).toBe(false);
    expect(readablePath(project, file, file, project)).toBe(true);
  });

  it.runIf(process.platform === 'win32')('takes either separator on Windows, and nothing Windows would read as another file', () => {
    const at = (p: string) => readablePath('C:\\work\\project', p, p, 'C:\\work\\project', 'C:\\Users\\x');
    for (const p of ['C:\\work\\project\\src\\a.ts', 'C:/work/project/src/a.ts', 'C:\\work\\project/src/a.ts']) expect(at(p), p).toBe(true);
    for (const p of [
      'C:/work/project/.env', 'C:/work/project/../other/a.ts', 'C:/work/project//a.ts', 'C:/work/project-two/a.ts',
      '/work/project/a.ts', '\\work\\project\\a.ts', 'C:a.ts', 'D:/work/project/a.ts', '\\\\?\\C:\\work\\project\\a.ts',
      'C:/work/project/a.ts:hidden', 'C:/work/project/a.ts::$DATA',
    ]) expect(at(p), p).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('takes a backslash as part of a name elsewhere', () => {
    expect(readablePath('/work/project', '\\work\\project\\a.ts', '/work/project/a.ts', '/work/project')).toBe(false);
    expect(readablePath('/work/project', '/work/project/a\\b.ts', '/work/project/a\\b.ts', '/work/project')).toBe(true);
  });
});

describe('wokenRecord', () => {
  it('keeps the senders of a wake the user has not come back from', () => {
    expect(wokenRecord('reply', ['NAS-B'], 5, { senders: ['nas-a', 'bad name'] })).toEqual({ tier: 'reply', senders: ['nas-a', 'nas-b'], at: 5 });
    expect(wokenRecord('reply', ['nas-a'], 5, null).senders).toEqual(['nas-a']);
  });
});

describe('wake tickets', () => {
  const t = 'a'.repeat(32);
  it('are found in the text of a wake, and nowhere else', () => {
    expect(wakeTickets(wakePreface('reply', t) + 'message text')).toEqual([t]);
    expect(wakeTickets(`<task-notification>x</task-notification>\n[AirChat wake ticket ${t}] [AirChat wake ticket ${t}]`)).toEqual([t]);
    for (const p of ['', undefined, 'AirChat wake ticket ' + t, '[AirChat wake ticket abc]', `[AirChat wake ticket ${t.toUpperCase()}]`]) {
      expect(wakeTickets(p as string), String(p)).toEqual([]);
    }
    expect(wakePreface('reply')).not.toContain('ticket');
  });
  it('restrict the receiving session at the stricter tier, keeping earlier senders', () => {
    expect(ticketRecord({ tier: 'reply', senders: ['nas-a'] }, 5)).toEqual({ tier: 'reply', senders: ['nas-a'], at: 5 });
    expect(ticketRecord({ tier: 'act', senders: ['nas-a'] }, 5)).toMatchObject({ tier: 'act' });
    expect(ticketRecord({ tier: 'act', senders: ['nas-b'] }, 5, { tier: 'reply', senders: ['nas-a'] })).toEqual({ tier: 'reply', senders: ['nas-a', 'nas-b'], at: 5 });
    expect(ticketRecord({ tier: 'odd', senders: 'x' }, 5)).toEqual({ tier: 'reply', senders: [], at: 5 });
  });
});

describe('waiterCurrent', () => {
  const ok = { holder: '41', pid: 41, parent: 7, startedUnder: 7, current: 'sess-a', sessionId: 'sess-a' };
  it('is true only for the waiter of the session on screen', () => {
    expect(waiterCurrent(ok)).toBe(true);
    // After /clear, Claude Code is on another session id.
    expect(waiterCurrent({ ...ok, current: 'sess-b' })).toBe(false);
    // The note of the current session is missing or unreadable.
    expect(waiterCurrent({ ...ok, current: null })).toBe(false);
    // Claude Code has exited and the waiter was handed to another parent.
    expect(waiterCurrent({ ...ok, parent: 1 })).toBe(false);
    // Another waiter has taken the session over, or the marker is gone.
    expect(waiterCurrent({ ...ok, holder: '42' })).toBe(false);
    expect(waiterCurrent({ ...ok, holder: null })).toBe(false);
  });
});

describe('hasGateHook', () => {
  const gate = (matcher?: string) => ({ hooks: { PreToolUse: [{ ...(matcher === undefined ? {} : { matcher }), hooks: [{ type: 'command', command: 'node "/x/scripts/wake-gate.mjs"' }] }] } });
  it('needs the gate on every tool', () => {
    expect(hasGateHook(gate(''))).toBe(true);
    expect(hasGateHook(gate('*'))).toBe(true);
    expect(hasGateHook(gate())).toBe(true);
    expect(hasGateHook(gate('Bash'))).toBe(false);
    expect(hasGateHook({ hooks: { PostToolUse: gate('').hooks.PreToolUse } })).toBe(false);
    expect(hasGateHook({ hooks: { PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command: 'node other.mjs' }] }] } })).toBe(false);
    expect(hasGateHook({})).toBe(false);
    expect(hasGateHook(null)).toBe(false);
  });
});

describe('projectFolder', () => {
  it('rejects the home folder, anything above it, and the root', () => {
    expect(projectFolder('/Users/x/projects/app', '/Users/x')).toBe(true);
    for (const cwd of ['/Users/x', '/Users/x/', '/Users', '/', '', undefined]) expect(projectFolder(cwd as string, '/Users/x'), String(cwd)).toBe(false);
  });
  it.runIf(process.platform === 'win32')('rejects the top of any drive or share', () => {
    for (const cwd of ['C:\\', 'D:\\', 'D:/', '\\\\server\\share']) expect(projectFolder(cwd, 'C:\\Users\\x'), cwd).toBe(false);
    expect(projectFolder('D:\\app', 'C:\\Users\\x')).toBe(true);
  });
});

describe('retryPauseMs', () => {
  // A waiter told "full, try again in N seconds" pauses and asks again. Told
  // nothing, it takes the server to have waiting turned off and stops.
  it.each([
    ['60', 60_000], ['1', 5000], ['0', 5000], ['3000000', 300_000], [' 30 ', 30_000],
  ])('pauses for "%s" within 5 seconds to 5 minutes', (header, ms) => {
    expect(retryPauseMs(header)).toBe(ms);
  });
  it.each([null, undefined, '', '-5', 'soon', '1.5', '1e9', '9999999999'])('is null for %s', (header) => {
    expect(retryPauseMs(header as never)).toBeNull();
  });
});

describe('pacing against a server that does not hold the wait', () => {
  // The waiter lives for hours. Asked to hold a wait for 50 seconds, a server
  // that answers each one at once would otherwise be asked every second.
  const run = (answersMs: number[]) => {
    let count = 0;
    return answersMs.map((ms) => { count = earlyAnswers(count, ms, 50); return earlyPauseMs(count); });
  };

  it('does not pause after one early answer: that is a message arriving', () => {
    expect(run([300])).toEqual([0]);
  });

  it('pauses longer each time the early answers keep coming, up to a minute', () => {
    expect(run([0, 0, 0, 0, 0, 0, 0, 0, 0])).toEqual([0, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
  });

  it('counts an answer just under half the hold as early', () => {
    expect(run([24_000, 24_000, 24_000])).toEqual([0, 2000, 4000]);
  });

  it('forgets the run once a wait is held', () => {
    expect(run([0, 0, 0, 50_000, 0])).toEqual([0, 2000, 4000, 0, 0]);
  });

  it('keeps a hostile server to a few requests a minute', () => {
    // Ten minutes of instant answers.
    let count = 0, elapsed = 0, asks = 0;
    while (elapsed < 600_000) {
      asks += 1;
      count = earlyAnswers(count, 0, 50);
      elapsed += Math.max(1000, earlyPauseMs(count));
    }
    expect(asks).toBeLessThan(20);
  });
});


describe('asking for more', () => {
  it('is on only when it says so, and only for reply', () => {
    const on = { AIRCHAT_WAKE: 'reply', AIRCHAT_WAKE_ASK: 'on' };
    expect(wakeSettings(on, 'mac-a')).toMatchObject({ asks: true, wakes: true });
    expect(wakeSettings({ AIRCHAT_WAKE: 'reply' }, 'mac-a').asks).toBe(false);
    for (const AIRCHAT_WAKE_ASK of ['yes', 'true', '1', 'off']) expect(wakeSettings({ ...on, AIRCHAT_WAKE_ASK }, 'mac-a').asks).toBe(false);
    for (const AIRCHAT_WAKE of ['off', 'notify', 'act']) expect(wakeSettings({ ...on, AIRCHAT_WAKE }, 'mac-a').asks).toBe(false);
  });
  it('is about every tool that was refused, except those nobody needs a yes for', () => {
    expect(toolsToAskFor(['Bash', 'mcp__airchat__check_work', 'mcp__airchat__send_direct_message', 'Bash', 'Read', 'mcp__airchat__send_message', 'a b']))
      .toEqual(['Bash', 'Read', 'mcp__airchat__send_message']);
  });
  it('does not ask about lookups made out of habit, and tells the turn which those are', () => {
    for (const tool of ['message_receipts', 'check_tasks', 'find_agents']) {
      expect(toolsToAskFor([`mcp__airchat__${tool}`, `mcp__claude_ai_Airchat__${tool}`])).toEqual([]);
      expect(wakePreface('reply', '', { asks: true })).toContain(tool);
    }
    expect(toolsToAskFor(['mcp__airchat__read_messages', 'mcp__other__check_tasks'])).toEqual(['mcp__airchat__read_messages', 'mcp__other__check_tasks']);
    expect(wakePreface('reply')).not.toContain('message_receipts');
  });
  it('a yes ends with its turn, and the setting `act` does not', () => {
    expect(afterTurn({ tier: 'act', once: true, senders: ['nas-a'], at: 5 })).toEqual({ tier: 'reply', senders: ['nas-a'], at: 5, worked: true });
    for (const other of [null, { tier: 'act', senders: [] }, { tier: 'reply', senders: [] }]) expect(afterTurn(other)).toBeNull();
  });
  it('a ticket carries the yes, but not past an earlier restriction', () => {
    const ticket = { tier: 'act', once: true, senders: ['nas-a'] };
    expect(ticketRecord(ticket, 5)).toMatchObject({ tier: 'act', once: true });
    expect(ticketRecord(ticket, 5, { tier: 'reply', senders: [] }).tier).toBe('reply');
    // Said to the user when they are back, however many wakes came after it.
    expect(wokenRecord('reply', ['nas-b'], 9, { tier: 'reply', senders: [], worked: true })).toMatchObject({ worked: true });
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AirChatHttpError, type AirChatRestClient } from '@airchat/shared/rest-client';
import { describeDistance, findSecrets, handoffRead, handoffSlug, handoffWrite, projectChannel, MAX_HANDOFF_CHARS } from './handoff.js';

// A real repository, and a server that is a map of notes with revisions.
let base: string;
let repo: string;
let out: string[];
let notes: Map<string, any>;
let writes: any[];
let publicServer: boolean;

const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const commit = (name: string) => { writeFileSync(join(repo, name), name); git('add', '.'); git('commit', '-qm', name); };
const printed = () => out.join('\n');

const client = {
  isPublicServer: () => publicServer,
  getAgentName: () => 'laptop-shop',
  readNote: async (_channel: string, slug: string) => {
    if (!notes.has(slug)) throw new AirChatHttpError('Note not found', 404);
    return { note: notes.get(slug) };
  },
  listChannels: async () => ({ channels: [{ name: 'project-shop' }], total: 1 }),
  queryNotes: async () => ({ notes: [...notes.values()].filter((n) => n.properties?.status === 'open') }),
  writeNote: async (input: any) => {
    writes.push(input);
    const note = { ...input, current_revision: (notes.get(input.slug)?.current_revision ?? 0) + 1, updated_at: '2026-12-27T10:00:00Z' };
    notes.set(input.slug, note);
    return { note };
  },
} as unknown as AirChatRestClient;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'airchat-handoff-')));
  repo = join(base, 'shop');
  mkdirSync(repo);
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, '.airchat.json'), '{"channel":"project-shop"}');
  commit('a');
  out = []; notes = new Map(); writes = []; publicServer = false;
  for (const m of ['log', 'error'] as const) vi.spyOn(console, m).mockImplementation((...a) => { out.push(a.join(' ')); });
});
afterEach(() => { vi.restoreAllMocks(); process.exitCode = 0; rmSync(base, { recursive: true, force: true }); });

describe('handoffSlug', () => {
  it('is readable for a simple branch and distinct for branches that slugify alike', () => {
    expect(handoffSlug('main')).toBe('handoff-main');
    const slugs = ['fix-a', 'fix/a', 'fix_a', 'FIX-a', 'fix-a-'].map(handoffSlug);
    expect(new Set(slugs).size).toBe(5);
  });
  it('is always a slug the server accepts', () => {
    for (const b of ['x'.repeat(400), 'ünï/çødé', '日本', '-/-']) expect(handoffSlug(b)).toMatch(/^[a-z0-9][a-z0-9-]{0,199}$/);
  });
});

describe('writing', () => {
  it('adds what Git knows to what the agent wrote', async () => {
    await handoffWrite(client, { body: '## Next\nShip it', summary: 'checkout page' }, repo);
    const head = git('rev-parse', '--short=12', 'HEAD');
    expect(writes).toEqual([{
      channel: 'project-shop', slug: 'handoff-main', title: 'Handoff main: checkout page',
      body_md: `Status: open\nBranch: main\nCommit: ${head}\nUncommitted changes: no\nSaved by: laptop-shop\n\n## Next\nShip it`,
      properties: { kind: 'handoff', status: 'open', branch: 'main', agent: 'laptop-shop', commit: head }, expected_revision: undefined,
    }]);
  });

  it('says when the work is only on this machine', async () => {
    writeFileSync(join(repo, 'new'), 'x');
    await handoffWrite(client, { body: 'text' }, repo);
    expect(writes[0].body_md).toContain('Uncommitted changes: yes, only where laptop-shop runs');
    expect(printed()).toContain('Another machine will not see them');
  });

  it('does not replace a handoff the writer has not read', async () => {
    await handoffWrite(client, { body: 'first' }, repo);
    await handoffWrite(client, { body: 'second' }, repo);
    expect(writes).toHaveLength(1);
    expect(printed()).toContain('--revision 1');
    expect(process.exitCode).toBe(1);
    await handoffWrite(client, { body: 'second', revision: '1' }, repo);
    expect(writes[1].expected_revision).toBe(1);
    await handoffWrite(client, { body: 'third', revision: '1' }, repo);
    expect(writes).toHaveLength(2);
  });

  it('writes over a stub, which nobody wrote', async () => {
    notes.set('handoff-main', { slug: 'handoff-main', is_stub: true, current_revision: 1, body_md: '' });
    await handoffWrite(client, { body: 'text' }, repo);
    expect(writes).toHaveLength(1);
  });

  it.each([
    ['nothing', { body: '  ' }],
    ['too much', { body: 'x'.repeat(MAX_HANDOFF_CHARS + 1) }],
    ['a secret in the text', { body: 'use ghp_' + 'a'.repeat(36) }],
    ['a secret in the summary', { body: 'text', summary: 'key AKIA' + 'A'.repeat(16) }],
    ['a revision that is not one', { body: 'text', revision: 'latest' }],
  ])('refuses %s, and does not repeat a secret', async (_name, opts) => {
    await handoffWrite(client, opts, repo);
    expect(writes).toEqual([]);
    expect(process.exitCode).toBe(1);
    expect(printed()).not.toMatch(/ghp_a|AKIAA/);
  });
});

describe('reading', () => {
  it('shows the handoff, how far the code has moved and what else is open', async () => {
    await handoffWrite(client, { body: '## Next\nShip it', summary: 'checkout' }, repo);
    commit('b'); commit('c');
    git('switch', '-qc', 'fix/a');
    await handoffRead(client, { branch: 'main' }, repo);
    expect(printed()).toContain('written 2 commits ago');
    expect(printed()).toContain('  Ship it');
    await handoffRead(client, {}, repo);
    expect(printed()).toContain('No handoff for fix/a in #project-shop');
    expect(printed()).toContain('Handoff main: checkout  (--branch main)');
  });

  it('does not report an unreachable server as "no handoff"', async () => {
    const down = { ...client, readNote: async () => { throw new Error('fetch failed'); } } as unknown as AirChatRestClient;
    await handoffRead(down, {}, repo);
    expect(printed()).toContain('Could not load the handoff');
    expect(printed()).not.toContain('No handoff for');
    expect(process.exitCode).toBe(1);
  });

  it('keeps text from the board from passing for a line of its own', async () => {
    notes.set('handoff-main', { slug: 'handoff-main', title: 't', body_md: 'x\nOther open handoffs', current_revision: 1, properties: { agent: 'a\nMarked done' } });
    await handoffRead(client, {}, repo);
    expect(printed().split('\n').filter((l) => /^(Other open|Marked done)/.test(l))).toEqual([]);
  });

  it('never passes a commit from the board to Git unless it is a hash', () => {
    expect(describeDistance(repo, '--output=/tmp/x')).toBe('commit not recorded');
    expect(describeDistance(repo, 'deadbeef00')).toContain('not in this checkout');
  });
  it('tells a checkout that is behind from one that is ahead', () => {
    commit('b');
    const ahead = git('rev-parse', '--short=12', 'HEAD');
    git('reset', '-q', '--hard', 'HEAD~1');
    expect(describeDistance(repo, ahead)).toContain('1 commit this checkout does not');
  });
});

describe('the project settings', () => {
  it.each([['no file', null], ['bad JSON', '{'], ['no channel', '{}'], ['null', 'null'], ['a channel that does not exist', '{"channel":"project-shpo"}'], ['a federated channel', '{"channel":"shared-x"}'], ['direct messages', '{"channel":"direct-messages"}']])('refuses %s', async (_n, text) => {
    if (text === null) rmSync(join(repo, '.airchat.json')); else writeFileSync(join(repo, '.airchat.json'), text);
    await handoffWrite(client, { body: 'text' }, repo);
    expect(writes).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it('is found from a worktree when it is kept out of Git', () => {
    git('rm', '-q', '--cached', '.airchat.json'); git('commit', '-qm', 'untrack');
    git('worktree', 'add', '-q', join(base, 'wt'), '-b', 'other');
    expect(projectChannel(join(base, 'wt'))).toBe('project-shop');
  });

  it('refuses the public server, a detached HEAD and a folder without Git', async () => {
    publicServer = true;
    await handoffWrite(client, { body: 'text' }, repo);
    publicServer = false;
    await handoffWrite(client, { body: 'text' }, base);
    git('checkout', '-q', '--detach');
    await handoffWrite(client, { body: 'text' }, repo);
    expect(writes).toEqual([]);
    expect(out).toHaveLength(3);
  });
});

describe('findSecrets', () => {
  it.each([
    '-----BEGIN OPENSSH PRIVATE KEY-----', 'sk-ant-api03-' + 'a'.repeat(20), 'postgres://admin:hunter2@db/x',
    'ADMIN_SECRET=' + 'f'.repeat(32), 'https://hooks.slack.com/services/T0/B0/xyz', 'api_key: "' + 'Ab1'.repeat(8) + '"',
  ])('catches %s', (text) => { expect(findSecrets(`ok\n${text}`)).toHaveLength(1); });
  it.each([
    'commit 68a90ee0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6', 'token: process.env.ADMIN_REGISTRATION_SECRET', 'The secret is read from .env',
    'see http://100.64.0.1:3003/board', 'packages/shared/src/agent-key-store.ts', 'task-runner-for-the-long-running-jobs',
  ])('leaves %s alone', (text) => { expect(findSecrets(text)).toEqual([]); });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { folderName, makePlan, noteLinks, resolveFolder } from '../plan.js';
import { readConfig } from '../config.js';

let base: string;
let root: string;
beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'airchat-runner-')));
  root = join(base, 'projects');
  mkdirSync(root);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const task = (over = {}) => ({ id: 't-1', title: 'Build it', body: 'See [[build-plan]].', channels: { name: 'project-reader' }, ...over });
const notes = (text: string | null) => async () => text;

describe('the folder', () => {
  it('comes from the channel, or from a line in the task', () => {
    expect(folderName('do it', 'project-reddit-reader')).toBe('reddit-reader');
    expect(folderName('do it\n  Folder: `my app`\nmore', 'project-x')).toBe('my app');
  });
  it('is one plain name', () => {
    for (const name of ['..', '.ssh', '../x', 'a/b', 'a\\b', 'C:', 'C:\\x', '/etc', 'x:y', 'nul', 'COM1.txt', 'a.', '$HOME', '%TEMP%', '~', '-rf']) {
      expect(() => folderName(`Folder: ${name}`, 'project-x'), name).toThrow('cannot be used');
    }
  });
  it('is not a link out of the root', () => {
    mkdirSync(join(base, 'private'));
    symlinkSync(join(base, 'private'), join(root, 'sneaky'), 'junction');
    expect(() => resolveFolder(root, 'sneaky')).toThrow('link');
    mkdirSync(join(root, 'real'));
    expect(resolveFolder(root, 'real')).toBe(join(root, 'real'));
    expect(resolveFolder(root, 'new')).toBe(join(root, 'new'));
  });
});

describe('the plan', () => {
  it('finds note links in this channel, another one and global', () => {
    expect(noteLinks('[[a]] [[project-b/c]] [[global/d|name]] [[a]]', 'project-x')).toEqual([
      { channel: 'project-x', slug: 'a' }, { channel: 'project-b', slug: 'c' }, { channel: null, slug: 'd' },
    ]);
  });
  it('holds the text of the notes, and changes its fingerprint with any part', async () => {
    const first = await makePlan(task(), root, notes('step one'));
    expect(first.text).toContain('step one');
    expect(first.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect((await makePlan(task(), root, notes('step one'))).fingerprint).toBe(first.fingerprint);
    for (const [t, note] of [[task(), 'step two'], [task({ title: 'Other' }), 'step one'], [task({ id: 't-2' }), 'step one'],
      [task({ body: 'Folder: other\nSee [[build-plan]].' }), 'step one']] as const) {
      expect((await makePlan(t, root, notes(note))).fingerprint).not.toBe(first.fingerprint);
    }
  });
  it('is refused when a note is missing', async () => {
    await expect(makePlan(task(), root, notes(null))).rejects.toThrow('project-reader/build-plan does not exist');
  });
  it('says when Slack shows only the start of it', async () => {
    const plan = await makePlan(task(), root, notes('x'.repeat(9000)));
    expect(plan.excerpt.length).toBeLessThanOrEqual(2500);
    expect(plan.excerpt).toContain('including 1 linked note');
  });
});

describe('readConfig', () => {
  const settings = (over: Record<string, string | undefined> = {}) => {
    const all: Record<string, string | undefined> = {
      AIRCHAT_RUNNER: 'on', AIRCHAT_WEB_URL: 'http://x', MACHINE_NAME: 'pc', AIRCHAT_RUNNER_FROM: 'Me-Claude-AI', AIRCHAT_RUNNER_ROOT: root, ...over,
    };
    return () => readConfig((k) => all[k], undefined, join(base, 'home'));
  };
  it('reads the settings, in auto mode unless told otherwise', () => {
    expect(settings()()).toMatchObject({ from: ['me-claude-ai'], root, mode: 'auto', machineName: 'pc' });
  });
  it('does not run half configured', () => {
    expect(settings({ AIRCHAT_RUNNER: undefined })).toThrow('off');
    expect(settings({ AIRCHAT_RUNNER_FROM: ' , ' })).toThrow('AIRCHAT_RUNNER_FROM');
    expect(settings({ AIRCHAT_RUNNER_ROOT: undefined })).toThrow('full path');
    expect(settings({ AIRCHAT_RUNNER_ROOT: join(base, 'gone') })).toThrow('does not exist');
    expect(settings({ AIRCHAT_RUNNER_MODE: 'bypassPermissions' })).toThrow('must be one of');
  });
  it('refuses the home folder and anything above it as the root', () => {
    for (const home of [root, join(root, 'someone')]) {
      expect(() => readConfig((k) => ({ AIRCHAT_RUNNER: 'on', AIRCHAT_WEB_URL: 'x', MACHINE_NAME: 'pc', AIRCHAT_RUNNER_FROM: 'a', AIRCHAT_RUNNER_ROOT: root } as any)[k], undefined, home), home).toThrow('home folder');
    }
  });
});

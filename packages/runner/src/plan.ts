/**
 * What a task asks for, put together once: its text and the notes it links to,
 * and the folder to work in. The person approves the fingerprint of exactly
 * this, and the session is given exactly this. A note can be edited at any
 * time, so the session is never sent to read the live one.
 */
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface RunnerTask {
  id: string;
  title: string;
  body: string | null;
  created_by?: string;
  capability_tags?: string[];
  channels?: { name: string } | null;
}

export interface Plan { text: string; folder: string; fingerprint: string; excerpt: string }

export type ReadNote = (channel: string | null, slug: string) => Promise<string | null>;

const MAX_NOTES = 5;
const MAX_PLAN = 200_000;
const MAX_EXCERPT = 2400;
/** One plain folder name. No separators, no leading dot, nothing Windows reads as a device or stream. */
const FOLDER_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}$/;
const DEVICE_RE = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

/**
 * Text as a person sees it: without characters that show nothing or reorder
 * what is shown. What is approved in Slack and what the session reads both come
 * from this, so nothing can be in the plan that could not be seen.
 */
export function visible(text: string): string {
  return text.replace(/\r\n?/g, '\n')
    .replace(/[\p{Cf}\p{Cs}\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\uffa0\ufe00-\ufe0e]|[\u{e0000}-\u{e0fff}]/gu, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, ' ');
}

/** At most `max` characters that a database takes: no NUL, and no half of an emoji left by the cut. */
export function cut(text: string, max: number): string {
  const short = text.length <= max ? text : `${text.slice(0, max - 1)}…`;
  return short.replaceAll('\0', '').replace(/\p{Cs}/gu, '');
}

/** The [[slug]] and [[channel/slug]] links in a text, each once. */
export function noteLinks(text: string, ownChannel: string): { channel: string | null; slug: string }[] {
  const found = new Map<string, { channel: string | null; slug: string }>();
  for (const [, target] of text.matchAll(/\[\[([a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)?)(?:\|[^\]]*)?\]\]/gi)) {
    const parts = target.toLowerCase().split('/');
    const slug = parts.pop()!;
    const scope = parts[0] ?? ownChannel;
    found.set(`${scope}/${slug}`, { channel: scope === 'global' ? null : scope, slug });
  }
  return [...found.values()];
}

/** The folder name: a "Folder: name" line in the task, or the channel without "project-". */
export function folderName(body: string, channel: string): string {
  const line = /^\s*folder:[ \t]*(.+?)\s*$/im.exec(body);
  const name = (line ? line[1].replace(/^[`"']|[`"']$/g, '') : channel.replace(/^project-/, '')).trim();
  if (!FOLDER_RE.test(name) || /[ .]$/.test(name) || DEVICE_RE.test(name)) {
    throw new Error(`"${name.slice(0, 80)}" cannot be used as a folder: give one plain name, on a line such as "Folder: my-project"`);
  }
  return name;
}

/** The folder itself. An existing one must really be in the root, not a link out of it. */
export function resolveFolder(root: string, name: string): string {
  const folder = join(root, name);
  if (!existsSync(folder)) return folder;
  const real = realpathSync.native(folder);
  if (dirname(real) !== root) throw new Error(`The folder "${name}" is a link to a place outside ${root}`);
  return real;
}

export async function makePlan(task: RunnerTask, root: string, readNote: ReadNote): Promise<Plan> {
  const channel = task.channels?.name ?? '';
  const body = visible(task.body ?? '');
  const folder = resolveFolder(root, folderName(body, channel));
  const links = noteLinks(body, channel);
  if (links.length > MAX_NOTES) throw new Error(`The task links to ${links.length} notes; at most ${MAX_NOTES} are read`);

  const parts = [`# ${task.title}`, body || '(The task has no further text.)'];
  for (const { channel: scope, slug } of links) {
    const label = `${scope ?? 'global'}/${slug}`;
    const note = await readNote(scope, slug);
    // Starting on half a plan is worse than not starting.
    if (note === null) throw new Error(`The linked note ${label} does not exist. (Anything written as [[name]] is read as a link to a note.)`);
    parts.push(`---\n\nNote ${label}, as it was when this plan was approved:\n\n${visible(note)}`);
  }
  const text = parts.join('\n\n') + '\n';
  if (text.length > MAX_PLAN) throw new Error(`The plan is too long (${text.length} characters, at most ${MAX_PLAN})`);

  const fingerprint = createHash('sha256').update(JSON.stringify([task.id, task.title, folder, text])).digest('hex');
  const shown = text.slice(text.indexOf('\n\n') + 2);
  const size = `${text.length.toLocaleString('en-US')} characters${links.length ? `, including ${links.length} linked note${links.length > 1 ? 's' : ''}` : ''}`;
  const excerpt = shown.length <= MAX_EXCERPT ? shown : `${cut(shown, MAX_EXCERPT - 80)}\n\n(This is the start. The whole plan is ${size}.)`;
  return { text, folder, fingerprint, excerpt };
}

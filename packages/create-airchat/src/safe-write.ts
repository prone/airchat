import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

/** The suffix of the copy kept of a file setup changed. */
export const BACKUP_SUFFIX = '.airchat-bak';

/**
 * Write a file that belongs to the user or to another program.
 *
 *   - Nothing is written when the text is already what it should be.
 *   - With `backup`, the previous version is kept beside it first.
 *   - The new text goes to a temporary file that then replaces the old one,
 *     so an interruption never leaves half a settings file.
 *   - A symbolic link (dotfiles kept in a repository) stays a link: the file
 *     it points to is replaced.
 *
 * `mode` forces the permissions; without it an existing file keeps its own.
 * Returns whether the file changed.
 */
export function safeWrite(filePath: string, text: string, opts: { mode?: number; backup?: boolean } = {}): boolean {
  let target = filePath;
  try { target = fs.realpathSync(filePath); } catch { /* new file */ }

  let previous: string | null = null;
  let mode = opts.mode;
  try {
    previous = fs.readFileSync(target, 'utf-8');
    mode ??= fs.statSync(target).mode & 0o777;
  } catch (e: any) {
    if (e?.code !== 'ENOENT') throw e;
  }
  if (previous === text) {
    if (opts.mode !== undefined) fs.chmodSync(target, opts.mode);
    return false;
  }

  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (previous !== null && opts.backup) {
    fs.copyFileSync(target, target + BACKUP_SUFFIX);
    if (mode !== undefined) fs.chmodSync(target + BACKUP_SUFFIX, mode);
  }
  const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode: mode ?? 0o644, flag: 'wx' });
    if (mode !== undefined) fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  return true;
}

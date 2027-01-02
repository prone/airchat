/**
 * One runner per user. Two would share one state file, and both could act on
 * the same task.
 *
 * It is a local socket (a named pipe on Windows) and not a file with a process
 * number: the system closes it when the runner ends, however that happens.
 */
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { connect, createServer, type Server } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

const codeOf = (e: unknown) => (e as NodeJS.ErrnoException)?.code;

export function addressFor(home = homedir(), windows = process.platform === 'win32'): string {
  if (!windows) return join(home, '.airchat', 'runner.sock');
  return `\\\\.\\pipe\\airchat-runner-${createHash('sha256').update(home.toLowerCase()).digest('hex').slice(0, 16)}`;
}

function listen(address: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.destroy());
    server.once('error', reject);
    server.listen(address, () => { server.off('error', reject); resolve(server); });
  });
}

function answers(address: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = connect(address);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', (e) => (['ECONNREFUSED', 'ENOENT'].includes(codeOf(e) ?? '') ? resolve(false) : reject(e)));
  });
}

/** Holds the place for as long as this process lives. Null when another runner has it. */
export async function takePlace(address = addressFor()): Promise<Server | null> {
  try { return await listen(address); } catch (e) {
    if (codeOf(e) !== 'EADDRINUSE') throw e;
  }
  // On macOS and Linux the socket's file outlives a runner that was killed.
  if (address.startsWith('\\\\.\\pipe\\') || await answers(address)) return null;
  rmSync(address, { force: true });
  try { return await listen(address); } catch (e) {
    if (codeOf(e) === 'EADDRINUSE') return null;
    throw e;
  }
}

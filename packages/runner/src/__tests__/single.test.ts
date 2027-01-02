import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { addressFor, takePlace } from '../single.js';

let home: string;
const held: Server[] = [];
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'ac-')); mkdirSync(join(home, '.airchat')); });
afterEach(async () => {
  for (const server of held.splice(0)) await new Promise((r) => server.close(r));
  rmSync(home, { recursive: true, force: true });
});
const take = async () => { const server = await takePlace(addressFor(home)); if (server) held.push(server); return server !== null; };

it('lets one runner in, and the next one when that has stopped', async () => {
  expect(await take()).toBe(true);
  expect(await take()).toBe(false);
  await new Promise((r) => held.pop()!.close(r));
  expect(await take()).toBe(true);
});

it('is free again after a runner was killed', async () => {
  const child = spawn(process.execPath, ['-e', 'require("net").createServer().listen(process.argv[1], () => console.log("up"))', addressFor(home)]);
  await once(child.stdout, 'data');
  expect(await take()).toBe(false);
  child.kill('SIGKILL');
  await once(child, 'exit');
  expect(await take()).toBe(true);
});

it('is separate for each user', () => {
  expect(addressFor('C:\\Users\\a', true)).not.toBe(addressFor('C:\\Users\\b', true));
  expect(addressFor('/home/a', false)).toBe(join('/home/a', '.airchat', 'runner.sock'));
});

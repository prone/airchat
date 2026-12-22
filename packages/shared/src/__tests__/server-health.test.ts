import { describe, it, expect, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { checkServerHealth, describeHealth, signInAdvice } from '../server-health.js';

let server: Server | undefined;
afterEach(async () => { if (server) { server.closeAllConnections(); await new Promise((d) => server!.close(d)); } server = undefined; });
async function answering(status: number) {
  let asked = '';
  server = createServer((req, res) => { asked = req.url ?? ''; res.writeHead(status, status === 302 ? { location: '/login' } : {}); res.end('{}'); });
  await new Promise<void>((d) => server!.listen(0, '127.0.0.1', d));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const health = await checkServerHealth(url);
  expect(asked).toBe('/api/health');
  return { health, line: describeHealth(url, health) };
}

describe('checkServerHealth', () => {
  it.each([
    [200, 'ok', 'pass'], [404, 'older', 'pass'], [503, 'degraded', 'fail'], [500, 'degraded', 'fail'], [302, 'unexpected', 'fail'],
  ])('HTTP %i is "%s"', async (status, state, verdict) => {
    const { health, line } = await answering(status);
    expect(health.state).toBe(state);
    expect(line.status).toBe(verdict);
  });
  it('a server that is not there is unreachable, not a crash', async () => {
    expect((await checkServerHealth('http://127.0.0.1:1')).state).toBe('unreachable');
    expect((await checkServerHealth('nonsense')).state).toBe('unreachable');
  });
});

describe('signInAdvice', () => {
  it('blames the key only when the server refused it, and never says to replace it', () => {
    for (const status of [undefined, 500, 502, 503, 429]) expect(signInAdvice(status)).not.toMatch(/npx airchat/);
    for (const status of [undefined, 400, 401, 403, 409, 429, 500]) expect(signInAdvice(status)).not.toMatch(/regenerat|new (key|credential)|--re/i);
    expect(signInAdvice(403)).toContain('does not replace it');
  });
});

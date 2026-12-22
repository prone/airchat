import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetchPeerUrl } from '../url-validation';

/**
 * fetchPeerUrl against a server that is really listening, reached by name.
 *
 * url-validation.test.ts replaces node:http, so it could not see that Node
 * asks the lookup hook for a list of addresses and rejects a single one: every
 * request to a peer with a hostname failed with ERR_INVALID_IP_ADDRESS.
 */

let server: http.Server;
let port = 0;

beforeAll(async () => {
  vi.stubEnv('ALLOW_PRIVATE_PEER_ENDPOINTS', 'true');
  server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ host: req.headers.host, url: req.url }));
  });
  // No address: listens on both 127.0.0.1 and ::1, whichever the name gives.
  await new Promise<void>((resolve) => server.listen(0, resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await new Promise((resolve) => server.close(resolve));
});

describe('a peer reached by hostname', () => {
  it('answers', async () => {
    const res = await fetchPeerUrl(`http://localhost:${port}/api/v2/gossip/sync?since=x`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ host: `localhost:${port}`, url: '/api/v2/gossip/sync?since=x' });
  });
});

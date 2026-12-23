import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error plain JavaScript: it runs in a container without a build
import { Watch, checkBackup, checkServer } from '../../deploy/monitor/monitor.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;

describe('Watch', () => {
  it('ignores a short failure, then alerts once and says when it is over', () => {
    const w = new Watch('server down', 5);
    const sent: string[] = [];
    const run = (problem: string | null, minute: number) => {
      const text = w.next(problem, minute * MIN);
      if (text) { sent.push(text); w.sent(problem, minute * MIN); }
    };
    for (let i = 1; i <= 4; i++) run('down', i);
    run(null, 5);
    expect(sent).toEqual([]);
    for (let i = 10; i < 40; i++) run('down', i);
    expect(sent).toHaveLength(1);
    run(null, 40);
    run(null, 41);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain('about 30 min');
  });

  it('tries again when the message could not be sent, and reminds once a day', () => {
    const w = new Watch('backup late', 1);
    expect(w.next('late', 1)).toContain('late');
    expect(w.next('late', 2)).toContain('late');
    w.sent('late', 2);
    expect(w.next('late', 23 * HOUR)).toBeNull();
    expect(w.next('late', 25 * HOUR)).toContain('daily reminder');
  });
});

describe('checkServer', () => {
  let server: http.Server | undefined;
  afterEach(() => { server?.close(); });
  const serve = async (status: number, body: string) => {
    server = http.createServer((_q, s) => { s.writeHead(status).end(body); });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(server!.address() as any).port}`;
  };

  it('tells a healthy server, a lost database, an error and no answer apart', async () => {
    expect(await checkServer(await serve(200, '{"status":"ok","database":"ok"}'))).toBeNull();
    server!.close();
    expect(await checkServer(await serve(503, '{"status":"degraded","database":"unreachable"}'))).toContain('database');
    server!.close();
    expect(await checkServer(await serve(500, 'oops'))).toContain('HTTP 500');
    server!.close();
    expect(await checkServer('http://127.0.0.1:1')).toContain('does not answer');
  });
});

describe('checkBackup', () => {
  it('goes by the last good backup, not the last attempt', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'airchat-monitor-')), 'status.json');
    const now = Date.parse('2026-12-24T12:00:00Z');
    expect(checkBackup(file, now)).toContain('cannot be read');
    fs.writeFileSync(file, JSON.stringify({ ok: true, last_good_at: '2026-12-24T11:00:00Z' }));
    expect(checkBackup(file, now)).toBeNull();
    fs.writeFileSync(file, JSON.stringify({ ok: false, finished_at: '2026-12-24T11:00:00Z', last_good_at: '2026-12-22T12:00:00Z' }));
    expect(checkBackup(file, now)).toContain('48 hours');
    fs.writeFileSync(file, JSON.stringify({ ok: false, last_good_at: null }));
    expect(checkBackup(file, now)).toContain('no good backup');
  });
});

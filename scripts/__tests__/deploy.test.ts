import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(__dirname, '../..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf-8');
const paths = read('scripts/deploy-paths.txt').trim().split('\n');

describe('the deployed paths', () => {
  it('exist, and hold everything the image is built from', () => {
    for (const p of paths) expect(existsSync(join(ROOT, p)), p).toBe(true);
    const copied = [...read('apps/web/Dockerfile').matchAll(/^COPY (?!--from)(.+)$/gm)]
      .flatMap((m) => m[1].trim().split(/\s+/).slice(0, -1));
    expect(copied.length).toBeGreaterThan(5);
    for (const source of copied) {
      expect(paths.some((p) => source === p || source.startsWith(`${p}/`) || p.startsWith(`${source}/`)), source).toBe(true);
    }
  });
  it('do not include a place for secrets', () => {
    expect(paths.filter((p) => /\.env/.test(p) || p === 'apps/web' || p === '.')).toEqual([]);
  });
  it('env files are kept out of the image at any depth', () => {
    expect(read('.dockerignore').split('\n')).toEqual(expect.arrayContaining(['**/.env', '**/.env.*']));
  });
});

describe.skipIf(process.platform === 'win32')('deploy-unpack.sh', () => {
  it('removes files the new version does not have, keeps the server\'s own, and refuses an incomplete copy', () => {
    const base = mkdtempSync(join(tmpdir(), 'airchat deploy-'));
    try {
      const put = (p: string, text: string) => { mkdirSync(dirname(join(base, p)), { recursive: true }); writeFileSync(join(base, p), text); };
      put('live/app/old/route.ts', 'removed upstream');
      put('live/app/page.ts', 'v1');
      put('live/.env', 'SECRET');
      const unpack = () => spawnSync('sh', [join(ROOT, 'scripts/deploy-unpack.sh'), join(base, 'new'), join(base, 'live')], { encoding: 'utf-8' });
      put('new/scripts/deploy-paths.txt', 'app\nlib\n');
      put('new/app/page.ts', 'v2');
      expect(unpack().status).toBe(1); // lib is missing
      expect(existsSync(join(base, 'live/app/old/route.ts'))).toBe(true);
      put('new/lib/a.ts', 'a');
      expect(unpack().status).toBe(0);
      expect(existsSync(join(base, 'live/app/old'))).toBe(false);
      expect(readFileSync(join(base, 'live/app/page.ts'), 'utf-8')).toBe('v2');
      expect(readFileSync(join(base, 'live/.env'), 'utf-8')).toBe('SECRET');
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
  it('deploy.sh is valid bash', () => {
    execFileSync('bash', ['-n', join(ROOT, 'scripts/deploy.sh')]);
  });
});

describe('the workflows this repository publishes with', () => {
  it('pin every action to a commit, and build outside the job that can publish', () => {
    for (const file of ['publish.yml', 'codeql.yml']) {
      for (const [, ref] of read(`.github/workflows/${file}`).matchAll(/uses:\s*\S+@(\S+)/g)) expect(ref, file).toMatch(/^[0-9a-f]{40}$/);
    }
    const [build, publish] = read('.github/workflows/publish.yml').split(/^  publish:$/m);
    expect(build).not.toMatch(/^\s+id-token:/m);
    expect(publish).toMatch(/^\s+id-token: write/m);
    expect(publish).not.toMatch(/npm ci|turbo|checkout/);
  });
});

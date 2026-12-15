import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));

describe('E2E STOP rule — zero allowlist', () => {
  test('predev builds its workspace prerequisites only outside a turbo task', () => {
    const appRoot = join(__dirname, '..', '..');
    const pkg = JSON.parse(readFileSync(join(appRoot, 'package.json'), 'utf-8')) as {
      scripts?: Record<string, string>;
    };
    const predev = pkg.scripts?.predev ?? '';
    expect(
      predev,
      'predev runs turbo directly. The e2e dev servers boot through `pnpm run dev` inside ' +
        "`turbo run test:e2e`, whose dependsOn already built these packages, and the nested build's " +
        'tsdown clean empties their dist while concurrent tasks import it.',
    ).not.toMatch(/\bturbo run\b/);
    expect(predev).toContain('sh scripts/build-prerequisites-unless-turbo.sh');

    const bin = mkdtempSync(join(tmpdir(), 'ok-predev-turbo-'));
    try {
      const calls = join(bin, 'calls');
      writeFileSync(join(bin, 'turbo'), `#!/bin/sh\necho "$*" >> "${calls}"\n`, { mode: 0o755 });
      const { TURBO_HASH: _outer, ...env } = process.env;
      const run = (extra: Record<string, string>) =>
        spawnSync('sh', ['scripts/build-prerequisites-unless-turbo.sh'], {
          cwd: appRoot,
          env: { ...env, ...extra, PATH: `${bin}:${env.PATH ?? ''}` },
          encoding: 'utf-8',
        });
      expect(run({}).status).toBe(0);
      expect(run({ TURBO_HASH: '2d3d8c1cdc9b1f52' }).status).toBe(0);
      expect(readFileSync(calls, 'utf-8').trim().split('\n')).toEqual([
        'run build --filter=@inkeep/openknowledge-local-brain',
      ]);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });
});

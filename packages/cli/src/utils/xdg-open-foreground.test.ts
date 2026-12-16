import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { openCloudAppSignIn } from '../brain/app-sign-in.ts';
import { launchWithXdgOpen } from './open-browser.ts';

function standInXdgOpen(body: string, onTestFinished: (fn: () => void) => void): NodeJS.ProcessEnv {
  const bin = mkdtempSync(join(tmpdir(), 'ok-xdg-open-'));
  onTestFinished(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, 'xdg-open'), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, 'xdg-open'), 0o755);
  return { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` };
}

describe.skipIf(process.platform === 'win32')('launching a link through xdg-open', () => {
  test('returns once the handler starts when xdg-open stays in the foreground', async ({
    onTestFinished,
  }) => {
    const env = standInXdgOpen('exec sleep 20', onTestFinished);
    const started = performance.now();
    await expect(launchWithXdgOpen('openknowledge://open', env)).resolves.toBe(true);
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  test('reports a handler that exits cleanly as opened', async ({ onTestFinished }) => {
    const env = standInXdgOpen('exit 0', onTestFinished);
    await expect(launchWithXdgOpen('openknowledge://open', env)).resolves.toBe(true);
  });

  test('reports a handler that fails as not opened', async ({ onTestFinished }) => {
    const env = standInXdgOpen('exit 4', onTestFinished);
    await expect(launchWithXdgOpen('openknowledge://open', env)).resolves.toBe(false);
  });

  test('app sign-in does not wait on an app xdg-open keeps in the foreground', async ({
    onTestFinished,
  }) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    if (platform === undefined) throw new Error('process.platform has no descriptor');
    onTestFinished(() => {
      Object.defineProperty(process, 'platform', platform);
      vi.unstubAllEnvs();
    });
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
    vi.stubEnv('OK_LOCAL_DEV_PROFILE', undefined);
    const env = standInXdgOpen('exec sleep 20', onTestFinished);
    const started = performance.now();
    await expect(openCloudAppSignIn(env)).resolves.toBe(true);
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});

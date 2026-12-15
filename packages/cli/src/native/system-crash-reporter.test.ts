import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, onTestFinished, test, vi } from 'vitest';
import { adoptSystemCrashReporter } from './system-crash-reporter.ts';

test('an addon that fails to load lets the command carry on and says why on stderr', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ok-crash-reporter-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const missingAddon = pathToFileURL(join(dir, 'absent-addon.mjs')).href;
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  onTestFinished(() => stderr.mockRestore());

  await expect(
    adoptSystemCrashReporter(() => import(/* @vite-ignore */ missingAddon), 'darwin'),
  ).resolves.toBeUndefined();

  expect(stderr).toHaveBeenCalledTimes(1);
  expect(String(stderr.mock.calls[0]?.[0])).toContain('absent-addon.mjs');
});

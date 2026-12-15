import type { ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { PLATFORM_SKIP_REASON, PLATFORM_SUPPORTED, SMOKE_ENABLED } from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
let child: ChildProcess | undefined;

test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1.');
test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
test.skip(!TARGET.exists, TARGET.missingReason);

test.afterAll(() => {
  if (child !== undefined) {
    expect({ exitCode: child.exitCode, signalCode: child.signalCode }).toEqual({
      exitCode: 0,
      signalCode: null,
    });
  }
});

test('the capture fixture requests exit before its process-close backstop', async ({
  captureStderrFor,
}) => {
  const home = mkdtempSync(join(tmpdir(), 'ok-fixture-quit-'));
  const app = await launchDesktopInHome(
    home,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${join(home, 'electron-userdata')}`],
      timeout: 30_000,
    }),
  );
  captureStderrFor(app, { cleanupDirs: [home] });
  child = app.process();
  await app.firstWindow({ timeout: 20_000 });
});

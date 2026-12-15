import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ElectronApplication, JSHandle, Page } from '@playwright/test';
import { openFolderInWindow } from './_helpers/brain-window';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

async function readBackgroundThrottling(app: ElectronApplication, page: Page): Promise<boolean> {
  const winHandle: JSHandle = await app.browserWindow(page);
  return winHandle.evaluate((win: unknown) => {
    const w = win as { webContents: { backgroundThrottling: boolean } };
    return w.webContents.backgroundThrottling;
  });
}

interface ThrottleSignal {
  hasPendingWork: boolean;
}

async function pushSignal(page: Page, signal: ThrottleSignal): Promise<void> {
  await page.evaluate((s) => {
    window.okDesktop?.editor.notifyBackgroundThrottle(s);
  }, signal);
}

async function pushAndExpectThrottling(
  app: ElectronApplication,
  page: Page,
  signal: ThrottleSignal,
  expected: boolean,
  label: string,
): Promise<void> {
  await expect
    .poll(
      async () => {
        await pushSignal(page, signal);
        return readBackgroundThrottling(app, page);
      },
      {
        timeout: 10_000,
        message: `${label}: expected webContents.backgroundThrottling === ${expected} after pushing ${JSON.stringify(signal)}`,
      },
    )
    .toBe(expected);
}

test.describe('background-throttle smoke', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('a window holding unsynced work opts out of Chromium background throttling until it is clean', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const tmpHome = mkdtempSync(join(tmpdir(), 'ok-bg-throttle-home-'));
    const brainDir = mkdtempSync(join(tmpdir(), 'ok-bg-throttle-project-'));
    writeFileSync(join(brainDir, 'start.md'), '# Start\n\nSeed document.\n');

    const app = await launchDesktopInHome(
      tmpHome,
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${userDataDirFor(tmpHome)}`],
        timeout: 30_000,
        env: pickedFoldersEnv(brainDir),
      }),
    );
    captureStderrFor(app, { home: tmpHome, cleanupDirs: [tmpHome, brainDir] });

    const mainWindow = await waitForWindowByMode(app, 'main');
    await openFolderInWindow(mainWindow, brainDir);

    await expect
      .poll(() => readBackgroundThrottling(app, mainWindow), {
        timeout: 10_000,
        message: 'baseline: expected the OS default (backgroundThrottling === true)',
      })
      .toBe(true);

    await pushAndExpectThrottling(app, mainWindow, { hasPendingWork: true }, false, 'pending work');

    await pushAndExpectThrottling(app, mainWindow, { hasPendingWork: false }, true, 'work drained');

    await pushAndExpectThrottling(
      app,
      mainWindow,
      { hasPendingWork: true },
      false,
      're-armed pending work',
    );
  });
});

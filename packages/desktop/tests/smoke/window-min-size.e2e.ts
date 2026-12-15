import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { editorWindowMinSize } from '../../src/main/window-min-size.ts';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

const MAIN_MIN_SIZE = editorWindowMinSize(process.platform);

test.describe('BrowserWindow min-size smoke', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test(`a main window enforces its ${MAIN_MIN_SIZE.width}x${MAIN_MIN_SIZE.height} minimum and stays resizable`, async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const tmpHome = mkdtempSync(join(tmpdir(), 'ok-window-min-'));
    const app = await launchDesktopInHome(
      tmpHome,
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${userDataDirFor(tmpHome)}`],
        timeout: 30_000,
        env: { OK_DESKTOP_E2E_SMOKE: '1' },
      }),
    );
    captureStderrFor(app, { home: tmpHome, cleanupDirs: [tmpHome] });

    const main = await waitForWindowByMode(app, 'main');
    const nativeWindow = await app.browserWindow(main);
    const probe = await nativeWindow.evaluate((win: Electron.BrowserWindow) => ({
      minSize: win.getMinimumSize(),
      resizable: win.isResizable(),
    }));

    expect(probe).toEqual({
      minSize: [MAIN_MIN_SIZE.width, MAIN_MIN_SIZE.height],
      resizable: true,
    });
  });
});

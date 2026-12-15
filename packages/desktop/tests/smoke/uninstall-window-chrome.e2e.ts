import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expectCaptureHomeMatchesProcess } from './_helpers/capture-home.test-helper';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

const SMOKE_ENABLED = process.env.OK_DESKTOP_E2E_SMOKE === '1';
const DARWIN = process.platform === 'darwin';

const APP_FONT_FAMILY = 'Inter Variable';

async function findWindowByPath(
  app: import('@playwright/test').ElectronApplication,
  suffix: string,
): Promise<Page> {
  let match: Page | undefined;
  await expect(async () => {
    for (const page of app.windows()) {
      const pathname = await page.evaluate(() => window.location.pathname).catch(() => '');
      if (pathname.endsWith(suffix)) {
        match = page;
        return;
      }
    }
    throw new Error(`no window is at a path ending in ${suffix} yet`);
  }).toPass({ timeout: 20_000 });
  if (!match) throw new Error('unreachable');
  return match;
}

test.describe('uninstall renderer chrome smoke', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!DARWIN, 'The uninstall flow is darwin-only.');
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('loads the app font, the app tokens, and the theme main resolved', async ({
    captureStderrFor,
  }) => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninstall-chrome-'));

    const app = await launchDesktopInHome(
      home,
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${join(home, 'electron-userdata')}`],
        env: { ...process.env, OK_UNINSTALL_UI_PREVIEW: 'renderer' },
        timeout: 30_000,
      }),
    );
    captureStderrFor(app, { cleanupDirs: [home] });
    await expectCaptureHomeMatchesProcess(app);

    await app.firstWindow({ timeout: 20_000 });
    const mainWindow = await waitForWindowByMode(app, 'main');
    const uninstallWindow = await findWindowByPath(app, '/uninstall.html');

    const faceStatuses = await uninstallWindow.evaluate(async (family) => {
      await document.fonts.ready;
      return [...document.fonts]
        .filter((face) => face.family.replace(/["']/g, '') === family)
        .map((face) => face.status);
    }, APP_FONT_FAMILY);
    expect(faceStatuses.length).toBeGreaterThan(0);
    expect(faceStatuses).toContain('loaded');

    const mainWantsDark = await app.evaluate(({ nativeTheme }) => nativeTheme.shouldUseDarkColors);
    const rendererIsDark = await uninstallWindow.evaluate(() =>
      document.documentElement.classList.contains('dark'),
    );
    expect(rendererIsDark).toBe(mainWantsDark);

    await mainWindow.emulateMedia({ colorScheme: mainWantsDark ? 'dark' : 'light' });
    await expect
      .poll(() => mainWindow.evaluate(() => document.documentElement.classList.contains('dark')))
      .toBe(mainWantsDark);
    await mainWindow.evaluate(async () => {
      await Promise.all(
        document.documentElement.getAnimations().map((animation) => animation.finished),
      );
    });

    const readPrimary = (page: Page) =>
      page.evaluate(() => {
        const token = getComputedStyle(document.documentElement)
          .getPropertyValue('--primary')
          .trim();
        const probe = document.createElement('span');
        probe.style.color = 'var(--primary)';
        document.body.appendChild(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return { token, color };
      });
    const uninstallPrimary = await readPrimary(uninstallWindow);
    const editorPrimary = await readPrimary(mainWindow);
    expect(uninstallPrimary.token).not.toBe('');
    expect(editorPrimary.token).not.toBe('');
    expect(uninstallPrimary.color).toBe(editorPrimary.color);

    await expect(uninstallWindow.locator('#root')).not.toBeEmpty();
  });
});

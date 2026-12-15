import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { clickAppMenuItem, focusAppWindow, focusWindowInMain } from './_helpers/app-menu';
import { stopBackgroundHostsBeforeRemoving } from './_helpers/background-host-cleanup';
import { openFolderInWindow } from './_helpers/brain-window';
import {
  desktopLaunchOptions,
  resolveDesktopTarget,
  UNREACHABLE_CLOUD_ORIGIN,
} from './_helpers/launch-desktop';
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
const unregisteredHomes = new Set<string>();

test.describe("This Mac's Home in a signed-out window", () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);
  test.afterEach(async () => {
    const homes = [...unregisteredHomes];
    unregisteredHomes.clear();
    await stopBackgroundHostsBeforeRemoving(homes);
    for (const home of homes) rmSync(home, { recursive: true, force: true });
  });

  test('a signed-out main window opens on Home, offering sign-in and the ways to start a brain or open a file, and its page sends nothing to the Cloud’s origin', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = mkdtempSync(join(tmpdir(), 'ok-this-mac-home-'));
    const app = await launchDesktopInHome(
      home,
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${userDataDirFor(home)}`],
        env: { OK_DESKTOP_E2E_SMOKE: '1' },
      }),
    );
    captureStderrFor(app, { home, cleanupDirs: [home] });
    const pageRequests: URL[] = [];
    app.context().on('request', (request) => {
      pageRequests.push(new URL(request.url()));
    });
    const main = await waitForWindowByMode(app, 'main');

    await expect
      .poll(() => new URL(main.url()).pathname, { timeout: 30_000 })
      .toMatch(/^\/this-device\/?$/);
    const homePage = main.getByRole('main');
    await expect(homePage.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible({
      timeout: 30_000,
    });
    for (const action of [/^New brain/, /^Open folder/, /^Open file/]) {
      await expect(homePage.getByRole('button', { name: action })).toBeVisible();
    }

    await expect
      .poll(() => pageRequests.some((url) => url.pathname.startsWith('/v1/local/')), {
        timeout: 30_000,
        message: 'no request from the page to the local endpoint was seen',
      })
      .toBe(true);
    expect(
      pageRequests
        .filter((url) => url.origin === UNREACHABLE_CLOUD_ORIGIN)
        .map((url) => `${url.origin}${url.pathname}`),
    ).toEqual([]);
  });

  test('Home uses its sidebar and history from the application menu', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-this-mac-menu-')));
    unregisteredHomes.add(home);
    const brainDir = join(home, 'menu-brain');
    mkdirSync(brainDir);
    writeFileSync(join(brainDir, 'start.md'), '# Start\n');
    const app = await launchDesktopInHome(
      home,
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${userDataDirFor(home)}`],
        env: { OK_DESKTOP_E2E_SMOKE: '1', ...pickedFoldersEnv(brainDir) },
      }),
    );
    captureStderrFor(app, { home, cleanupDirs: [home] });
    unregisteredHomes.delete(home);
    const page = await waitForWindowByMode(app, 'main');
    const homeAddress = /\/this-device\/?$/;
    await expect(page).toHaveURL(homeAddress);
    await openFolderInWindow(page, brainDir, storedDocumentPath('start.md'));
    const brainPath = new URL(page.url()).pathname;
    const windowId = await focusAppWindow(app, page);
    const viewMenuState = async () => {
      if ((await app.evaluate(focusWindowInMain, windowId)) !== 'focused') return null;
      return app.evaluate(({ BrowserWindow, Menu }, windowId) => {
        if (BrowserWindow.getFocusedWindow()?.id !== windowId) return null;
        const items = Menu.getApplicationMenu()?.items.find((item) => item.label === 'View')
          ?.submenu?.items;
        return {
          back: items?.find((item) => item.label === 'Back')?.enabled,
          showHiddenFiles: items?.find((item) => item.label === 'Show hidden files')?.enabled,
        };
      }, windowId);
    };

    await expect.poll(viewMenuState).toEqual({ back: true, showHiddenFiles: true });
    await page.getByRole('link', { name: 'Home', exact: true }).click();
    await expect(page).toHaveURL(homeAddress);
    await expect.poll(viewMenuState).toEqual({ back: true, showHiddenFiles: false });

    const sidebar = page.getByRole('button', { name: 'Workspace sidebar', exact: true });
    await expect(sidebar).toHaveAttribute('aria-expanded', 'true');
    await clickAppMenuItem(app, page, { label: 'Hide sidebar', accelerator: null });
    await expect(sidebar).toHaveAttribute('aria-expanded', 'false');
    await clickAppMenuItem(app, page, { label: 'Show sidebar', accelerator: null });
    await expect(sidebar).toHaveAttribute('aria-expanded', 'true');

    const documentTab = page.getByRole('button', { name: 'Close start.md', exact: true });
    await clickAppMenuItem(app, page, { label: 'Back', accelerator: null });
    await expect.poll(() => new URL(page.url()).pathname).toBe(brainPath);
    await expect(documentTab).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(homeAddress);
    await expect(sidebar).toBeVisible();
    await clickAppMenuItem(app, page, { label: 'Forward', accelerator: null });
    await expect.poll(() => new URL(page.url()).pathname).toBe(brainPath);
    await expect(documentTab).toBeVisible();
  });
});

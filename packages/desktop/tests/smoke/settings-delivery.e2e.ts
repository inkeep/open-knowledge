import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_SHELL_ORIGIN } from '@inkeep/openknowledge-core';
import type { ElectronApplication } from '@playwright/test';
import { type AppMenuItemMatch, clickAppMenuItem } from './_helpers/app-menu';
import { CLOUD_VARIANT_BUILD } from './_helpers/app-product';
import { stopBackgroundHostsBeforeRemoving } from './_helpers/background-host-cleanup';
import { CREDENTIAL_SEED_ENV } from './_helpers/desktop-target';
import {
  desktopLaunchOptions,
  NOBODY_SIGNED_IN_SEED,
  resolveDesktopTarget,
  UNREACHABLE_CLOUD_ORIGIN,
} from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { seedMcpConsentComplete } from './_helpers/mcp-consent';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { expect, type SmokeFixtures, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
const SETTINGS_MENU_ITEM = { label: 'Settings…', accelerator: null } satisfies AppMenuItemMatch;
const AGENT_CONNECTIONS_URL = `${APP_SHELL_ORIGIN}/~/account/agent-connections`;
const SPELLING_URL = `${APP_SHELL_ORIGIN}/~/account/spelling`;
const unregisteredHomes = new Set<string>();

async function launchSettingsApp(
  captureStderrFor: SmokeFixtures['captureStderrFor'],
  args: string[] = [],
): Promise<{ app: ElectronApplication; home: string }> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-settings-delivery-')));
  unregisteredHomes.add(home);
  seedMcpConsentComplete(home, TARGET);
  const app = await launchDesktopInHome(
    home,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDirFor(home)}`, ...args],
      env: {
        OK_CLOUD_ORIGIN: UNREACHABLE_CLOUD_ORIGIN,
        [CREDENTIAL_SEED_ENV]: NOBODY_SIGNED_IN_SEED,
        TMPDIR: home,
        TMP: home,
        TEMP: home,
      },
    }),
  );
  captureStderrFor(app, { home, cleanupDirs: [home] });
  unregisteredHomes.delete(home);
  return { app, home };
}

test.describe('Native Settings delivery', () => {
  test.describe.configure({ lock: '-exclusive-' });
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!CLOUD_VARIANT_BUILD, 'Requires a Cloud-channel build.');
  test.skip(!TARGET.exists, TARGET.missingReason);
  test.afterEach(async () => {
    const homes = [...unregisteredHomes];
    unregisteredHomes.clear();
    await stopBackgroundHostsBeforeRemoving(homes);
    for (const home of homes) rmSync(home, { recursive: true, force: true });
  });

  test('a running signed-out main window opens its default Settings page and a named section', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { app } = await launchSettingsApp(captureStderrFor);
    const main = await waitForWindowByMode(app, 'main');
    await expect(
      main.getByRole('main').getByRole('button', { name: 'Sign in', exact: true }),
    ).toBeVisible({ timeout: 30_000 });

    await test.step('Settings in the application menu opens Agent connections', async () => {
      await clickAppMenuItem(app, main, SETTINGS_MENU_ITEM);
      await expect(main).toHaveURL(AGENT_CONNECTIONS_URL, { timeout: 15_000 });
      await expect(
        main.getByRole('heading', { level: 1, name: 'Agent connections', exact: true }),
      ).toBeVisible({ timeout: 15_000 });
    });

    await test.step('a menu command naming Spelling opens Spelling in the same window', async () => {
      await main.evaluate(async () => {
        const bridge = window.okDesktop;
        if (bridge === undefined) throw new Error('This page has no desktop menu bridge');
        await bridge.menu.dispatch({
          kind: 'command',
          command: 'open-settings',
          section: 'spelling',
        });
      });
      await expect(main).toHaveURL(SPELLING_URL, { timeout: 15_000 });
      await expect(
        main.getByRole('heading', { level: 1, name: 'Spelling', exact: true }),
      ).toBeVisible({
        timeout: 15_000,
      });
    });
  });

  test('launching a signed-out app with a Settings link opens Agent connections', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { app } = await launchSettingsApp(captureStderrFor, [
      'openknowledge-cloud://screen?name=settings',
    ]);

    const main = await waitForWindowByMode(app, 'main');
    await expect(main).toHaveURL(AGENT_CONNECTIONS_URL, { timeout: 15_000 });
    await expect(
      main.getByRole('heading', { level: 1, name: 'Agent connections', exact: true }),
    ).toBeVisible({ timeout: 15_000 });
  });

  test('Settings from a focused lone-file window opens Agent connections in the signed-out main window', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { app, home } = await launchSettingsApp(captureStderrFor);
    const main = await waitForWindowByMode(app, 'main');
    await expect(
      main.getByRole('main').getByRole('button', { name: 'Sign in', exact: true }),
    ).toBeVisible({ timeout: 30_000 });

    const file = join(home, 'standalone.md');
    writeFileSync(file, '# Standalone note\n\nOpened on its own.\n');
    await app.evaluate(({ app: electronApp }, path) => {
      electronApp.emit('open-file', { preventDefault() {} }, path);
    }, file);
    const loneFile = await waitForWindowByMode(app, 'lone-file', { capMs: 45_000 });
    const noteHeading = loneFile.getByRole('heading', { name: 'Standalone note', exact: true });
    await expect(noteHeading).toBeVisible({ timeout: 30_000 });
    const noteAddress = loneFile.url();

    await clickAppMenuItem(app, loneFile, SETTINGS_MENU_ITEM);

    await expect(main).toHaveURL(AGENT_CONNECTIONS_URL, { timeout: 15_000 });
    await expect(
      main.getByRole('heading', { level: 1, name: 'Agent connections', exact: true }),
    ).toBeVisible({ timeout: 15_000 });
    await expect(loneFile).toHaveURL(noteAddress);
    await expect(noteHeading).toBeVisible();
  });
});

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { LOCAL_ME_SETTINGS_PATH } from '@inkeep/openknowledge-core/local-api';
import type { AccountSettingsList, SettingsChange } from '@inkeep/openknowledge-core/settings';
import { _electron as electron } from '@playwright/test';
import { openFolderInWindow } from './_helpers/brain-window';
import {
  desktopLaunchOptions,
  NOBODY_SIGNED_IN_SEED,
  resolveDesktopTarget,
  UNREACHABLE_CLOUD_ORIGIN,
} from './_helpers/launch-desktop';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import {
  openAppearanceSettings,
  personalSettingsPath,
  seedPersonalAppearance,
} from './_helpers/personal-settings.test-helper';
import { homeEnv, userDataDirFor } from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

const SMOKE_ENABLED = process.env.OK_DESKTOP_E2E_SMOKE === '1';

function createTestDirs(prefix: string): { tmpHome: string; projectDir: string } {
  return {
    tmpHome: realpathSync.native(mkdtempSync(join(tmpdir(), `${prefix}-home-`))),
    projectDir: realpathSync.native(mkdtempSync(join(tmpdir(), `${prefix}-project-`))),
  };
}

test.describe('personal settings and native appearance smoke', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('cold-launch chrome uses the stored theme and follows changes in Appearance', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const documentPath = `theme-sync-${randomUUID()}`;
    const docPath = storedDocumentPath(`${documentPath}.md`);
    const { tmpHome, projectDir: brainDir } = createTestDirs('ok-theme-sync');
    seedPersonalAppearance(tmpHome, { theme: 'dark' });
    writeFileSync(join(brainDir, docPath), '# Theme settings smoke\n');

    const app = await electron.launch(
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${userDataDirFor(tmpHome)}`],
        env: {
          ...homeEnv(tmpHome),
          ...pickedFoldersEnv(brainDir),
          OK_CLOUD_ORIGIN: UNREACHABLE_CLOUD_ORIGIN,
          OK_CLOUD_TEST_CREDENTIAL_SEED: NOBODY_SIGNED_IN_SEED,
        },
        timeout: 30_000,
      }),
    );
    captureStderrFor(app, { home: tmpHome, cleanupDirs: [tmpHome, brainDir] });
    const editorPage = await waitForWindowByMode(app, 'main');
    expect(await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe('dark');
    await openFolderInWindow(editorPage, brainDir, docPath);
    await expect(editorPage.locator('html')).toHaveClass(/\belectron-mode\b/);
    await expect(editorPage.locator('html')).toHaveClass(/\bdark\b/);
    await openAppearanceSettings(editorPage);

    for (const [label, source] of [
      ['Light', 'light'],
      ['System', 'system'],
      ['Dark', 'dark'],
    ] as const) {
      await editorPage.getByRole('radio', { name: label, exact: true }).click();
      await expect
        .poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource), {
          timeout: 5_000,
          message: `the app never applied the ${source} theme picked in Appearance`,
        })
        .toBe(source);
    }
  });

  test('rapid theme changes in Appearance settle on the final value', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { tmpHome, projectDir: brainDir } = createTestDirs('ok-theme-sync-rapid');
    seedPersonalAppearance(tmpHome, { theme: 'light' });
    const app = await electron.launch(
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${userDataDirFor(tmpHome)}`],
        env: {
          ...homeEnv(tmpHome),
          OK_CLOUD_ORIGIN: UNREACHABLE_CLOUD_ORIGIN,
          OK_CLOUD_TEST_CREDENTIAL_SEED: NOBODY_SIGNED_IN_SEED,
        },
        timeout: 30_000,
      }),
    );
    captureStderrFor(app, { home: tmpHome, cleanupDirs: [tmpHome, brainDir] });
    const page = await waitForWindowByMode(app, 'main');
    await openAppearanceSettings(page);
    await expect(page.getByRole('radio', { name: 'Light', exact: true })).toBeChecked();
    const finalChange = page.waitForResponse(
      (response) => {
        if (
          new URL(response.url()).pathname !== LOCAL_ME_SETTINGS_PATH ||
          response.request().method() !== 'PATCH'
        )
          return false;
        const change: SettingsChange<AccountSettingsList> = response.request().postDataJSON();
        return change.set?.['appearance.theme'] === 'dark';
      },
      { timeout: 5_000 },
    );
    for (const label of ['System', 'Light', 'Dark']) {
      await page.getByRole('radio', { name: label, exact: true }).click();
    }
    expect((await finalChange).ok()).toBe(true);
    await expect
      .poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource), { timeout: 1_000 })
      .toBe('dark');
    await expect(page.getByRole('radio', { name: 'Dark', exact: true })).toBeChecked();
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);
    expect(await (await app.browserWindow(page)).evaluate((win) => win.isVisible())).toBe(true);
  });

  test('signalThemeApplied propagates reducedTransparency to vibrancy material', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const documentPath = `theme-sync-rt-${randomUUID()}`;
    const docPath = storedDocumentPath(`${documentPath}.md`);
    const { tmpHome, projectDir: brainDir } = createTestDirs('ok-theme-sync-rt');
    mkdirSync(join(brainDir, '.openknowledge'), { recursive: true });
    writeFileSync(
      join(brainDir, '.openknowledge', 'config.yml'),
      "content:\n  include: ['**/*.md']\n  exclude: []\n",
    );
    writeFileSync(
      join(brainDir, docPath),
      '# Theme Sync RT\n\nFixture for prefers-reduced-transparency propagation.\n',
    );

    const app = await electron.launch(
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${userDataDirFor(tmpHome)}`],
        env: {
          ...homeEnv(tmpHome),
          ...pickedFoldersEnv(brainDir),
          OK_CLOUD_ORIGIN: UNREACHABLE_CLOUD_ORIGIN,
          OK_CLOUD_TEST_CREDENTIAL_SEED: NOBODY_SIGNED_IN_SEED,
        },
        timeout: 30_000,
      }),
    );
    captureStderrFor(app, { home: tmpHome, cleanupDirs: [tmpHome, brainDir] });

    const editorPage = await waitForWindowByMode(app, 'main');
    await openFolderInWindow(editorPage, brainDir, docPath);

    for (const page of app.windows()) {
      const media = await app.context().newCDPSession(page);
      await media.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-transparency', value: 'no-preference' }],
      });
      expect(
        await page.evaluate(() => {
          const bridge = window.okDesktop;
          if (bridge !== undefined) {
            bridge.signalThemeApplied({ reducedTransparency: false });
          }
          return window.matchMedia('(prefers-reduced-transparency: reduce)').matches;
        }),
      ).toBe(false);
    }

    await app.evaluate(({ BrowserWindow }) => {
      const g = globalThis as unknown as Record<string, unknown>;
      const calls: Array<{ winId: number; material: string | null }> = [];
      g.__okSetVibrancyCalls = calls;
      const windows = BrowserWindow.getAllWindows();
      g.__okSetVibrancyWindowIds = windows.map((win) => win.id);
      for (const win of windows) {
        const original = win.setVibrancy.bind(win);
        win.setVibrancy = (material: Parameters<typeof original>[0]) => {
          const result = original(material);
          calls.push({ winId: win.id, material });
          return result;
        };
      }
    });

    await editorPage.evaluate(() => {
      const bridge = window.okDesktop;
      if (bridge === undefined) throw new Error('the editor theme bridge is missing');
      bridge.signalThemeApplied({ reducedTransparency: true });
      bridge.signalThemeApplied({ reducedTransparency: false });
      bridge.signalThemeApplied({ reducedTransparency: true });
      bridge.signalThemeApplied({ reducedTransparency: false });
    });

    await expect(async () => {
      const observation = await app.evaluate(({ BrowserWindow }) => {
        const g = globalThis as unknown as {
          __okSetVibrancyCalls?: Array<{ winId: number; material: string | null }>;
          __okSetVibrancyWindowIds?: number[];
        };
        const liveWindowIds = new Set(
          BrowserWindow.getAllWindows()
            .filter((win) => !win.isDestroyed())
            .map((win) => win.id),
        );
        return {
          calls: g.__okSetVibrancyCalls ?? [],
          windowIds: (g.__okSetVibrancyWindowIds ?? []).filter((id) => liveWindowIds.has(id)),
        };
      });
      expect(observation.windowIds.length).toBeGreaterThan(0);
      for (const windowId of observation.windowIds) {
        const materials = observation.calls
          .filter((call) => call.winId === windowId)
          .map((call) => call.material);
        expect(materials.slice(-3)).toEqual(['sidebar', null, 'sidebar']);
        expect(materials.slice(-2)).toEqual([null, 'sidebar']);
      }
    }).toPass({ timeout: 2_000 });
  });

  test('a hand edit to this device’s settings sets the theme and menu language with no brain open', async ({
    captureStderrFor,
  }) => {
    const startedAt = performance.now();
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { tmpHome, projectDir: brainDir } = createTestDirs('ok-theme-device-file');
    seedPersonalAppearance(tmpHome, { theme: 'light', language: 'en' });
    const settingsPath = personalSettingsPath(tmpHome);

    const pinned = desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDirFor(tmpHome)}`],
      env: {
        ...homeEnv(tmpHome),
        OK_CLOUD_ORIGIN: UNREACHABLE_CLOUD_ORIGIN,
        OK_CLOUD_TEST_CREDENTIAL_SEED: NOBODY_SIGNED_IN_SEED,
      },
      timeout: 30_000,
    });
    const { OPENKNOWLEDGE_LANG: _pinnedLanguage, ...unpinnedEnv } = pinned.env ?? {};
    const app = await electron.launch({ ...pinned, env: unpinnedEnv });
    captureStderrFor(app, { home: tmpHome, cleanupDirs: [tmpHome, brainDir] });
    const main = await waitForWindowByMode(app, 'main');
    const menuLabels = () =>
      app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.items.map((item) => item.label) ?? []);

    await expect
      .poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource))
      .toBe('light');
    await expect.poll(menuLabels).toContain('File');
    await expect
      .poll(
        () =>
          main.evaluate(
            () => window.okDesktop?.shellWindow?.localEndpoint.current().state ?? 'none',
          ),
        {
          timeout: 30_000,
          message: 'the background host never served this device’s settings to the app',
        },
      )
      .toBe('available');

    const staged = `${settingsPath}.edit`;
    writeFileSync(staged, 'appearance:\n  theme: dark\n  language: fr\n');
    if (process.platform === 'win32') {
      const script = fileURLToPath(
        new URL('./_helpers/replace-settings.windows.py', import.meta.url),
      );
      const testInfo = test.info();
      const timeout =
        testInfo.timeout === 0
          ? sumOfDeclaredBoundsMs({ file: testInfo.file, line: testInfo.line })
          : Math.floor(testInfo.timeout - (performance.now() - startedAt));
      if (timeout <= 0) throw new Error('Test deadline reached before replacing settings');
      const python = process.env.OK_PYTHON ?? 'python.exe';
      execFileSync(python, ['-I', '-S', script, staged, settingsPath], {
        timeout,
        windowsHide: true,
      });
    } else {
      renameSync(staged, settingsPath);
    }

    await expect
      .poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource), { timeout: 5_000 })
      .toBe('dark');
    await expect.poll(menuLabels, { timeout: 5_000 }).toContain('Fichier');

    await main.reload();
    await main.getByRole('heading', { level: 1 }).first().waitFor();
    expect(await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe('dark');
  });
});

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SAVED_THEMES_DIRNAME } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { LOCAL_ME_SETTINGS_PATH } from '@inkeep/openknowledge-core/local-api';
import type { AccountSettingsList, SettingsChange } from '@inkeep/openknowledge-core/settings';
import type { ElectronApplication, Page } from '@playwright/test';
import { _electron as electron } from '@playwright/test';
import { parse } from 'yaml';
import { smokeUserHomeDir } from './_helpers/app-product.ts';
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
import {
  homeEnv,
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

const LIGHT_BACKGROUND = '#f1e2d3';
const DARK_BACKGROUND = '#102030';

function savedThemeYaml(name: string, variant: 'light' | 'dark', background: string): string {
  const foreground = variant === 'light' ? '#201810' : '#e8eef4';
  return `system: "base16"
name: "${name}"
variant: "${variant}"
palette:
  base00: "${background}"
  base01: "${variant === 'light' ? '#e7d5c3' : '#182838'}"
  base02: "${variant === 'light' ? '#d8c2ad' : '#304050'}"
  base03: "#657080"
  base04: "#8b96a6"
  base05: "${foreground}"
  base06: "${foreground}"
  base07: "${foreground}"
  base08: "#d24b4b"
  base09: "#d97931"
  base0A: "#c49a21"
  base0B: "#4d9b53"
  base0C: "#329b9b"
  base0D: "#397bd1"
  base0E: "#8756c5"
  base0F: "#a06445"
`;
}

interface SeededThemeHome {
  tmpHome: string;
  projectDir: string;
}

function seedThemeHome(
  appearance: {
    theme?: 'system' | 'light' | 'dark';
    colorThemeLight: string;
    colorThemeDark: string;
  } = {
    theme: 'system',
    colorThemeLight: 'saved-personal-light',
    colorThemeDark: 'saved-personal-dark',
  },
): SeededThemeHome {
  const tmpHome = mkdtempSync(join(tmpdir(), 'ok-saved-theme-paint-home-'));
  const brainDir = mkdtempSync(join(tmpdir(), 'ok-saved-theme-paint-project-'));
  mkdirSync(join(brainDir, '.openknowledge'), { recursive: true });
  writeFileSync(
    join(brainDir, '.openknowledge', 'config.yml'),
    "content:\n  include: ['**/*.md']\n  exclude: []\n",
  );
  writeFileSync(join(brainDir, 'paint.md'), '# Saved theme paint\n');

  const okDir = smokeUserHomeDir(tmpHome);
  const themesDir = join(okDir, SAVED_THEMES_DIRNAME);
  mkdirSync(themesDir, { recursive: true });
  seedPersonalAppearance(tmpHome, appearance);
  writeFileSync(
    join(themesDir, 'personal-light.yaml'),
    savedThemeYaml('Personal Light', 'light', LIGHT_BACKGROUND),
  );
  writeFileSync(
    join(themesDir, 'personal-dark.yaml'),
    savedThemeYaml('Personal Dark', 'dark', DARK_BACKGROUND),
  );

  return { tmpHome, projectDir: brainDir };
}

async function launchApp(home: SeededThemeHome): Promise<ElectronApplication> {
  return electron.launch(
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDirFor(home.tmpHome)}`],
      env: {
        ...homeEnv(home.tmpHome),
        OK_DESKTOP_E2E_SMOKE: '1',
        ...pickedFoldersEnv(home.projectDir),
        OK_CLOUD_ORIGIN: UNREACHABLE_CLOUD_ORIGIN,
        OK_CLOUD_TEST_CREDENTIAL_SEED: NOBODY_SIGNED_IN_SEED,
      },
      timeout: 30_000,
    }),
  );
}

async function openPaintDocument(app: ElectronApplication, brainDir: string): Promise<Page> {
  const editor = await waitForWindowByMode(app, 'main');
  await openFolderInWindow(editor, brainDir, storedDocumentPath('paint.md'));
  return editor;
}

async function openColorThemes(editor: Page): Promise<void> {
  const trigger = editor.getByRole('button', { name: 'Change color themes' });
  await expect(trigger).toBeVisible({ timeout: 20_000 });
  if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click();
  await expect(editor.getByRole('group', { name: 'Color theme' })).toBeVisible({ timeout: 20_000 });
}

async function readPaintedBackground(page: Page): Promise<{
  themeId: string | null;
  backgroundColor: string;
}> {
  return page.evaluate(() => {
    const probe = document.createElement('div');
    probe.style.backgroundColor = 'var(--background)';
    document.body.appendChild(probe);
    try {
      return {
        themeId: document.documentElement.getAttribute('data-color-theme'),
        backgroundColor: getComputedStyle(probe).backgroundColor,
      };
    } finally {
      probe.remove();
    }
  });
}

test.describe('saved theme paint smoke', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('this device’s saved themes paint in light and dark modes', async ({ captureStderrFor }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = seedThemeHome();
    const app = await launchApp(home);
    captureStderrFor(app, { home: home.tmpHome, cleanupDirs: [home.tmpHome, home.projectDir] });
    const editor = await openPaintDocument(app, home.projectDir);

    await editor.emulateMedia({ colorScheme: 'light' });
    await expect
      .poll(() => readPaintedBackground(editor), { timeout: 10_000 })
      .toEqual({
        themeId: 'saved-personal-light',
        backgroundColor: 'rgb(241, 226, 211)',
      });

    await editor.emulateMedia({ colorScheme: 'dark' });
    await expect
      .poll(() => readPaintedBackground(editor), { timeout: 10_000 })
      .toEqual({
        themeId: 'saved-personal-dark',
        backgroundColor: 'rgb(16, 32, 48)',
      });
  });

  test('palette assignments preserve the system slot and Default restores system appearance', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = seedThemeHome({
      colorThemeLight: 'default',
      colorThemeDark: 'default',
    });
    const { tmpHome } = home;
    const app = await launchApp(home);
    captureStderrFor(app, { home: tmpHome, cleanupDirs: [tmpHome, home.projectDir] });
    const editor = await openPaintDocument(app, home.projectDir);
    await editor.emulateMedia({ colorScheme: null });
    const systemDark = await app.evaluate(({ nativeTheme }) => nativeTheme.shouldUseDarkColors);
    const activeSlot = systemDark ? 'dark' : 'light';
    const inactiveSlot = systemDark ? 'light' : 'dark';
    const paletteName = systemDark ? 'Catppuccin Latte' : 'Dracula';
    const paletteId = systemDark ? 'catppuccin-latte' : 'dracula';
    const inactivePaletteName = systemDark ? 'Dracula' : 'Catppuccin Latte';
    const inactivePaletteId = systemDark ? 'dracula' : 'catppuccin-latte';
    const inactivePreference = systemDark ? 'light' : 'dark';

    await openAppearanceSettings(editor);
    await openColorThemes(editor);
    await editor
      .getByRole('button', { name: `Use ${paletteName} as the ${activeSlot} theme`, exact: true })
      .click();
    await expect
      .poll(() => editor.locator('html').getAttribute('data-color-theme'))
      .toBe(paletteId);
    await expect
      .poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource))
      .toBe('system');
    await expect
      .poll(() => editor.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches))
      .toBe(systemDark);

    await editor
      .getByRole('button', {
        name: `Use ${inactivePaletteName} as the ${inactiveSlot} theme`,
        exact: true,
      })
      .click();
    await expect
      .poll(() => editor.locator('html').getAttribute('data-color-theme'))
      .toBe(paletteId);
    await expect
      .poll(() => editor.locator('html').evaluate((root) => root.classList.contains('dark')))
      .toBe(!systemDark);

    await editor.getByRole('radio', { name: systemDark ? 'Light' : 'Dark', exact: true }).click();
    await expect
      .poll(() => editor.locator('html').getAttribute('data-color-theme'))
      .toBe(inactivePaletteId);
    await expect
      .poll(() => editor.locator('html').evaluate((root) => root.classList.contains('dark')))
      .toBe(systemDark);
    await expect
      .poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource))
      .toBe(inactivePreference);
    const systemSettingsSaved = editor.waitForResponse((response) => {
      const request = response.request();
      if (
        new URL(response.url()).pathname !== LOCAL_ME_SETTINGS_PATH ||
        request.method() !== 'PATCH'
      )
        return false;
      const change: SettingsChange<AccountSettingsList> = request.postDataJSON();
      return change.set?.['appearance.theme'] === 'system';
    });
    await editor.getByRole('radio', { name: 'System', exact: true }).click();
    await expect
      .poll(() => editor.locator('html').getAttribute('data-color-theme'))
      .toBe(paletteId);
    await expect
      .poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource))
      .toBe('system');

    expect((await systemSettingsSaved).ok()).toBe(true);
    await expect
      .poll(() => parse(readFileSync(personalSettingsPath(tmpHome), 'utf8')).appearance.theme)
      .toBe('system');
    await editor.reload();
    await expect
      .poll(() => editor.locator('html').getAttribute('data-color-theme'))
      .toBe(paletteId);
    await expect(
      editor.getByRole('heading', { name: 'Appearance and editing', level: 1 }),
    ).toBeVisible({ timeout: 20_000 });
    await openColorThemes(editor);
    await editor
      .getByRole('button', { name: `Use Default as the ${activeSlot} theme`, exact: true })
      .click();
    await expect(editor.locator('html')).not.toHaveAttribute('data-color-theme');
    await expect
      .poll(() => editor.locator('html').evaluate((root) => root.classList.contains('dark')))
      .toBe(systemDark);
    await expect
      .poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource))
      .toBe('system');
    await editor
      .getByRole('button', { name: `Use Default as the ${inactiveSlot} theme`, exact: true })
      .click();
    for (const [label, preference] of [
      ['Light', 'light'],
      ['Dark', 'dark'],
      ['System', 'system'],
    ] as const) {
      await editor.getByRole('radio', { name: label, exact: true }).click();
      await expect
        .poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource))
        .toBe(preference);
      await expect
        .poll(() => editor.locator('html').evaluate((root) => root.classList.contains('dark')))
        .toBe(preference === 'system' ? systemDark : preference === 'dark');
    }
  });
});

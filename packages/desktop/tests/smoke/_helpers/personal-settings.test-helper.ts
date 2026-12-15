import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { APP_SHELL_ORIGIN } from '@inkeep/openknowledge-core';
import { backgroundHostPaths, thisComputersSettingsFile } from '@inkeep/openknowledge-core/server';
import type { AccountSettingValue } from '@inkeep/openknowledge-core/settings';
import type { Page } from '@playwright/test';
import { stringify } from 'yaml';
import { smokeDesktopProduct } from './app-product';
import { expect } from './smoke-test';

export function personalSettingsPath(home: string): string {
  return thisComputersSettingsFile(backgroundHostPaths(smokeDesktopProduct(), home)).path;
}

export function seedIconSetting(home: string, showIcon: boolean): void {
  const path = personalSettingsPath(home);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, stringify({ background: { showIcon } }));
}

export function seedPersonalAppearance(
  home: string,
  appearance: {
    readonly theme?: AccountSettingValue<'appearance.theme'>;
    readonly language?: AccountSettingValue<'appearance.language'>;
    readonly colorThemeLight?: AccountSettingValue<'appearance.colorThemeLight'>;
    readonly colorThemeDark?: AccountSettingValue<'appearance.colorThemeDark'>;
  },
): void {
  const path = personalSettingsPath(home);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, stringify({ appearance }));
}

export async function openAppearanceSettings(page: Page): Promise<void> {
  await page.goto(`${APP_SHELL_ORIGIN}/~/account`, { timeout: 30_000 });
  await expect(page.getByRole('heading', { name: 'Appearance and editing', level: 1 })).toBeVisible(
    { timeout: 20_000 },
  );
  await expect(page.getByRole('radio', { name: 'System', exact: true })).toBeVisible({
    timeout: 20_000,
  });
}

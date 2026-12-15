import { screen, within } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { ShellAccountSettings } from '@/cloud-web/ShellAccountSettings';
import {
  mountSettingsSection,
  type SettingsSectionHarnessOptions,
} from '@/lib/data/settings-section-harness.test-helper';
import type { SettingChange, SettingValue } from '@/settings/root/setting-names';
import { useSetting } from '@/settings/root/use-setting';
import { colorContrastOf, THEMES } from '../../../tests/foundation/color-contrast.test-helper';
import { settleAnimations } from '../../../tests/foundation/theme-contrast.test-helper';
import { type SettingsChoice, SettingsChoiceFieldBody } from './settings-choice-field';
import {
  boxOf,
  recordSettingsRow,
  savedCheckOf,
  settingsRowOf,
  statesBeforeSavedWindowEnds,
} from './settings-row.test-helper';
import { settingRowWrite, useSavedCheck } from './settings-row-write';
import { SettingsSectionForm } from './settings-section';

const THEME_CHOICES = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
] as const satisfies readonly SettingsChoice[];

function ThemeSegmentsSection() {
  const theme = useSetting('appearance.theme', {
    setting: 'Theme',
    location: 'Preferences',
    open: () => {},
  });
  const write = useSavedCheck(settingRowWrite(theme));
  if (theme.entry === undefined) return null;
  return (
    <SettingsSectionForm
      entry="appearance.themes"
      values={{ theme: theme.value }}
      location="Preferences"
      open={() => {}}
    >
      <SettingsChoiceFieldBody
        name="theme"
        entry="appearance.theme"
        description="Light, dark, or follow the OS."
        choices={THEME_CHOICES}
        write={write}
        viewOnly={!theme.canChange}
        intent={(value): SettingChange<'appearance.theme'> => ({
          kind: 'set',
          value: value as SettingValue<'appearance.theme'>,
        })}
      />
    </SettingsSectionForm>
  );
}

function mountAccountSection(
  Section: typeof ThemeSegmentsSection,
  settings: SettingsSectionHarnessOptions['settings'],
) {
  return mountSettingsSection(
    () => (
      <ShellAccountSettings>
        <Section />
      </ShellAccountSettings>
    ),
    { settings },
  );
}

function successToasts(): string[] {
  return [
    ...document.querySelectorAll(
      '[data-slot="toast-viewport"] [data-slot="notice-card"][data-type="success"]',
    ),
  ].map((toast) => toast.querySelector('[data-slot="notice-title"]')?.textContent ?? '');
}

describe('a settings segmented choice', () => {
  test('a confirmed pick shows a check beside the choices and one toast naming the change, with the choices held in place', async () => {
    const harness = mountAccountSection(ThemeSegmentsSection, { 'appearance.theme': 'light' });
    const group = await screen.findByRole('radiogroup', { name: 'Theme' });
    await document.fonts.ready;
    const row = recordSettingsRow('Theme', () => group);

    await harness.user.click(within(group).getByRole('radio', { name: 'Dark' }));
    await vi.waitFor(() => expect(row.moments.map((moment) => moment.status)).toContain('saved'));
    await vi.waitFor(() => expect(successToasts()).toEqual(['Theme set to Dark']));

    expect(statesBeforeSavedWindowEnds(row.moments)).toEqual([
      { status: 'idle', said: '', wordsVisible: false, check: 'hidden' },
      { status: 'saved', said: '', wordsVisible: false, check: 'shown' },
    ]);
    const [atRest] = row.moments;
    for (const moment of row.moments) expect(moment.control).toEqual(atRest?.control);
    const field = settingsRowOf('Theme');
    const check = field === null ? null : savedCheckOf(field);
    expect(check).not.toBeNull();
    if (check === null) return;
    const checkBox = boxOf(check);
    const groupBox = boxOf(group);
    expect(checkBox.left).toBeGreaterThanOrEqual(groupBox.right);
    expect(checkBox.top).toBeGreaterThanOrEqual(groupBox.top);
    expect(checkBox.bottom).toBeLessThanOrEqual(groupBox.bottom);
  });

  test.each(THEMES)(
    'keeps every option readable at AA contrast in the %s theme, at rest and under the pointer',
    async (theme) => {
      localStorage.setItem('ok-theme-v1', theme);
      const harness = mountAccountSection(ThemeSegmentsSection, { 'appearance.theme': theme });
      const group = await screen.findByRole('radiogroup', { name: 'Theme' });
      await vi.waitFor(() => expect(document.documentElement.classList.contains(theme)).toBe(true));
      const section = screen.getByRole('region', { name: 'Appearance and editing' });
      await settleAnimations();

      const atRest = await colorContrastOf(section);

      expect(atRest.checked).toEqual(
        expect.arrayContaining(['<span>System</span>', '<span>Light</span>', '<span>Dark</span>']),
      );
      expect(atRest.failing).toEqual([]);
      expect(atRest.undetermined).toEqual([]);

      const system = within(group).getByRole('radio', { name: 'System', checked: false });
      await harness.user.hover(system);
      await vi.waitFor(() => expect(system.matches(':hover')).toBe(true));
      await settleAnimations();

      const underPointer = await colorContrastOf(section);

      expect(underPointer.checked).toContain('<span>System</span>');
      expect(underPointer.failing).toEqual([]);
      expect(underPointer.undetermined).toEqual([]);
    },
  );
});

import { screen, within } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { ShellAccountSettings } from '@/cloud-web/ShellAccountSettings';
import { Button } from '@/components/ui/base-button';
import type { SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import {
  mountSettingsSection,
  type SettingsSectionHarness,
} from '@/lib/data/settings-section-harness.test-helper';
import type { SettingChange, SettingValue } from '@/settings/root/setting-names';
import { useSetting } from '@/settings/root/use-setting';
import { SettingsActionGroup, SettingsViewOnlyRow } from './settings-action-row';
import { viewOnlyStatus } from './settings-row';
import {
  boxOf,
  recordSettingsRow,
  rowStatusNodeOf,
  savedCheckOf,
  settingsRowOf,
  statesBeforeSavedWindowEnds,
} from './settings-row.test-helper';
import { settingRowWrite, useSavedCheck } from './settings-row-write';
import { SettingsSectionForm } from './settings-section';
import { SettingsSelectRowBody } from './settings-select-row';

function ThemeSection() {
  const theme = useSetting('appearance.theme', {
    setting: 'Theme',
    location: 'Preferences',
    open: () => {},
  });
  const write = useSavedCheck(settingRowWrite(theme));
  const [viewOnly, setViewOnly] = useState(false);
  if (theme.entry === undefined) return null;
  return (
    <>
      <SettingsSectionForm
        entry="appearance.themes"
        values={{ theme: theme.value }}
        viewOnly={viewOnly}
        location="Preferences"
        open={() => {}}
      >
        <SettingsActionGroup>
          <SettingsSelectRowBody
            name="theme"
            entry="appearance.theme"
            description="Light, dark, or follow the OS."
            options={[
              { value: 'system', label: 'System' },
              { value: 'light', label: 'Light' },
              { value: 'dark', label: 'Dark' },
            ]}
            write={write}
            viewOnly={viewOnly}
            intent={(value): SettingChange<'appearance.theme'> => ({
              kind: 'set',
              value: value as SettingValue<'appearance.theme'>,
            })}
          />
        </SettingsActionGroup>
      </SettingsSectionForm>
      <Button onClick={() => setViewOnly(!viewOnly)}>
        {viewOnly ? 'Restore access' : 'Revoke access'}
      </Button>
    </>
  );
}

function mountTheme(): SettingsSectionHarness {
  return mountSettingsSection(
    () => (
      <ShellAccountSettings>
        <ThemeSection />
      </ShellAccountSettings>
    ),
    { settings: { 'appearance.theme': 'system' } },
  );
}

type LanguagePick = { readonly from: string; readonly to: string };

function LanguageSection({ onPick }: { readonly onPick: (pick: LanguagePick) => void }) {
  const language = useSetting('appearance.language', {
    setting: 'Language',
    location: 'Preferences',
    open: () => {},
  });
  const write = useSavedCheck(settingRowWrite(language));
  const [viewOnly, setViewOnly] = useState(false);
  if (language.entry === undefined) return null;
  return (
    <>
      <SettingsSectionForm
        entry="appearance.languageSection"
        values={{ language: language.value }}
        viewOnly={viewOnly}
        location="Preferences"
        open={() => {}}
      >
        <SettingsActionGroup>
          <SettingsSelectRowBody
            name="language"
            entry="appearance.language"
            options={[
              { value: 'system', label: 'System' },
              { value: 'en', label: 'English', lang: 'en' },
              { value: 'fr', label: 'Français', lang: 'fr' },
              { value: 'ko', label: '한국어', lang: 'ko' },
            ]}
            write={write}
            viewOnly={viewOnly}
            intent={(value): SettingChange<'appearance.language'> => ({
              kind: 'set',
              value: value as SettingValue<'appearance.language'>,
            })}
            onPick={onPick}
          />
        </SettingsActionGroup>
      </SettingsSectionForm>
      <Button onClick={() => setViewOnly(!viewOnly)}>
        {viewOnly ? 'Restore access' : 'Revoke access'}
      </Button>
    </>
  );
}

function mountLanguage(language: string, onPick: (pick: LanguagePick) => void) {
  return mountSettingsSection(
    () => (
      <ShellAccountSettings>
        <LanguageSection onPick={onPick} />
      </ShellAccountSettings>
    ),
    { settings: { 'appearance.language': language } },
  );
}

function languageOf(element: Element | null | undefined): string | null {
  return element?.closest('[lang]')?.getAttribute('lang') ?? null;
}

function themeWrites(fake: SettingsApiFake): unknown[] {
  return fake.requests
    .filter((request) => request.operation === 'me.settings.update')
    .map((request) => request.body);
}

async function storedTheme(fake: SettingsApiFake): Promise<unknown> {
  return (await fake.accountSettings()).settings['appearance.theme'].value;
}

function shownTheme(trigger: HTMLElement): string {
  return trigger.querySelector('[data-slot="select-value"]')?.textContent ?? '';
}

async function themeList(): Promise<HTMLElement> {
  const trigger = await screen.findByRole('combobox', { name: 'Theme' });
  trigger.focus();
  await vi.waitFor(() =>
    expect(screen.getByRole('option', { name: 'Dark', hidden: true })).toBeTruthy(),
  );
  return trigger;
}

describe('a settings select row', () => {
  test('a picked option saves once, its check shows just before the list on the same line, and its description names the list', async () => {
    const h = mountTheme();
    const trigger = await screen.findByRole('combobox', {
      name: 'Theme',
      description: /Light, dark, or follow the OS\./,
    });
    const row = recordSettingsRow('Theme', () => trigger);
    await h.user.click(trigger);
    await h.user.click(await screen.findByRole('option', { name: 'Dark' }));
    await h.settled();
    await vi.waitFor(() => expect(row.moments.map((moment) => moment.status)).toContain('saved'));
    expect(statesBeforeSavedWindowEnds(row.moments).map((moment) => moment.status)).toEqual([
      'idle',
      'saved',
    ]);
    expect(themeWrites(h.fake)).toHaveLength(1);
    expect(await storedTheme(h.fake)).toBe('dark');

    const field = settingsRowOf('Theme');
    const check = field === null ? null : savedCheckOf(field);
    expect(check).not.toBeNull();
    if (check === null) return;
    expect(boxOf(check).right).toBeLessThanOrEqual(boxOf(trigger).left);
    expect(boxOf(check).top).toBeGreaterThanOrEqual(boxOf(trigger).top);
    expect(boxOf(check).bottom).toBeLessThanOrEqual(boxOf(trigger).bottom);
  });

  test('typeahead on the closed list shows the option and sends nothing until Enter, which saves it once', async () => {
    const h = mountTheme();
    const trigger = await themeList();
    await h.user.keyboard('d');
    await vi.waitFor(() => expect(shownTheme(trigger)).toBe('Dark'));
    await h.settled();
    expect(themeWrites(h.fake)).toEqual([]);

    await h.user.keyboard('{Enter}');
    await h.settled();
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(themeWrites(h.fake)).toHaveLength(1);
    expect(await storedTheme(h.fake)).toBe('dark');
  });

  test('typeahead on the closed list saves once when focus leaves the list', async () => {
    const h = mountTheme();
    const trigger = await themeList();
    await h.user.keyboard('l');
    await vi.waitFor(() => expect(shownTheme(trigger)).toBe('Light'));
    await h.user.tab();
    await h.settled();
    expect(themeWrites(h.fake)).toHaveLength(1);
    expect(await storedTheme(h.fake)).toBe('light');
  });

  test('a failed save says Not saved under the list, and the list does not move', async () => {
    const h = mountTheme();
    const trigger = await screen.findByRole('combobox', { name: 'Theme' });
    const before = boxOf(trigger);
    h.fake.failNext('me.settings.update', { status: 503 });
    await h.user.click(trigger);
    await h.user.click(await screen.findByRole('option', { name: 'Dark' }));
    const field = settingsRowOf('Theme');
    const words = field === null ? null : rowStatusNodeOf(field);
    await vi.waitFor(() => {
      expect(words?.textContent).toBe('Not saved');
      expect(shownTheme(trigger)).toBe('System');
    });
    if (field === null || words === null) return;
    expect(boxOf(words).top).toBeGreaterThanOrEqual(boxOf(trigger).bottom);
    expect(boxOf(words).bottom).toBeLessThanOrEqual(boxOf(field).bottom);
    expect(boxOf(trigger).left).toBeCloseTo(before.left, 0);
    expect(boxOf(trigger).top).toBeCloseTo(before.top, 0);
  });

  test('a view-only status under a wider value ends where the value ends', async () => {
    const wide = 'A saved value much wider than its status line';
    mountSettingsSection(() => (
      <SettingsActionGroup>
        <SettingsViewOnlyRow
          entry="filesAndLinks.attachmentFolder"
          value={wide}
          status={viewOnlyStatus('not-saved')}
        />
      </SettingsActionGroup>
    ));
    const row = await screen.findByRole('group', { name: 'Folder' });
    const value = boxOf(within(row).getByText(wide));
    const status = boxOf(within(row).getByText('Not saved'));
    expect(value.right - value.left).toBeGreaterThan(status.right - status.left);
    expect(status.right).toBeCloseTo(value.right, 0);
  });

  test('a row that turns view-only while its list holds focus shows the saved option as text, with no list, and focus moves to the row once', async () => {
    const h = mountTheme();
    const trigger = await screen.findByRole('combobox', { name: 'Theme' });
    const revoke = screen.getByRole('button', { name: 'Revoke access' });
    trigger.focus();
    revoke.click();

    const row = await screen.findByRole('group', { name: 'Theme', description: /^System/ });
    expect(document.activeElement).toBe(row);
    expect(row.tabIndex).toBe(-1);
    expect(within(row).getByText('Light, dark, or follow the OS.')).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();

    await h.user.click(screen.getByRole('button', { name: 'Restore access' }));
    await h.user.click(screen.getByRole('button', { name: 'Revoke access' }));
    expect(await screen.findByRole('group', { name: 'Theme' })).not.toBe(document.activeElement);
    expect(themeWrites(h.fake)).toEqual([]);
  });

  test('each option in its own language carries that language in the list, on the closed list and as view-only text', async () => {
    const h = mountLanguage('fr', () => undefined);
    const trigger = await screen.findByRole('combobox', { name: 'Langue' });
    const shown = trigger.querySelector('[data-slot="select-value"]');
    expect(shown?.textContent).toBe('Français');
    expect(languageOf(shown?.querySelector('span'))).toBe('fr');

    await h.user.click(trigger);
    const korean = await screen.findByRole('option', { name: '한국어' });
    expect(languageOf(within(korean).getByText('한국어'))).toBe('ko');
    const system = screen.getByRole('option', { name: 'System' });
    expect(within(system).getByText('System').getAttribute('lang')).toBeNull();
    await h.user.keyboard('{Escape}');

    await h.user.click(screen.getByRole('button', { name: 'Revoke access' }));
    const row = await screen.findByRole('group', { name: 'Langue', description: /Français/ });
    expect(languageOf(within(row).getByText('Français'))).toBe('fr');
  });

  test('onPick runs once for each pick that sends a save, with the saved and picked values, and not for a typed match left unsent or a pick of the saved value', async () => {
    const picks: LanguagePick[] = [];
    const h = mountLanguage('system', (pick) => picks.push(pick));
    const trigger = await screen.findByRole('combobox', { name: 'Language' });

    await h.user.click(trigger);
    await h.user.click(await screen.findByRole('option', { name: 'Français' }));
    await h.settled();
    expect(picks).toEqual([{ from: 'system', to: 'fr' }]);

    await h.user.click(trigger);
    await h.user.click(await screen.findByRole('option', { name: 'Français' }));
    await h.settled();
    expect(picks).toHaveLength(1);

    trigger.focus();
    await h.user.keyboard('e');
    await vi.waitFor(() =>
      expect(trigger.querySelector('[data-slot="select-value"]')?.textContent).toBe('English'),
    );
    await h.settled();
    expect(picks).toHaveLength(1);

    await h.user.keyboard('{Enter}');
    await h.settled();
    expect(picks).toEqual([
      { from: 'system', to: 'fr' },
      { from: 'fr', to: 'en' },
    ]);
  });
});

import { act, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { ShellAccountSettings } from '@/cloud-web/ShellAccountSettings';
import { Button } from '@/components/ui/base-button';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import type { SettingChange } from '@/settings/root/setting-names';
import { useSetting } from '@/settings/root/use-setting';
import { SettingsActionGroup } from './settings-action-row';
import {
  boxOf,
  recordSettingsRow,
  rowStatusNodeOf,
  savedCheckOf,
  settingsRowOf,
  statesBeforeSavedWindowEnds,
  statesOf,
} from './settings-row.test-helper';
import { settingRowWrite, useSavedCheck } from './settings-row-write';
import { SettingsSectionForm } from './settings-section';
import { SettingsSwitchRowBody } from './settings-switch-row';

function WordWrapSection() {
  const wordWrap = useSetting('editor.wordWrap', {
    setting: 'Word wrap',
    location: 'Preferences',
    open: () => {},
  });
  const write = useSavedCheck(settingRowWrite(wordWrap));
  const [viewOnly, setViewOnly] = useState(false);
  if (wordWrap.entry === undefined) return null;
  return (
    <>
      <SettingsSectionForm
        entry="appearance.editor"
        values={{ wordWrap: wordWrap.value }}
        viewOnly={viewOnly}
        location="Preferences"
        open={() => {}}
      >
        <SettingsActionGroup>
          <SettingsSwitchRowBody
            name="wordWrap"
            entry="appearance.wordWrap"
            description="Wrap long lines in the markdown source editor"
            write={write}
            viewOnly={viewOnly}
            intent={(value): SettingChange<'editor.wordWrap'> => ({ kind: 'set', value })}
          />
        </SettingsActionGroup>
      </SettingsSectionForm>
      <Button onClick={() => setViewOnly(!viewOnly)}>
        {viewOnly ? 'Restore access' : 'Revoke access'}
      </Button>
    </>
  );
}

function mountWordWrap() {
  return mountSettingsSection(
    () => (
      <ShellAccountSettings>
        <WordWrapSection />
      </ShellAccountSettings>
    ),
    { settings: { 'editor.wordWrap': true } },
  );
}

function rowStatus(): string {
  const statuses = [...document.querySelectorAll<HTMLElement>('[data-status]')];
  if (statuses.length !== 1) throw new Error(`expected one row status, found ${statuses.length}`);
  return statuses[0]?.textContent ?? '';
}

function successToasts(): string[] {
  return [
    ...document.querySelectorAll(
      '[data-slot="toast-viewport"] [data-slot="notice-card"][data-type="success"]',
    ),
  ].map((toast) => toast.querySelector('[data-slot="notice-title"]')?.textContent ?? '');
}

describe('a settings switch row', () => {
  test('the switch sits at the end of its row, level with the name, and is named and described by the row text', async () => {
    mountWordWrap();
    const toggle = await screen.findByRole('switch', { name: 'Word wrap' });
    expect(toggle).toHaveAccessibleDescription('Wrap long lines in the markdown source editor.');
    const name = screen.getByText('Word wrap', { selector: '[data-slot="field-label"]' });
    const field = settingsRowOf('Word wrap');
    expect(field).not.toBeNull();
    if (field === null) return;
    expect(boxOf(toggle).left).toBeGreaterThan(boxOf(name).right);
    expect(boxOf(field).right - boxOf(toggle).right).toBeLessThan(24);
  });

  test('clicking the row name flips the switch and saves once', async () => {
    const harness = mountWordWrap();
    const toggle = await screen.findByRole('switch', { name: 'Word wrap' });
    await harness.user.click(
      screen.getByText('Word wrap', { selector: '[data-slot="field-label"]' }),
    );
    await harness.settled();
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(
      harness.fake.requests.filter((request) => request.operation === 'me.settings.update'),
    ).toHaveLength(1);
    expect((await harness.fake.accountSettings()).settings['editor.wordWrap'].value).toBe(false);
  });

  test('a confirmed switch shows its check on the switch’s start side and one toast naming the change, and a refused one says Not saved under the switch, with the switch held in place', async () => {
    const harness = mountWordWrap();
    const toggle = await screen.findByRole('switch', { name: 'Word wrap' });
    const row = recordSettingsRow('Word wrap', () => toggle);

    await harness.user.click(toggle);
    await vi.waitFor(() => expect(row.moments.map((moment) => moment.status)).toContain('saved'));
    await vi.waitFor(() => expect(successToasts()).toEqual(['Word wrap turned off']));
    expect(statesBeforeSavedWindowEnds(row.moments)).toEqual([
      { status: 'idle', said: '', wordsVisible: false, check: 'hidden' },
      { status: 'saved', said: '', wordsVisible: false, check: 'shown' },
    ]);
    const field = settingsRowOf('Word wrap');
    const check = field === null ? null : savedCheckOf(field);
    expect(check).not.toBeNull();
    if (field === null || check === null) return;
    const checkBox = boxOf(check);
    const toggleBox = boxOf(toggle);
    expect(checkBox.right).toBeLessThanOrEqual(toggleBox.left);
    expect(checkBox.top).toBeLessThan(toggleBox.bottom);
    expect(checkBox.bottom).toBeGreaterThan(toggleBox.top);

    harness.fake.failNext('me.settings.update', { status: 503 });
    await harness.user.click(toggle);
    await vi.waitFor(() => expect(row.moments.at(-1)?.status).toBe('not-saved'));

    expect(statesOf(row.moments).at(-1)).toEqual({
      status: 'not-saved',
      said: 'Not saved',
      wordsVisible: true,
      check: 'hidden',
    });
    expect(toggle).toHaveAccessibleDescription(
      'Wrap long lines in the markdown source editor. Not saved',
    );
    expect(row.statusNodes.size).toBe(1);
    const [atRest] = row.moments;
    for (const moment of row.moments) expect(moment.control).toEqual(atRest?.control);
    const words = rowStatusNodeOf(field);
    expect(words).not.toBeNull();
    if (words === null) return;
    expect(boxOf(words).top).toBeGreaterThanOrEqual(toggleBox.bottom);
    expect(boxOf(words).right).toBeCloseTo(toggleBox.right, 0);
  });

  test('a refused switch keeps its saved value with Not saved once its section turns view-only, and focus stays where it was', async () => {
    const harness = mountWordWrap();
    const toggle = await screen.findByRole('switch', { name: 'Word wrap' });
    harness.fake.failNext('me.settings.update', { status: 403 });
    await harness.user.click(toggle);
    await vi.waitFor(() => {
      expect(rowStatus()).toBe('Not saved');
      expect(toggle.getAttribute('aria-checked'), 'Word wrap switch').toBe('true');
    });

    const revoke = screen.getByRole('button', { name: 'Revoke access' });
    await harness.user.click(revoke);

    const row = await screen.findByRole('group', {
      name: 'Word wrap',
      description: /On.*Not saved/,
    });
    const value = within(row).getByText('On');
    expect(boxOf(within(row).getByText('Not saved')).top).toBeGreaterThanOrEqual(
      boxOf(value).bottom,
    );
    expect(within(row).getByText('Wrap long lines in the markdown source editor')).toBeTruthy();
    expect(rowStatus()).toBe('Not saved');
    expect(screen.queryByRole('switch')).toBeNull();
    expect(document.activeElement).toBe(revoke);
  });

  test('a row that took focus when it turned view-only does not take it again on a later turn while focus is elsewhere', async () => {
    mountWordWrap();
    const toggle = await screen.findByRole('switch', { name: 'Word wrap' });
    toggle.focus();
    expect(document.activeElement).toBe(toggle);

    await act(async () => screen.getByRole('button', { name: 'Revoke access' }).click());
    const row = await screen.findByRole('group', { name: 'Word wrap' });
    expect(document.activeElement).toBe(row);

    await act(async () => screen.getByRole('button', { name: 'Restore access' }).click());
    await screen.findByRole('switch', { name: 'Word wrap' });
    const revoke = screen.getByRole('button', { name: 'Revoke access' });
    revoke.focus();
    await act(async () => revoke.click());

    expect(await screen.findByRole('group', { name: 'Word wrap' })).not.toBe(
      document.activeElement,
    );
    expect(document.activeElement).toBe(revoke);
  });
});

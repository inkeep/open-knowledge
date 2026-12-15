import { ACCOUNT_SETTINGS, createSettingsReader } from '@inkeep/openknowledge-core/settings';
import { screen, within } from '@testing-library/react';
import { expect, test } from 'vitest';
import { openPersonalSettingsPage } from './personal-settings-page.test-helper';

const settingsFile = '/Users/alex/.openknowledge/settings.yml';

function textBounds(element: HTMLElement) {
  const range = document.createRange();
  range.selectNodeContents(element);
  return range.getBoundingClientRect();
}

const unusable = "The saved value can't be used, so the default is in effect.";

test('the editable Dark palette explains an unusable value and resets only Dark', async () => {
  const h = await openPersonalSettingsPage(
    'desktop',
    {
      'appearance.colorThemeLight': 'dracula',
      'appearance.colorThemeDark': 42,
    },
    false,
  );
  const card = await screen.findByRole('radio', { name: 'Dark' });
  expect(card).toHaveAccessibleDescription(/Default/);
  expect(card).toHaveAccessibleDescription(/The saved value can't be used/);
  expect(screen.getByText(unusable)).toBeVisible();
  await h.user.click(screen.getByRole('button', { name: 'Reset to default Dark' }));
  await h.settled();
  expect(h.writes).toEqual([{ reset: ['appearance.colorThemeDark'] }]);
  expect(screen.queryByText(unusable)).toBeNull();
  expect(screen.getByRole('radio', { name: 'Light' })).toHaveAccessibleDescription('Dracula');
});

test('keys pressed on the Dark palette Reset leave the Theme mode alone', async () => {
  const h = await openPersonalSettingsPage('desktop', { 'appearance.colorThemeDark': 42 }, false);
  await screen.findByRole('radio', { name: 'Dark' });
  const checked = screen.getByRole('radio', { checked: true });
  const reset = screen.getByRole('button', { name: 'Reset to default Dark' });
  for (const key of ['{ArrowRight}', '{ArrowLeft}', '{ArrowDown}', '{ArrowUp}']) {
    reset.focus();
    await h.user.keyboard(key);
    expect(reset).toHaveFocus();
    expect(screen.getByRole('radio', { checked: true })).toBe(checked);
  }
  expect(reset).toHaveFocus();
  await h.user.keyboard('{Enter}');
  await expect.poll(() => reset.isConnected).toBe(false);
  await h.settled();
  expect(h.writes).toEqual([{ reset: ['appearance.colorThemeDark'] }]);
  expect(screen.getByRole('radio', { name: 'System', checked: true })).toHaveFocus();
  await h.user.tab();
  await h.settled();
  expect(h.writes).toEqual([{ reset: ['appearance.colorThemeDark'] }]);
  expect(screen.getByRole('radio', { checked: true })).toBe(checked);
});

test('arrow keys and Enter on a Theme card still pick the mode beside a palette note', async () => {
  const h = await openPersonalSettingsPage(
    'desktop',
    { 'appearance.theme': 'light', 'appearance.colorThemeDark': 42 },
    false,
  );
  const light = await screen.findByRole('radio', { name: 'Light' });
  expect(screen.getByRole('button', { name: 'Reset to default Dark' })).toBeVisible();
  light.focus();
  await h.user.keyboard('{ArrowRight}');
  const dark = screen.getByRole('radio', { name: 'Dark' });
  expect(dark).toHaveFocus();
  expect(dark).toBeChecked();
  await h.user.keyboard('{Enter}');
  await h.settled();
  expect(h.writes).toEqual([{ set: { 'appearance.theme': 'dark' } }]);
});

test('a Theme mode picked with arrow keys is saved once focus moves to the palette Reset', async () => {
  const h = await openPersonalSettingsPage(
    'desktop',
    { 'appearance.theme': 'light', 'appearance.colorThemeDark': 42 },
    false,
  );
  const light = await screen.findByRole('radio', { name: 'Light' });
  light.focus();
  await h.user.keyboard('{ArrowRight}');
  const dark = screen.getByRole('radio', { name: 'Dark' });
  expect(dark).toBeChecked();
  await h.user.tab();
  const reset = screen.getByRole('button', { name: 'Reset to default Dark' });
  expect(reset).toHaveFocus();
  await h.settled();
  expect(h.writes).toEqual([{ set: { 'appearance.theme': 'dark' } }]);
  await h.user.keyboard('{Enter}');
  await h.settled();
  expect(h.writes).toEqual([
    { set: { 'appearance.theme': 'dark' } },
    { reset: ['appearance.colorThemeDark'] },
  ]);
  expect(screen.getByRole('radio', { checked: true })).toBe(
    screen.getByRole('radio', { name: 'Dark' }),
  );
});

const misplaced =
  "appearance.colorThemeLight is written as one key, so it isn't read. Write it nested instead: appearance: { colorThemeLight: <value> }";

async function openFilePalettes(aliased: boolean) {
  const h = await openPersonalSettingsPage('desktop', { 'appearance.colorThemeDark': 42 }, false);
  await screen.findByRole('radio', { name: 'Dark' });
  const problem = {
    file: settingsFile,
    message: 'Cannot write through an alias',
    line: 3,
    column: 1,
  };
  const reader = createSettingsReader({
    settings: ACCOUNT_SETTINGS,
    source: {
      load: async (names) => ({
        kind: 'stored',
        values: { 'appearance.colorThemeDark': 42 },
        misplaced: ['appearance.colorThemeLight'],
        changeBlocked: aliased
          ? Object.fromEntries(
              names.filter((name) => name.startsWith('appearance.')).map((name) => [name, problem]),
            )
          : undefined,
      }),
    },
  });
  const reading = await reader.read({ canChange: true });
  h.setRead(() => reading);
  await h.refresh();
}

test('the editable Light palette explains a misplaced key without offering a reset', async () => {
  await openFilePalettes(false);
  const card = screen.getByRole('radio', { name: 'Light' });
  expect(card).toHaveAccessibleDescription(/appearance.colorThemeLight is written as one key/);
  const note = screen.getByText(misplaced);
  expect(note).toBeVisible();
  screen.getByRole('radiogroup', { name: 'Theme' }).style.width = '9rem';
  expect(textBounds(note).right).toBeLessThanOrEqual(card.getBoundingClientRect().right);
  expect(screen.queryByRole('button', { name: 'Reset to default Light' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Reset to default Dark' })).toBeVisible();
});

const repair = `To change this setting, fix line 3, column 1 of ${settingsFile}.`;

test.each([
  { label: 'Dark', source: 'unusable value', message: `${unusable} ${repair}` },
  { label: 'Light', source: 'misplaced key', message: repair },
])(
  'the read-only $label palette explains its $source without a reset',
  async ({ label, message }) => {
    await openFilePalettes(true);
    const term = screen.getByText(label, { selector: 'dt' });
    const definition = term.nextElementSibling;
    if (!(definition instanceof HTMLElement)) throw new Error('Missing palette value');
    expect(within(definition).getByText('Default')).toBeVisible();
    expect(definition.innerText.replace(/\s+/g, ' ').trim()).toBe(`Default ${message}`);
    expect(within(definition).queryByRole('button')).toBeNull();
    const list = term.closest('dl');
    if (!list) throw new Error('Missing palette list');
    list.style.width = '9rem';
    const text = textBounds(within(definition).getByText(settingsFile));
    expect(text.right).toBeLessThanOrEqual(list.getBoundingClientRect().right);
  },
);

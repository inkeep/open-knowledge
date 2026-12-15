import { screen } from '@testing-library/react';
import { assert, expect, test } from 'vitest';
import { boxOf, settingsRowOf } from '../kit/settings-row.test-helper';
import { openPersonalSettingsPage } from './personal-settings-page.test-helper';

test('the Word wrap note and its Reset fit inside the setting row', async () => {
  await openPersonalSettingsPage('desktop', { 'editor.wordWrap': 'sometimes' }, false);
  const control = await screen.findByRole('switch', { name: 'Word wrap' });
  const reset = screen.getByRole('button', { name: 'Reset to default Word wrap' });
  const row = settingsRowOf('Word wrap');
  assert(row);
  expect(control).toHaveAccessibleDescription(/The saved value can't be used/);
  await document.fonts.ready;

  expect(boxOf(reset).right, 'the Reset button ends inside the row').toBeLessThanOrEqual(
    boxOf(row).right,
  );
});

test.each([
  { setting: 'editor.wordWrap', label: 'Word wrap', role: 'switch', name: 'Word wrap' },
  { setting: 'appearance.language', label: 'Language', role: 'combobox', name: 'Language' },
  { setting: 'appearance.theme', label: 'Theme', role: 'radio', name: 'System' },
] as const)(
  'resetting $label from the keyboard focuses $name on the row',
  async ({ setting, label, role, name }) => {
    const h = await openPersonalSettingsPage('desktop', { [setting]: 42 }, false);
    const reset = await screen.findByRole('button', { name: `Reset to default ${label}` });
    reset.focus();
    expect(reset).toHaveFocus();
    await h.user.keyboard('{Enter}');
    await expect.poll(() => reset.isConnected).toBe(false);
    await h.settled();
    expect(h.writes).toEqual([{ reset: [setting] }]);
    expect(screen.getByRole(role, { name })).toHaveFocus();
  },
);

test('a refused keyboard reset keeps focus on Word wrap when Reset returns', async () => {
  const h = await openPersonalSettingsPage('desktop', { 'editor.wordWrap': 42 }, false);
  const name = 'Reset to default Word wrap';
  const reset = await screen.findByRole('button', { name });
  const held = h.holdNextChange();
  h.refuseNextChange();
  try {
    reset.focus();
    expect(reset).toHaveFocus();
    await h.user.keyboard('{Enter}');
    await held.reached;
    expect(h.writes).toEqual([{ reset: ['editor.wordWrap'] }]);
    await expect.poll(() => reset.isConnected).toBe(false);
    expect(screen.getByRole('switch', { name: 'Word wrap' })).toHaveFocus();
  } finally {
    held.release();
  }
  await h.settled();
  expect(await screen.findByRole('button', { name })).toBeVisible();
  expect(screen.getByRole('switch', { name: 'Word wrap' })).toHaveFocus();
});

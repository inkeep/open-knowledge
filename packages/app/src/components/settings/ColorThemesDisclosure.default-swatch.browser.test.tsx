import { screen, waitFor } from '@testing-library/react';
import { expect, test } from 'vitest';
import { openPersonalSettingsPage } from '@/settings/sections/personal-settings-page.test-helper';

function swatchBackground(name: RegExp): string {
  const tile = screen.getByRole('group', { name });
  const swatch = tile.querySelector('[data-theme-swatch]');
  if (swatch === null) throw new Error(`Missing theme swatch for ${name}`);
  return getComputedStyle(swatch).backgroundColor;
}

test('the Default tile keeps its own swatch while Dracula is applied', async () => {
  const settings = await openPersonalSettingsPage('Cloud web', {
    'appearance.language': 'en',
    'appearance.theme': 'light',
  });
  await settings.user.click(await screen.findByRole('button', { name: 'Change color themes' }));
  const defaultTile = await screen.findByRole('group', { name: /Default/ });
  expect(defaultTile).toBeVisible();
  const defaultBackground = swatchBackground(/Default/);
  const draculaBackground = 'rgb(40, 42, 54)';
  expect(swatchBackground(/Dracula/)).toBe(draculaBackground);
  expect(defaultBackground).not.toBe(draculaBackground);

  await settings.user.click(screen.getByRole('button', { name: 'Use Dracula as the light theme' }));
  await settings.settled();
  await waitFor(() =>
    expect(document.documentElement).toHaveAttribute('data-color-theme', 'dracula'),
  );
  expect(swatchBackground(/Default/)).toBe(defaultBackground);
  expect(swatchBackground(/Dracula/)).toBe(draculaBackground);
});

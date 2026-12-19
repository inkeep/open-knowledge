import type { SavedThemeScheme } from '@inkeep/openknowledge-core';
import { screen, within } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { DEFAULT_CUSTOM_SCHEME } from '@/lib/color-themes';
import {
  openPersonalSettingsPage,
  PERSONAL_PAGE_HOSTS,
} from '@/settings/sections/personal-settings-page.test-helper';

const OCEAN: SavedThemeScheme = {
  name: 'Ocean',
  variant: 'light',
  palette: { ...DEFAULT_CUSTOM_SCHEME.palette, base00: '#123456' },
};
const THEMES = [{ id: 'saved-ocean', scheme: OCEAN }];

test.each(PERSONAL_PAGE_HOSTS)(
  '%s opens the colour gallery under Theme with built-in and saved palettes',
  async (host) => {
    const h = await openPersonalSettingsPage(host, { 'appearance.language': 'en' }, true, {
      themes: THEMES,
    });
    const trigger = page.getByRole('button', { name: 'Change color themes', exact: true });
    await expect.element(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('group', { name: 'Color theme' })).toBeNull();
    expect(
      screen.getByRole('radiogroup', { name: 'Theme' }).getBoundingClientRect().bottom,
    ).toBeLessThanOrEqual(trigger.element().getBoundingClientRect().top);
    await h.user.click(trigger);
    const grid = await screen.findByRole('group', { name: 'Color theme' });
    expect(within(grid).getByRole('group', { name: 'Dracula' })).toBeVisible();
    expect(await within(grid).findByRole('group', { name: 'Ocean' })).toBeVisible();
  },
);

async function expand() {
  await userEvent.click(await screen.findByRole('button', { name: 'Change color themes' }));
  return screen.findByRole('group', { name: 'Color theme' });
}

test.each(PERSONAL_PAGE_HOSTS)(
  '%s assigns each slot alone, keeps a rejected pick out, and resets both in one change',
  async (host) => {
    const h = await openPersonalSettingsPage(
      host,
      { 'appearance.theme': 'light', 'appearance.language': 'en' },
      true,
      { themes: THEMES },
    );
    await expand();
    await h.user.click(
      await screen.findByRole('button', { name: 'Use Dracula as the dark theme' }),
    );
    await h.settled();
    expect(h.writes).toEqual([{ set: { 'appearance.colorThemeDark': 'dracula' } }]);
    await h.user.click(screen.getByRole('button', { name: 'Use Ocean as the light theme' }));
    await h.settled();
    await vi.waitFor(() =>
      expect(document.documentElement.getAttribute('data-color-theme')).toBe('saved-ocean'),
    );
    expect(document.getElementById('ok-saved-theme')?.textContent).toContain(
      '--background: #123456;',
    );
    expect(h.writes[1]).toEqual({ set: { 'appearance.colorThemeLight': 'saved-ocean' } });
    expect(await screen.findByText('Saved')).toBeVisible();
    const held = h.holdNextChange();
    h.refuseNextChange();
    try {
      await h.user.click(
        screen.getByRole('button', { name: 'Use Catppuccin Latte as the light theme' }),
      );
      await held.reached;
      expect(document.documentElement.getAttribute('data-color-theme')).toBe('catppuccin-latte');
    } finally {
      held.release();
    }
    await h.settled();
    await vi.waitFor(() =>
      expect(document.documentElement.getAttribute('data-color-theme')).toBe('saved-ocean'),
    );
    expect(await screen.findByRole('alert')).toMatchTextContent('Not saved');
    const resetHeld = h.holdNextChange();
    try {
      await h.user.click(screen.getByRole('button', { name: 'Reset Color theme to default' }));
      await resetHeld.reached;
      expect(document.documentElement.hasAttribute('data-color-theme')).toBe(false);
    } finally {
      resetHeld.release();
    }
    await h.settled();
    expect(h.writes.at(-1)).toEqual({
      reset: ['appearance.colorThemeLight', 'appearance.colorThemeDark'],
    });
    expect(document.documentElement.hasAttribute('data-color-theme')).toBe(false);
  },
);

test.each(PERSONAL_PAGE_HOSTS)(
  '%s resets a slot whose stored choice is the default palette',
  async (host) => {
    const h = await openPersonalSettingsPage(
      host,
      {
        'appearance.theme': 'light',
        'appearance.language': 'en',
        'appearance.colorThemeLight': 'default',
      },
      true,
      { themes: THEMES },
    );
    await expand();
    await h.user.click(screen.getByRole('button', { name: 'Reset Color theme to default' }));
    await h.settled();
    expect(h.writes).toEqual([{ reset: ['appearance.colorThemeLight'] }]);
  },
);

test.each(PERSONAL_PAGE_HOSTS)(
  '%s resets a slot whose stored value cannot be used',
  async (host) => {
    const h = await openPersonalSettingsPage(
      host,
      {
        'appearance.theme': 'light',
        'appearance.language': 'en',
        'appearance.colorThemeDark': 42,
      },
      true,
      { themes: THEMES },
    );
    await expand();
    await h.user.click(screen.getByRole('button', { name: 'Reset Color theme to default' }));
    await h.settled();
    expect(h.writes).toEqual([{ reset: ['appearance.colorThemeDark'] }]);
  },
);

test.each(PERSONAL_PAGE_HOSTS)(
  '%s paints and names the saved palette from the reading while the library is loading',
  async (host) => {
    const h = await openPersonalSettingsPage(
      host,
      {
        'appearance.theme': 'light',
        'appearance.language': 'en',
        'appearance.colorThemeLight': 'saved-ocean',
        'appearance.colorThemeDark': 'dracula',
      },
      true,
      { themes: THEMES, holdThemes: true },
    );
    await vi.waitFor(() =>
      expect(document.documentElement.getAttribute('data-color-theme')).toBe('saved-ocean'),
    );
    expect(document.getElementById('ok-saved-theme')?.textContent).toContain(
      '--background: #123456;',
    );
    const cards = await screen.findByRole('radiogroup', { name: 'Theme' });
    expect(within(cards).getByRole('radio', { name: 'Light' })).toHaveAccessibleDescription(
      /Ocean$/,
    );
    expect(within(cards).getByRole('radio', { name: 'Dark' })).toHaveAccessibleDescription(
      /Dracula$/,
    );
    await h.user.click(within(cards).getByRole('radio', { name: 'Dark' }));
    await h.settled();
    await vi.waitFor(() =>
      expect(document.documentElement.getAttribute('data-color-theme')).toBe('dracula'),
    );
    h.releaseThemes();
  },
);

test.each(PERSONAL_PAGE_HOSTS)(
  '%s keeps the read palettes painted and named under the mark and restores controls on a later read',
  async (host) => {
    const h = await openPersonalSettingsPage(
      host,
      {
        'appearance.theme': 'light',
        'appearance.language': 'en',
        'appearance.colorThemeLight': 'saved-ocean',
        'appearance.colorThemeDark': 'dracula',
      },
      true,
      { themes: THEMES },
    );
    await vi.waitFor(() =>
      expect(document.documentElement.getAttribute('data-color-theme')).toBe('saved-ocean'),
    );
    if (host === 'Cloud web')
      h.fake.failNext('me.settings.get', { answer: 'none', applied: false });
    else
      h.setRead((answer) => ({
        ...answer,
        cloudUnreachable: { readAt: '2026-11-17T10:00:00.000Z' },
        settings: Object.fromEntries(
          Object.entries(answer.settings).map(([name, entry]) => [
            name,
            {
              ...entry,
              capabilities: { change: { allowed: false, reasons: ['cloud_unreachable'] } },
            },
          ]),
        ) as typeof answer.settings,
      }));
    await h.refresh();
    expect(await screen.findByText('Ocean', { selector: 'dd' })).toBeVisible();
    expect(screen.getByText('Dracula', { selector: 'dd' })).toBeVisible();
    expect(document.documentElement.getAttribute('data-color-theme')).toBe('saved-ocean');
    if (host === 'desktop') h.setRead((answer) => answer);
    await h.refresh();
    expect(await screen.findByRole('button', { name: 'Change color themes' })).toBeVisible();
  },
);

test.each(PERSONAL_PAGE_HOSTS)(
  '%s keeps built-in assignments available when the saved-theme list fails',
  async (host) => {
    const h = await openPersonalSettingsPage(
      host,
      { 'appearance.theme': 'light', 'appearance.language': 'en' },
      true,
      { themeListFailure: true },
    );
    await expand();
    expect(await screen.findByRole('alert')).toMatchTextContent('Saved themes couldn’t load.');
    expect(screen.getByText('Follows your account.')).toBeVisible();
    await h.user.click(screen.getByRole('button', { name: 'Use Dracula as the light theme' }));
    await h.settled();
    expect(h.writes).toEqual([{ set: { 'appearance.colorThemeLight': 'dracula' } }]);
    await vi.waitFor(() =>
      expect(document.documentElement.getAttribute('data-color-theme')).toBe('dracula'),
    );
  },
);

test.each(PERSONAL_PAGE_HOSTS)(
  '%s honors a visit asking for the colour gallery to open',
  async (host) => {
    await openPersonalSettingsPage(host, { 'appearance.language': 'en' }, true, {
      path: '/~/account?colorThemes=open',
    });
    expect(await screen.findByRole('group', { name: 'Color theme' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Change color themes' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  },
);

test('a signed-out desktop window lists this device themes and changes only this device slot', async () => {
  const h = await openPersonalSettingsPage(
    'desktop',
    { 'appearance.theme': 'dark', 'appearance.language': 'en' },
    false,
    { themes: THEMES },
  );
  await expand();
  await h.user.click(await screen.findByRole('button', { name: 'Use Ocean as the dark theme' }));
  await h.settled();
  expect(h.writes).toEqual([{ set: { 'appearance.colorThemeDark': 'saved-ocean' } }]);
  expect(h.fake.requests.filter(({ operation }) => operation === 'me.settings.update')).toEqual([]);
  await vi.waitFor(() =>
    expect(document.documentElement.getAttribute('data-color-theme')).toBe('saved-ocean'),
  );
});

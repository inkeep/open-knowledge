import type { StoredValues } from '@inkeep/openknowledge-core/settings';
import { screen, within } from '@testing-library/react';
import { beforeEach, expect, onTestFinished, test } from 'vitest';
import { cdp } from 'vitest/browser';
import {
  openPersonalSettingsPage,
  PERSONAL_PAGE_HOSTS,
  type PersonalPageHost,
} from './personal-settings-page.test-helper';

const root = document.documentElement;
const DEFAULT_LIGHT = { palette: null, mode: 'light', background: 'oklch(0.985 0 0)' } as const;
const DRACULA = { palette: 'dracula', mode: 'dark', background: 'rgb(33, 34, 44)' } as const;
const LATTE = {
  palette: 'catppuccin-latte',
  mode: 'light',
  background: 'rgb(230, 233, 239)',
} as const;
const MONOKAI = { palette: 'monokai', mode: 'dark', background: 'rgb(56, 56, 48)' } as const;
const MODE_LABELS = { light: 'Light', dark: 'Dark' } as const;

beforeEach(async () => {
  onTestFinished(async () => {
    root.classList.remove('light', 'dark');
    root.removeAttribute('data-color-theme');
    root.style.removeProperty('color-scheme');
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'prefers-color-scheme', value: 'light' },
      { name: 'prefers-reduced-motion', value: 'reduce' },
    ],
  });
  expect(matchMedia('(prefers-color-scheme: light)').matches).toBe(true);
});

type ExpectedAppearance = {
  readonly palette: string | null;
  readonly mode: 'light' | 'dark';
  readonly background: string;
};

function readAppearance() {
  return {
    palette: root.getAttribute('data-color-theme'),
    light: root.classList.contains('light'),
    dark: root.classList.contains('dark'),
    background: getComputedStyle(document.body).backgroundColor,
  };
}

function expectedAppearance(expected: ExpectedAppearance) {
  return {
    palette: expected.palette,
    light: expected.mode === 'light',
    dark: expected.mode === 'dark',
    background: expected.background,
  };
}

function expectAppearance(expected: ExpectedAppearance): void {
  expect(readAppearance()).toEqual(expectedAppearance(expected));
}

async function openThemedPreferences(host: PersonalPageHost, settings: StoredValues) {
  const h = await openPersonalSettingsPage(host, settings, true, { themeProvider: true });
  return { h, cards: within(await screen.findByRole('radiogroup', { name: 'Theme' })) };
}

const PICKS = [
  {
    title: 'choosing Light paints its dark palette',
    from: 'dark',
    to: 'light',
    light: MONOKAI.palette,
    dark: DRACULA.palette,
    before: DRACULA,
    after: MONOKAI,
  },
  {
    title: 'choosing Dark paints its light palette',
    from: 'light',
    to: 'dark',
    light: 'default',
    dark: LATTE.palette,
    before: DEFAULT_LIGHT,
    after: LATTE,
  },
  {
    title: 'Dark paints its matching palette',
    from: 'light',
    to: 'dark',
    light: LATTE.palette,
    dark: DRACULA.palette,
    before: LATTE,
    after: DRACULA,
  },
] as const;

for (const host of PERSONAL_PAGE_HOSTS) {
  test.each(PICKS)(`${host} $title`, async ({ from, to, light, dark, before, after }) => {
    const { h, cards } = await openThemedPreferences(host, {
      'appearance.theme': from,
      'appearance.colorThemeLight': light,
      'appearance.colorThemeDark': dark,
    });
    expect(cards.getByRole('radio', { name: MODE_LABELS[from], checked: true })).toBeVisible();
    expectAppearance(before);

    await h.user.click(cards.getByRole('radio', { name: MODE_LABELS[to] }));
    await h.settled();

    expect(h.writes).toEqual([{ set: { 'appearance.theme': to } }]);
    expectAppearance(after);
  });

  test(`${host} resetting an unusable mode to System keeps its dark palette`, async () => {
    const { h, cards } = await openThemedPreferences(host, {
      'appearance.theme': 'not a usable value',
      'appearance.colorThemeLight': MONOKAI.palette,
      'appearance.colorThemeDark': LATTE.palette,
    });
    expect(cards.getByRole('radio', { name: 'System', checked: true })).toBeVisible();
    expectAppearance(MONOKAI);

    await h.user.click(screen.getByRole('button', { name: 'Reset to default Theme' }));
    await h.settled();

    expect(h.writes).toEqual([{ reset: ['appearance.theme'] }]);
    expect(screen.queryByRole('button', { name: 'Reset to default Theme' })).toBeNull();
    expectAppearance(MONOKAI);
  });

  test(`${host} a refused pick restores the saved mode's palette`, async () => {
    const { h, cards } = await openThemedPreferences(host, {
      'appearance.theme': 'light',
      'appearance.colorThemeLight': MONOKAI.palette,
      'appearance.colorThemeDark': LATTE.palette,
    });
    expectAppearance(MONOKAI);
    let firstPreview: ReturnType<typeof readAppearance> | undefined;
    const observer = new MutationObserver(() => {
      if (root.getAttribute('data-color-theme') === LATTE.palette) {
        firstPreview = readAppearance();
        observer.disconnect();
      }
    });
    onTestFinished(() => observer.disconnect());
    observer.observe(root, { attributeFilter: ['data-color-theme'] });

    h.refuseNextChange();
    const held = h.holdNextChange();
    try {
      await h.user.click(cards.getByRole('radio', { name: 'Dark' }));
      await held.reached;
      expect(h.writes).toEqual([{ set: { 'appearance.theme': 'dark' } }]);
      await expect.poll(() => firstPreview).toEqual(expectedAppearance(LATTE));
    } finally {
      held.release();
    }

    await h.settled();
    await expect.element(screen.getByRole('main')).toMatchTextContent('Not saved');
    expectAppearance(MONOKAI);
  });

  test(`${host} a refused Reset paints the latest saved mode's palette`, async () => {
    const { h } = await openThemedPreferences(host, {
      'appearance.theme': 'not a usable value',
      'appearance.colorThemeLight': MONOKAI.palette,
      'appearance.colorThemeDark': LATTE.palette,
    });
    expectAppearance(MONOKAI);
    h.refuseNextChange();
    const held = h.holdNextChange();
    try {
      await h.user.click(screen.getByRole('button', { name: 'Reset to default Theme' }));
      await held.reached;
      expect(h.writes).toEqual([{ reset: ['appearance.theme'] }]);
      await h.set({ 'appearance.theme': 'dark' });
      await h.refresh();
      expectAppearance(MONOKAI);
    } finally {
      held.release();
    }

    await h.settled();
    await expect.element(screen.getByRole('main')).toMatchTextContent('Not saved');
    expectAppearance(LATTE);
  });
}

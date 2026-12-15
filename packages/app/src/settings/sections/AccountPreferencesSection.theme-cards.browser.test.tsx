import { DEFAULT_CUSTOM_SCHEME } from '@inkeep/openknowledge-core/theme/custom-theme';
import { screen, within } from '@testing-library/react';
import { assert, expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { openPersonalSettingsPage } from './personal-settings-page.test-helper';

const DRACULA_SURFACE = 'rgb(40, 42, 54)';
const MODES = ['System', 'Light', 'Dark'] as const;

function themeCards() {
  return screen.findByRole('radiogroup', { name: 'Theme' });
}

function captionOf(card: HTMLElement): HTMLElement {
  const caption = card.querySelector<HTMLElement>('[data-mode-card-caption]');
  assert(caption, 'The theme card has no caption');
  return caption;
}

function paintedSurface(card: HTMLElement): string {
  const art = card.querySelector('[data-mode-card-art="painted"]');
  assert(art, 'The theme card has no painted window');
  return getComputedStyle(art).backgroundColor;
}

function surfaceAt(card: HTMLElement, fraction: number): string {
  const art = card.querySelector('[data-mode-card-art="painted"]');
  assert(art, 'The theme card has no painted window');
  const { left, width, bottom } = art.getBoundingClientRect();
  const hit = document.elementFromPoint(left + width * fraction, bottom - 2);
  const painted = hit?.closest('[data-mode-card-art="painted"]');
  assert(painted, 'No painted window at that point');
  return getComputedStyle(painted).backgroundColor;
}

test.each([
  { mode: 'system', selected: 'System' },
  { mode: 'dark', selected: 'Dark' },
] as const)(
  'with $selected selected, each card is named by its own option, not by the Theme group',
  async ({ mode, selected }) => {
    await openPersonalSettingsPage('Cloud web', { 'appearance.theme': mode });
    const cards = within(await themeCards());
    expect(cards.getAllByRole('radio')).toEqual(
      MODES.map((name) => cards.getByRole('radio', { name })),
    );
    expect(cards.getByRole('radio', { name: selected, checked: true })).toBeVisible();
    expect(cards.getAllByRole('radio', { checked: true })).toHaveLength(1);
    expect(cards.queryByRole('radio', { name: 'Theme' })).toBeNull();
  },
);

test('clicking the Theme label keeps the selected theme', async () => {
  const h = await openPersonalSettingsPage('Cloud web');
  const cards = within(await themeCards());
  const dark = cards.getByRole('radio', { name: 'Dark' });
  await h.user.click(dark);
  expect(dark).toBeChecked();

  await h.user.click(screen.getByText('Theme', { selector: '[data-slot="field-label"]' }));

  expect(cards.getByRole('radio', { checked: true })).toBe(dark);
});

test('the Dark card names its palette as a description, never as part of its name', async () => {
  await openPersonalSettingsPage('Cloud web', { 'appearance.colorThemeDark': 'dracula' });
  const cards = within(await themeCards());
  const dark = cards.getByRole('radio', { name: 'Dark' });
  expect(dark).toHaveAccessibleDescription('Dracula');
  expect(paintedSurface(dark)).toBe(DRACULA_SURFACE);
  expect(captionOf(dark)).toBeVisible();
  expect(captionOf(dark)).toHaveTextContent('Dracula');
});

test('the System card names both palettes, light first', async () => {
  await openPersonalSettingsPage('Cloud web', { 'appearance.colorThemeDark': 'dracula' });
  const cards = within(await themeCards());
  const system = cards.getByRole('radio', { name: 'System' });
  expect(system).toHaveAccessibleDescription('Light: Default. Dark: Dracula.');
  expect(captionOf(system)).toBeVisible();
  expect(captionOf(system)).toHaveTextContent('Default / Dracula');
  expect(captionOf(cards.getByRole('radio', { name: 'Light' }))).toHaveTextContent('Default');
  system.scrollIntoView({ block: 'center' });
  expect(surfaceAt(system, 0.1)).not.toBe(DRACULA_SURFACE);
  expect(surfaceAt(system, 0.9)).toBe(DRACULA_SURFACE);
});

test('a dark palette assigned to light mode draws the Light card dark', async () => {
  await openPersonalSettingsPage('Cloud web', { 'appearance.colorThemeLight': 'dracula' });
  const light = within(await themeCards()).getByRole('radio', { name: 'Light' });
  expect(light).toHaveAccessibleDescription('Dracula');
  expect(paintedSurface(light)).toBe(DRACULA_SURFACE);
});

test('a saved palette is painted and named before the library list answers', async () => {
  const h = await openPersonalSettingsPage(
    'Cloud web',
    { 'appearance.colorThemeDark': 'saved-harbor' },
    true,
    {
      holdThemes: true,
      themes: [
        {
          id: 'saved-harbor',
          scheme: {
            name: 'Harbor',
            variant: 'light',
            palette: { ...DEFAULT_CUSTOM_SCHEME.palette, base00: '#123456' },
          },
        },
      ],
    },
  );
  const dark = within(await themeCards()).getByRole('radio', { name: 'Dark' });
  expect(dark).toHaveAccessibleDescription('Harbor');
  expect(captionOf(dark)).toBeVisible();
  expect(captionOf(dark)).toHaveTextContent('Harbor');
  expect(paintedSurface(dark)).toBe('rgb(18, 52, 86)');
  h.releaseThemes();
});

test('a saved palette that is gone stays unnamed until the library confirms it is unavailable', async () => {
  const h = await openPersonalSettingsPage(
    'Cloud web',
    { 'appearance.colorThemeDark': 'saved-harbor' },
    true,
    { holdThemes: true },
  );
  const cards = within(await themeCards());
  const dark = cards.getByRole('radio', { name: 'Dark' });
  expect(dark).not.toHaveAccessibleDescription();
  expect(dark.querySelector('[data-mode-card-art="pending"]')).not.toBeNull();
  expect(captionOf(dark)).toBeEmptyDOMElement();

  h.releaseThemes();

  const description = 'Saved theme harbor unavailable, showing Default';
  await expect.element(dark).toHaveAccessibleDescription(description);
  expect(captionOf(dark)).toHaveTextContent('Default');
  for (const flagged of [dark, cards.getByRole('radio', { name: 'System' })]) {
    const notice = flagged.querySelector<HTMLElement>('[data-mode-card-notice]');
    expect(notice).toBeVisible();
    expect(notice).toHaveTextContent(description);
    expect(notice?.closest('[aria-hidden="true"]')).not.toBeNull();
  }
  expect(
    cards.getByRole('radio', { name: 'Light' }).querySelector('[data-mode-card-notice]'),
  ).toBeNull();
});

test('a long System caption wraps in full instead of truncating, and the cards stay aligned', async () => {
  const viewport = { width: innerWidth, height: innerHeight };
  onTestFinished(() => page.viewport(viewport.width, viewport.height));
  await page.viewport(768, 800);
  await openPersonalSettingsPage('Cloud web', {
    'appearance.colorThemeLight': 'catppuccin-latte',
    'appearance.colorThemeDark': 'catppuccin-frappe',
  });
  const cards = within(await themeCards());
  const system = cards.getByRole('radio', { name: 'System' });
  const caption = captionOf(system);
  expect(caption).toHaveTextContent('Catppuccin Latte / Catppuccin Frappé');
  const lineHeight = Number.parseFloat(getComputedStyle(caption).lineHeight);
  expect(caption.getBoundingClientRect().height).toBeGreaterThan(lineHeight * 1.5);
  expect(caption.scrollWidth).toBeLessThanOrEqual(caption.clientWidth);
  expect(caption).not.toHaveAttribute('title');
  const boxes = MODES.map((name) => cards.getByRole('radio', { name }).getBoundingClientRect());
  const rows = Map.groupBy(boxes, (box) => Math.round(box.top));
  expect(rows.get(Math.round(system.getBoundingClientRect().top))?.length).toBeGreaterThan(1);
  for (const row of rows.values()) {
    expect(new Set(row.map((box) => Math.round(box.height))).size).toBe(1);
  }
});

test('a saved palette whose list fails to load keeps its name and claims nothing is missing', async () => {
  const h = await openPersonalSettingsPage(
    'Cloud web',
    { 'appearance.colorThemeDark': 'saved-harbor' },
    true,
    { themeListFailure: true },
  );
  await h.user.click(await screen.findByRole('button', { name: 'Change color themes' }));
  const alert = within(await screen.findByRole('alert'));
  expect(alert.getByText(/^Saved themes couldn’t load\./)).toBeVisible();
  expect(h.fake.requests).toContainEqual(
    expect.objectContaining({ operation: 'me.settings.themes.list' }),
  );
  const cards = within(await themeCards());
  const dark = cards.getByRole('radio', { name: 'Dark' });
  expect(dark).toHaveAccessibleDescription('harbor');
  expect(captionOf(dark)).toHaveTextContent('harbor');
  expect(dark.querySelector('[data-mode-card-notice]')).toBeNull();
  expect(dark.querySelector('[data-mode-card-art="pending"]')).not.toBeNull();
  expect(cards.getByRole('radio', { name: 'System' })).toHaveAccessibleDescription(
    'Light: Default. Dark: harbor.',
  );
  expect(screen.queryByText(/unavailable/)).toBeNull();
});

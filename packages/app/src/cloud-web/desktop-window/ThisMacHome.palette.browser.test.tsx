import type { StoredValues } from '@inkeep/openknowledge-core/settings';
import { DEFAULT_CUSTOM_SCHEME } from '@inkeep/openknowledge-core/theme/custom-theme';
import { SETTINGS_THEME_SCHEMA_VERSION } from '@inkeep/openknowledge-core/user-settings-api';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { dynamicActivate } from '@/lib/activate-locale';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import {
  COLOR_THEME_PAIR_STORAGE_KEY,
  SAVED_THEME_STYLE_ID,
} from '@/lib/use-apply-config-color-theme';
import { answerDesktopAccount, openDesktopWindow } from './desktop-window.test-helper';

const nightId = 'saved-b5-night';
const nightScheme = {
  ...DEFAULT_CUSTOM_SCHEME,
  name: 'B5 Night',
  palette: { ...DEFAULT_CUSTOM_SCHEME.palette, base00: '#10141c' },
};
const nightSlot = {
  id: nightId,
  dark: true,
  css: expect.stringContaining('--background: #10141c;'),
};

beforeEach(() => dynamicActivate('en'));

afterEach(() => {
  cleanup();
  queryClient.clear();
  localStorage.removeItem('ok-theme-v1');
  localStorage.removeItem(COLOR_THEME_PAIR_STORAGE_KEY);
  document.documentElement.classList.remove('light', 'dark');
  document.documentElement.removeAttribute('data-color-theme');
  document.documentElement.style.removeProperty('color-scheme');
  document.getElementById(SAVED_THEME_STYLE_ID)?.remove();
});

function readPair(): unknown {
  return JSON.parse(localStorage.getItem(COLOR_THEME_PAIR_STORAGE_KEY) ?? 'null');
}

async function seedDevice(endpoint: LocalEndpointStandIn, settings: StoredValues) {
  const theme = await endpoint.personalThemes.create(
    new Request('https://local.test/v1/local/me/settings/themes', {
      method: 'POST',
      body: JSON.stringify({
        schemaVersion: SETTINGS_THEME_SCHEMA_VERSION,
        name: nightScheme.name,
        scheme: nightScheme,
      }),
    }),
  );
  expect(theme).toMatchObject({ id: nightId });
  await endpoint.personalSettings.set({ 'appearance.theme': 'light', ...settings });
}

async function openSignedOutHome(
  settings: StoredValues,
  prepare?: (endpoint: LocalEndpointStandIn) => void,
) {
  const opened = await openDesktopWindow({
    windowKind: 'main',
    themeProvider: true,
    prepare(endpoint) {
      answerDesktopAccount(endpoint, () => false);
      const seeded = seedDevice(endpoint, settings);
      endpoint.answerLocal('me.settings.get', async () => {
        await seeded;
        return endpoint.personalSettings.read();
      });
      prepare?.(endpoint);
    },
  });
  await opened.shownAt('/this-device/');
  expect(await screen.findByRole('button', { name: 'Sign in' })).toBeVisible();
  return opened;
}

async function openColorThemes(opened: Awaited<ReturnType<typeof openSignedOutHome>>) {
  await opened.router.navigate({ to: '/~/account' });
  await opened.shownAt('/~/account');
  await userEvent.click(await screen.findByRole('button', { name: 'Change color themes' }));
}

function paintedAppearance() {
  const root = document.documentElement;
  return {
    palette: root.getAttribute('data-color-theme'),
    dark: root.classList.contains('dark'),
    light: root.classList.contains('light'),
  };
}

test.each([
  { choice: 'default', id: 'default', dark: false, palette: null },
  { choice: 'catppuccin-latte', id: 'catppuccin-latte', dark: false, palette: 'catppuccin-latte' },
  { choice: 'dracula', id: 'dracula', dark: true, palette: 'dracula' },
  { choice: 'saved-gone', id: 'default', dark: false, palette: null },
])(
  'Home paints the light slot set to $choice and caches the saved dark slot',
  async ({ choice, id, dark, palette }) => {
    await openSignedOutHome({
      'appearance.colorThemeLight': choice,
      'appearance.colorThemeDark': nightId,
    });

    await expect.poll(readPair).toEqual({
      pref: 'light',
      light: { id, dark },
      dark: nightSlot,
    });
    await expect.poll(paintedAppearance).toEqual({ palette, dark, light: !dark });
  },
);

function holdThemeLibrary() {
  const library = Promise.withResolvers<void>();
  onTestFinished(() => library.resolve());
  return {
    hold(endpoint: LocalEndpointStandIn) {
      endpoint.answerLocal('me.settings.themes.list', async () => {
        await library.promise;
        return endpoint.personalThemes.list();
      });
    },
    release: library.resolve,
  };
}

test('a Settings pick paints the shown slot and keeps the saved palette of the other slot', async () => {
  const library = holdThemeLibrary();
  const change = Promise.withResolvers<void>();
  onTestFinished(() => change.resolve());
  const opened = await openSignedOutHome({ 'appearance.colorThemeDark': nightId }, (endpoint) => {
    library.hold(endpoint);
    endpoint.answerLocal('me.settings.update', async (request) => {
      await change.promise;
      return endpoint.personalSettings.change(request);
    });
  });
  await expect.poll(readPair).toEqual({
    pref: 'light',
    light: { id: 'default', dark: false },
    dark: nightSlot,
  });
  await openColorThemes(opened);
  await userEvent.click(
    await screen.findByRole('button', { name: 'Use Dracula as the light theme' }),
  );

  await expect.poll(paintedAppearance).toEqual({ palette: 'dracula', dark: true, light: false });
  expect(readPair()).toEqual({
    pref: 'light',
    light: { id: 'dracula', dark: true },
    dark: nightSlot,
  });

  change.resolve();
  library.release();
  await expect
    .poll(
      async () =>
        (await opened.endpoint.personalSettings.read()).settings['appearance.colorThemeLight']
          .value,
    )
    .toBe('dracula');
  expect(
    (await opened.endpoint.personalSettings.read()).settings['appearance.colorThemeDark'].value,
  ).toBe(nightId);
});

test('a Settings pick for the other slot keeps the shown saved palette in the mode it forces', async () => {
  const library = holdThemeLibrary();
  const opened = await openSignedOutHome({ 'appearance.colorThemeLight': nightId }, library.hold);
  await expect.poll(paintedAppearance).toEqual({ palette: nightId, dark: true, light: false });
  await openColorThemes(opened);
  await userEvent.click(
    await screen.findByRole('button', { name: 'Use Dracula as the dark theme' }),
  );

  await expect.poll(readPair).toEqual({
    pref: 'light',
    light: nightSlot,
    dark: { id: 'dracula', dark: true },
  });
  expect(paintedAppearance()).toEqual({ palette: nightId, dark: true, light: false });
  expect(document.getElementById(SAVED_THEME_STYLE_ID)?.textContent).toContain(
    '--background: #10141c;',
  );
  library.release();
});

test('a refused Settings pick restores the saved palette and the mode it forces', async () => {
  const library = holdThemeLibrary();
  const refusal = Promise.withResolvers<void>();
  onTestFinished(() => refusal.resolve());
  const opened = await openSignedOutHome(
    {
      'appearance.colorThemeLight': nightId,
      'appearance.colorThemeDark': nightId,
    },
    (endpoint) => {
      library.hold(endpoint);
      endpoint.answerLocal('me.settings.update', async () => {
        await refusal.promise;
        return Response.json(
          { defined: false, code: 'FORBIDDEN', message: 'This change was refused' },
          { status: 403 },
        );
      });
    },
  );
  await expect.poll(paintedAppearance).toEqual({ palette: nightId, dark: true, light: false });
  const previousPair = readPair();
  expect(previousPair).toEqual({
    pref: 'light',
    light: nightSlot,
    dark: nightSlot,
  });
  await openColorThemes(opened);
  await userEvent.click(
    await screen.findByRole('button', { name: 'Use Catppuccin Latte as the light theme' }),
  );
  await expect
    .poll(paintedAppearance)
    .toEqual({ palette: 'catppuccin-latte', dark: false, light: true });

  refusal.resolve();

  expect(await screen.findByRole('alert')).toHaveTextContent('Not saved');
  await expect.poll(paintedAppearance).toEqual({ palette: nightId, dark: true, light: false });
  expect(document.getElementById(SAVED_THEME_STYLE_ID)?.textContent).toContain(
    '--background: #10141c;',
  );
  expect(readPair()).toEqual(previousPair);
  expect(
    (await opened.endpoint.personalSettings.read()).settings['appearance.colorThemeLight'].value,
  ).toBe(nightId);
  library.release();
});

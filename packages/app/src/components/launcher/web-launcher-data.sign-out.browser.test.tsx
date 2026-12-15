import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { useDesktopSignOut } from '@/cloud-web/desktop-window/desktop-sign-out';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { COLOR_THEME_PAIR_STORAGE_KEY } from '@/lib/use-apply-config-color-theme';
import { LANGUAGE_CACHE_STORAGE_KEY } from '@/lib/use-apply-config-language';
import { useSignOut } from './use-sign-out';

const storedAppearance = {
  'ok-theme-v1': 'dark',
  [COLOR_THEME_PAIR_STORAGE_KEY]: JSON.stringify({
    pref: 'dark',
    light: { id: 'default', dark: false },
    dark: { id: 'dracula', dark: true },
  }),
  [LANGUAGE_CACHE_STORAGE_KEY]: JSON.stringify({ pref: 'fr', locale: 'fr', dir: 'ltr' }),
};

beforeEach(() => {
  for (const [name, value] of Object.entries(storedAppearance)) localStorage.setItem(name, value);
  localStorage.setItem('unrelated-browser-value', 'keep');
});

afterEach(() => {
  cleanup();
  for (const name of Object.keys(storedAppearance)) localStorage.removeItem(name);
  localStorage.removeItem('unrelated-browser-value');
  vi.unstubAllGlobals();
});

test('browser sign-out removes the three first-paint values before loading the sign-in page', async () => {
  const navigations = catchPageNavigations();
  vi.stubGlobal('fetch', async () => Response.json({ success: true }));
  const { result } = renderHook(() => useSignOut((href) => window.location.assign(href)));
  for (const [name, value] of Object.entries(storedAppearance)) {
    expect(localStorage.getItem(name)).toBe(value);
  }

  await act(async () => {
    expect(await result.current.signOut()).toBe('leaving');
  });

  expect(navigations).toHaveLength(1);
  expect(new URL(navigations[0].url).pathname).toBe('/');
  for (const name of Object.keys(storedAppearance)) expect(localStorage.getItem(name)).toBeNull();
  expect(localStorage.getItem('unrelated-browser-value')).toBe('keep');
});

test('desktop sign-out leaves all three first-paint values unchanged', async () => {
  const navigations = catchPageNavigations();
  const bridge = installDesktopBridgeStandIn({
    windowKind: 'main',
    answers: {
      signOut: () => ({ kind: 'signed-out', serverConfirmed: true, uploadsKept: false }),
    },
  });
  const { result } = renderHook(() => useDesktopSignOut(async () => {}));

  await act(async () => {
    expect(await result.current.signOut('discard')).toBe('leaving');
  });

  await expect.poll(() => navigations.length).toBe(1);
  expect(bridge.requests.signOut).toEqual([{ pending: 'discard' }]);
  for (const [name, value] of Object.entries(storedAppearance)) {
    expect(localStorage.getItem(name)).toBe(value);
  }
  expect(localStorage.getItem('unrelated-browser-value')).toBe('keep');
});

test('a desktop page using the browser sign-out path still keeps its appearance', async () => {
  const navigations = catchPageNavigations();
  installDesktopBridgeStandIn({ windowKind: 'main' });
  vi.stubGlobal('fetch', async () => Response.json({ success: true }));
  const { result } = renderHook(() => useSignOut((href) => window.location.assign(href)));

  await act(async () => {
    expect(await result.current.signOut()).toBe('leaving');
  });

  expect(navigations).toHaveLength(1);
  for (const [name, value] of Object.entries(storedAppearance)) {
    expect(localStorage.getItem(name)).toBe(value);
  }
});

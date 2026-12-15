import { DEFAULT_CUSTOM_SCHEME } from '@inkeep/openknowledge-core/theme/custom-theme';
import {
  type LocalSettingsThemeResource,
  SETTINGS_THEME_SCHEMA_VERSION,
} from '@inkeep/openknowledge-core/user-settings-api';
import { cleanup, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { cdp } from 'vitest/browser';
import {
  answerDesktopAccount,
  openTerminalWindow,
} from '@/cloud-web/desktop-window/desktop-window.test-helper';
import { personalSettingsStandIn } from '@/lib/data/clients/personal-settings-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';

const savedTheme: LocalSettingsThemeResource = {
  schemaVersion: SETTINGS_THEME_SCHEMA_VERSION,
  id: 'saved-harbor',
  etag: `"account.saved-harbor.${'a'.repeat(64)}"`,
  scheme: {
    ...DEFAULT_CUSTOM_SCHEME,
    name: 'Harbor',
    palette: { ...DEFAULT_CUSTOM_SCHEME.palette, base00: '#233447' },
  },
  createdAt: '2026-11-20T08:30:00.000Z',
};

test('the terminal uses the same appearance as the account or device and follows changes', async ({
  onTestFinished,
  signal,
}) => {
  startPageSessionAfresh();
  onTestFinished(async () => {
    cleanup();
    queryClient.clear();
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
  });
  await import('@/locales/es/messages.json');
  const account = personalSettingsStandIn({
    'appearance.theme': 'dark',
    'appearance.colorThemeDark': savedTheme.id,
    'appearance.language': 'es',
  });
  const device = personalSettingsStandIn({
    'appearance.theme': 'dark',
    'appearance.colorThemeDark': 'gruvbox',
    'appearance.language': 'en',
  });
  let signedIn = true;
  const terminal = openTerminalWindow({
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => signedIn);
      endpoint.answerLocal('me.settings.get', async () =>
        signedIn
          ? { ...(await account.read()), savedThemesInUse: [savedTheme] }
          : { ...(await device.read()), savedThemesInUse: [] },
      );
    },
  });
  const root = document.documentElement;
  await waitFor(() => expect(terminal.sessionListReads()).toBe(1));
  const surface = terminal.container.querySelector(':scope > div');
  await vi.waitFor(() => {
    expect(root).toHaveAttribute('lang', 'es');
    expect(root).toHaveClass('dark');
    expect(root).toHaveAttribute('data-color-theme', savedTheme.id);
    expect(surface).toHaveStyle('background-color: rgb(35, 52, 71)');
  });

  const fades: string[] = [];
  root.addEventListener(
    'transitionrun',
    (event) => {
      if (event.target === root && event.propertyName === '--background') {
        fades.push(event.propertyName);
      }
    },
    { signal },
  );
  await vi.waitFor(() =>
    expect(terminal.endpoint.connections.some(({ state }) => state === 'open')).toBe(true),
  );
  await import('@/locales/zh-Hans/messages.json');
  await account.set({
    'appearance.theme': 'light',
    'appearance.colorThemeLight': 'catppuccin-latte',
    'appearance.language': 'zh-Hans',
  });
  terminal.endpoint.sendEvent('settings');
  await vi.waitFor(() => {
    expect(root).toHaveAttribute('lang', 'zh-Hans');
    expect(root).toHaveClass('light');
    expect(root).toHaveAttribute('data-color-theme', 'catppuccin-latte');
    expect(surface).toHaveStyle('background-color: rgb(239, 241, 245)');
    expect(fades).toContain('--background');
  });

  signedIn = false;
  terminal.endpoint.sendEvent('account');
  await vi.waitFor(() => {
    expect(root).toHaveAttribute('lang', 'en');
    expect(root).toHaveClass('dark');
    expect(root).toHaveAttribute('data-color-theme', 'gruvbox');
    expect(surface).toHaveStyle('background-color: rgb(40, 40, 40)');
  });
  expect(terminal.sessionListReads()).toBe(1);
});

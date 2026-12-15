import { CloudServerSchema } from '@inkeep/openknowledge-core/names';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { ThemeProvider } from 'next-themes';
import { afterEach, expect, test } from 'vitest';
import { dynamicActivate } from '@/lib/activate-locale';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { createQueryClient } from '@/lib/data/query-client';
import { SIGNED_IN_SESSION_KEY } from '@/lib/data/query-roots';
import { i18n } from '@/lib/i18n';
import { LANGUAGE_CACHE_STORAGE_KEY } from '@/lib/use-apply-config-language';
import { ShellAccountSettings } from './ShellAccountSettings';
import { ShellCachedLanguage } from './ShellCachedLanguage';

afterEach(async () => {
  cleanup();
  localStorage.removeItem('ok-theme-v1');
  localStorage.removeItem(LANGUAGE_CACHE_STORAGE_KEY);
  document.documentElement.className = '';
  document.documentElement.removeAttribute('lang');
  document.documentElement.removeAttribute('dir');
  await dynamicActivate('en');
});

test('keeps the first-paint appearance until the personal read answers, then follows changed entries', async () => {
  await dynamicActivate('fr');
  document.documentElement.lang = 'fr';
  document.documentElement.dir = 'ltr';
  localStorage.setItem('ok-theme-v1', 'dark');
  localStorage.setItem(
    LANGUAGE_CACHE_STORAGE_KEY,
    JSON.stringify({ pref: 'fr', locale: 'fr', dir: 'ltr' }),
  );
  const endpoint = createLocalEndpointStandIn();
  await endpoint.personalSettings.set({ 'appearance.theme': 'light', 'appearance.language': 'es' });
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  endpoint.answerLocal('me.settings.get', async () => {
    reached.resolve();
    await release.promise;
    return endpoint.personalSettings.read();
  });
  endpoint.answerLocal('account.get', () => ({
    kind: 'signed_out',
    cloudOrigin: location.origin,
  }));
  const connections = createDesktopClients({
    cloudServer: CloudServerSchema.parse(location.origin),
    ...endpoint.inputs,
  });
  installClients(connections);
  const queries = createQueryClient();
  queries.setQueryData(SIGNED_IN_SESSION_KEY, { status: 'signed-out' });
  const view = render(
    <QueryClientProvider client={queries}>
      <ThemeProvider attribute="class" defaultTheme="system" enableSystem storageKey="ok-theme-v1">
        <ShellAccountSettings>
          <ShellCachedLanguage />
        </ShellAccountSettings>
      </ThemeProvider>
    </QueryClientProvider>,
  );
  try {
    await reached.promise;
    await waitFor(() => expect(document.documentElement.classList.contains('dark')).toBe(true));
    expect(i18n.locale).toBe('fr');
    expect(document.documentElement.lang).toBe('fr');
    await import('@/locales/es/messages.json');
    release.resolve();
    await waitFor(() => {
      expect(document.documentElement.classList.contains('light')).toBe(true);
      expect(document.documentElement.lang).toBe('es');
    });
    expect(i18n.locale).toBe('es');
    expect(localStorage.getItem('ok-theme-v1')).toBe('light');
    expect(JSON.parse(localStorage.getItem(LANGUAGE_CACHE_STORAGE_KEY) ?? 'null')).toEqual({
      pref: 'es',
      locale: 'es',
      dir: 'ltr',
    });
    await import('@/locales/ar/messages.json');
    await endpoint.personalSettings.set({
      'appearance.theme': 'dark',
      'appearance.language': 'ar',
    });
    act(() => endpoint.sendEvent('settings'));
    await waitFor(() => {
      expect(document.documentElement.classList.contains('dark')).toBe(true);
      expect(document.documentElement.lang).toBe('ar');
      expect(document.documentElement.dir).toBe('rtl');
    });
    expect(i18n.locale).toBe('ar');
  } finally {
    release.resolve();
    view.unmount();
    queries.clear();
  }
});

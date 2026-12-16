import { QueryClientProvider } from '@tanstack/react-query';
import { waitFor } from '@testing-library/react';
import { ThemeProvider } from 'next-themes';
import { expect, test, vi } from 'vitest';
import { cdp } from 'vitest/browser';
import { shownNoticeCards } from '@/components/ui/base-toast.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { COLOR_THEME_PAIR_STORAGE_KEY } from '@/lib/use-apply-config-color-theme';
import { LANGUAGE_CACHE_STORAGE_KEY } from '@/lib/use-apply-config-language';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { DocumentHostRoot } from './desktop-root-app';
import { BannerToaster, closeBannerToasts } from './header-banner-toast.test-helper';

async function emulateColorScheme(scheme: 'light' | 'dark') {
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'prefers-color-scheme', value: scheme },
      { name: 'prefers-reduced-motion', value: 'no-preference' },
    ],
  });
}

test('the local editor speaks the browser language and fades with its color scheme', async ({
  onTestFinished,
  signal,
}) => {
  const realFetch = window.fetch.bind(window);
  const fetch = vi
    .spyOn(window, 'fetch')
    .mockImplementation((input, init) =>
      input === '/v1/brains/local/bootstrap'
        ? Promise.resolve(Response.json({ collabUrl: null }))
        : realFetch(input, init),
    );
  const browser = cdp();
  onTestFinished(async () => {
    await closeBannerToasts();
    fetch.mockRestore();
    queryClient.clear();
    await browser.send('Emulation.setUserAgentOverride', { userAgent: '' });
    await browser.send('Emulation.setEmulatedMedia', { features: [] });
  });
  await browser.send('Emulation.setUserAgentOverride', {
    userAgent: navigator.userAgent,
    acceptLanguage: 'zh-CN',
  });
  expect(navigator.languages[0]).toBe('zh-CN');
  await emulateColorScheme('light');
  const root = document.documentElement;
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
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider attribute="class" defaultTheme="system" enableSystem storageKey="ok-theme-v1">
        <BannerToaster />
        <DocumentHostRoot launcherShell={false} pathname="/" search="" />
      </ThemeProvider>
    </QueryClientProvider>,
  );

  const status = await waitFor(() => {
    const shown = shownNoticeCards().find((card) => card.dataset.type === 'info');
    if (!shown) throw new Error('the connecting banner is not shown yet');
    return shown;
  });
  await vi.waitFor(() => {
    expect(root).toHaveAttribute('lang', 'zh-Hans');
    expect(status).toHaveTextContent('正在连接——等待协作服务器');
    expect(root).toHaveClass('light');
  });
  expect(fades).toEqual([]);

  await emulateColorScheme('dark');
  await vi.waitFor(() => {
    expect(root).toHaveClass('dark');
    expect(fades).toEqual(['--background']);
  });
  for (const cache of ['ok-theme-v1', COLOR_THEME_PAIR_STORAGE_KEY]) {
    expect(localStorage.getItem(cache)).toBeNull();
  }
  expect(JSON.parse(localStorage.getItem(LANGUAGE_CACHE_STORAGE_KEY) ?? 'null')).toEqual({
    pref: 'system',
    locale: 'zh-Hans',
    dir: 'ltr',
  });
});

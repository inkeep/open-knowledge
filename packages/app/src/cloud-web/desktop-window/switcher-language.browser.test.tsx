import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { dynamicActivate } from '@/lib/activate-locale';
import { queryClient } from '@/lib/data/query-client';
import { applyLanguageToDom, LANGUAGE_CACHE_STORAGE_KEY } from '@/lib/use-apply-config-language';
import { answerDesktopAccount, openDesktopWindow } from './desktop-window.test-helper';

afterEach(async () => {
  cleanup();
  queryClient.clear();
  await dynamicActivate('en');
  applyLanguageToDom({ preference: 'en', locale: 'en' });
  localStorage.removeItem(LANGUAGE_CACHE_STORAGE_KEY);
});

const switcherNames = {
  en: 'This computer. Switch workspace',
  ko: '이 컴퓨터. 워크스페이스 전환',
};

test.each([
  { from: 'en', to: 'ko' },
  { from: 'ko', to: 'en' },
] as const)(
  'updates the mounted switcher when the device language changes from $from to $to',
  async ({ from, to }) => {
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(1280, 800);
    await dynamicActivate(from);
    applyLanguageToDom({ preference: from, locale: from });

    const settingsRead = Promise.withResolvers<void>();
    onTestFinished(() => settingsRead.resolve());
    const opened = await openDesktopWindow({
      windowKind: 'main',
      startAddress: '/this-device/',
      members: { platform: 'linux' },
      prepare(endpoint) {
        answerDesktopAccount(endpoint, () => false);
        const seeded = endpoint.personalSettings.set({ 'appearance.language': to });
        endpoint.answerLocal('me.settings.get', async () => {
          await seeded;
          await settingsRead.promise;
          return endpoint.personalSettings.read();
        });
      },
    });
    await opened.shownAt('/this-device/');
    const switcher = await screen.findByRole('button', { name: switcherNames[from] });

    await import('@/locales/ko/messages.json');
    settingsRead.resolve();
    await expect.poll(() => document.documentElement.lang).toBe(to);
    await waitFor(() => expect(switcher).toHaveAccessibleName(switcherNames[to]));
    expect(screen.getByRole('button', { name: switcherNames[to] })).toBe(switcher);
  },
);

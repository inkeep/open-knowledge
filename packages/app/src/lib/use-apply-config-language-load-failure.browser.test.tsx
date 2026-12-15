import type { LanguagePreference, SupportedLocale } from '@inkeep/openknowledge-core';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNoticeCards } from '@/components/ui/base-toast.test-helper';
import { toast } from '@/lib/toast';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { dynamicActivate } from './activate-locale';
import { i18n } from './i18n';
import { LANGUAGE_CACHE_STORAGE_KEY, useApplyConfigLanguage } from './use-apply-config-language';

const READING = 'es';
const WORKING = 'fr';

const refusals = new Map<SupportedLocale, number>();

function refuseWhilePending(locale: SupportedLocale): boolean {
  const left = refusals.get(locale) ?? 0;
  if (left <= 0) return false;
  refusals.set(locale, left - 1);
  return true;
}

const CHUNK_UNREACHABLE = 'Failed to fetch dynamically imported module';

vi.doMock('@/locales/zh-Hans/messages.json', async () => {
  if (refuseWhilePending('zh-Hans')) throw new Error(CHUNK_UNREACHABLE);
  return await vi.importActual('@/locales/zh-Hans/messages.json');
});
vi.doMock('@/locales/zh-Hant/messages.json', async () => {
  if (refuseWhilePending('zh-Hant')) throw new Error(CHUNK_UNREACHABLE);
  return await vi.importActual('@/locales/zh-Hant/messages.json');
});
vi.doMock('@/locales/hi/messages.json', async () => {
  if (refuseWhilePending('hi')) throw new Error(CHUNK_UNREACHABLE);
  return await vi.importActual('@/locales/hi/messages.json');
});
vi.doMock('@/locales/bn/messages.json', async () => {
  if (refuseWhilePending('bn')) throw new Error(CHUNK_UNREACHABLE);
  return await vi.importActual('@/locales/bn/messages.json');
});
vi.doMock('@/locales/id/messages.json', async () => {
  if (refuseWhilePending('id')) throw new Error(CHUNK_UNREACHABLE);
  return await vi.importActual('@/locales/id/messages.json');
});
vi.doMock('@/locales/pt-BR/messages.json', async () => {
  if (refuseWhilePending('pt-BR')) throw new Error(CHUNK_UNREACHABLE);
  return await vi.importActual('@/locales/pt-BR/messages.json');
});

function LanguageHarness({ preference }: { preference: LanguagePreference }) {
  useApplyConfigLanguage({ preference, userConfigSynced: true });
  return null;
}

function tree(preference: LanguagePreference) {
  return (
    <>
      <BaseToaster />
      <LanguageHarness preference={preference} />
    </>
  );
}

async function renderHarness(preference: LanguagePreference) {
  let rendered!: ReturnType<typeof render>;
  await act(async () => {
    rendered = render(tree(preference));
  });
  return rendered;
}

const SETTLE = { timeout: 10_000 };

const awaitNotice = () => screen.findByRole('button', { name: 'Recargar' }, SETTLE);

const painted = () => ({
  lang: document.documentElement.getAttribute('lang'),
  dir: document.documentElement.getAttribute('dir'),
});

const cached = () =>
  JSON.parse(localStorage.getItem(LANGUAGE_CACHE_STORAGE_KEY) ?? 'null') as unknown;

beforeEach(async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  await act(async () => {
    await dynamicActivate(READING);
  });
  document.documentElement.lang = READING;
  document.documentElement.dir = 'ltr';
  localStorage.setItem(
    LANGUAGE_CACHE_STORAGE_KEY,
    JSON.stringify({ pref: READING, locale: READING, dir: 'ltr' }),
  );
  refusals.clear();
});

afterEach(async () => {
  act(() => {
    toast.clearAll();
  });
  for (let round = 0; round < 5 && vi.getTimerCount() > 0; round += 1) {
    await act(async () => {
      await vi.runAllTimersAsync();
    });
  }
  cleanup();
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  localStorage.clear();
  document.documentElement.removeAttribute('lang');
  document.documentElement.removeAttribute('dir');
});

describe('a catalog that never arrives', () => {
  test('leaves the interface in the language the user was already reading', async () => {
    refusals.set('zh-Hans', 1);

    await renderHarness('zh-Hans');
    await awaitNotice();

    expect(i18n.locale).toBe(READING);
    expect(painted()).toEqual({ lang: READING, dir: 'ltr' });
  });

  test('does not seed the next launch with a language that never loaded', async () => {
    refusals.set('zh-Hant', 1);

    await renderHarness('zh-Hant');
    await awaitNotice();

    expect(cached()).toEqual({ pref: READING, locale: READING, dir: 'ltr' });
  });

  test('two languages failing in a row leave one notice, not a pile', async () => {
    refusals.set('hi', 1);
    refusals.set('bn', 1);

    const { rerender } = await renderHarness('hi');
    await screen.findByText(/hindi/i, {}, SETTLE);
    await act(async () => {
      rerender(tree('bn'));
    });
    await waitFor(() => {
      expect(screen.queryByText(/bengalí/i)).not.toBeNull();
      expect(shownNoticeCards()).toHaveLength(1);
    }, SETTLE);
    expect(i18n.locale).toBe(READING);
  });

  test('a failure the user has already moved past says nothing', async () => {
    refusals.set('id', 1);

    const { rerender } = await renderHarness('id');
    await act(async () => {
      rerender(tree(WORKING));
    });

    await waitFor(() => {
      expect(i18n.locale).toBe(WORKING);
    }, SETTLE);
    expect(shownNoticeCards()).toHaveLength(0);
  });

  test('a different language that works clears the notice about the one that did not', async () => {
    refusals.set('pt-BR', 1);

    const { rerender } = await renderHarness('pt-BR');
    await awaitNotice();

    await act(async () => {
      rerender(tree(WORKING));
    });

    await waitFor(() => {
      expect(i18n.locale).toBe(WORKING);
    }, SETTLE);
    await waitFor(() => {
      expect(shownNoticeCards()).toHaveLength(0);
    }, SETTLE);
    expect(painted()).toEqual({ lang: WORKING, dir: 'ltr' });
  });
});

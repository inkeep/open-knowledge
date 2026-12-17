import type { LanguagePreference } from '@inkeep/openknowledge-core';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, test } from 'vitest';
import { dynamicActivate } from './activate-locale';
import { activatePseudoLocale, isPseudoLocaleRequested } from './dev-pseudo-locale';
import { i18n } from './i18n';
import { LANGUAGE_CACHE_STORAGE_KEY, useApplyConfigLanguage } from './use-apply-config-language';

function LanguageHarness({
  preference,
  userConfigSynced,
}: {
  preference: LanguagePreference | undefined;
  userConfigSynced: boolean;
}) {
  useApplyConfigLanguage({ preference, userConfigSynced });
  return null;
}

async function renderHarness(preference: LanguagePreference, userConfigSynced: boolean) {
  return act(async () =>
    render(<LanguageHarness preference={preference} userConfigSynced={userConfigSynced} />),
  );
}

const originalUrl = location.href;
const originalHistoryState = history.state;

function requestPseudoLocale(): void {
  const url = new URL(originalUrl);
  url.searchParams.set('lang', 'pseudo');
  history.replaceState(originalHistoryState, '', url);
}

beforeAll(async () => {
  for (const locale of ['es', 'zh-Hans'] as const) await dynamicActivate(locale);
  await activatePseudoLocale();
  await dynamicActivate('en');
});

afterEach(async () => {
  cleanup();
  history.replaceState(originalHistoryState, '', originalUrl);
  document.documentElement.removeAttribute('lang');
  document.documentElement.removeAttribute('dir');
  localStorage.removeItem(LANGUAGE_CACHE_STORAGE_KEY);
  await dynamicActivate('en');
});

describe('useApplyConfigLanguage — pseudolocale', () => {
  test('a requested pseudolocale outranks the configured language', async () => {
    requestPseudoLocale();

    await renderHarness('es', true);

    await expect.poll(() => i18n.locale).toBe('pseudo');
  });

  test('the instrument does not wait for the config layer to load', async () => {
    requestPseudoLocale();

    await renderHarness('es', false);

    await expect.poll(() => i18n.locale).toBe('pseudo');
  });

  test('production mode speaks the configured language even when handed the parameter', async ({
    onTestFinished,
  }) => {
    requestPseudoLocale();
    expect(isPseudoLocaleRequested()).toBe(true);

    const env = import.meta.env;
    const originalProd = env.PROD;
    onTestFinished(() => {
      Reflect.set(env, 'PROD', originalProd);
    });
    expect(Reflect.set(env, 'PROD', true)).toBe(true);
    expect(isPseudoLocaleRequested()).toBe(false);

    await renderHarness('es', true);

    expect(i18n.locale).toBe('es');
  });

  test('it leaves nothing behind, so the next load speaks the configured language', async () => {
    requestPseudoLocale();
    const { rerender } = await renderHarness('es', true);
    await expect.poll(() => i18n.locale).toBe('pseudo');

    expect(document.documentElement.getAttribute('lang')).toBeNull();
    expect(localStorage.getItem(LANGUAGE_CACHE_STORAGE_KEY)).toBeNull();

    history.replaceState(originalHistoryState, '', originalUrl);
    await act(async () => {
      rerender(<LanguageHarness preference="zh-Hans" userConfigSynced />);
    });

    expect(i18n.locale).toBe('zh-Hans');
  });
});

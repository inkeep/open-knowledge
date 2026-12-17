import type { LanguagePreference } from '@inkeep/openknowledge-core';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, assert, describe, expect, test } from 'vitest';
import { dynamicActivate } from './activate-locale';
import { i18n } from './i18n';
import { LANGUAGE_CACHE_STORAGE_KEY, useApplyConfigLanguage } from './use-apply-config-language';

function LanguageHarness({ preference }: { preference: LanguagePreference }) {
  useApplyConfigLanguage({ preference, userConfigSynced: true });
  return null;
}

afterEach(async () => {
  cleanup();
  document.documentElement.removeAttribute('lang');
  document.documentElement.removeAttribute('dir');
  localStorage.removeItem(LANGUAGE_CACHE_STORAGE_KEY);
  await dynamicActivate('en');
});

describe('useApplyConfigLanguage — a torn-down load', () => {
  test('does not paint the language it was fetching', async () => {
    const { lang, dir } = document.documentElement;
    const { unmount } = render(<LanguageHarness preference="hi" />);
    expect(i18n.locale).toBe('en');
    unmount();

    await act(async () => {
      await dynamicActivate('hi');
    });
    expect(i18n.locale).toBe('hi');

    expect(document.documentElement.lang).toBe(lang);
    expect(document.documentElement.dir).toBe(dir);
    expect(localStorage.getItem(LANGUAGE_CACHE_STORAGE_KEY)).toBeNull();
  });
});

describe('useApplyConfigLanguage — a language changed mid-load', () => {
  test('paints the language that won, not the one still arriving', async () => {
    await dynamicActivate('es');
    await dynamicActivate('en');

    const { rerender } = render(<LanguageHarness preference="bn" />);
    expect(i18n.locale).toBe('en');
    rerender(<LanguageHarness preference="es" />);

    await act(async () => {
      await import('@/locales/bn/messages.json');
    });

    expect(i18n.locale).toBe('es');
    expect(document.documentElement.lang).toBe('es');
    expect(document.documentElement.dir).toBe('ltr');
    const cached = localStorage.getItem(LANGUAGE_CACHE_STORAGE_KEY);
    assert(cached, 'the applied language was cached');
    expect(JSON.parse(cached)).toEqual({ pref: 'es', locale: 'es', dir: 'ltr' });
  });
});

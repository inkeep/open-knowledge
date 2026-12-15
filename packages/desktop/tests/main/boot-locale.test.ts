import { describe, expect, test } from 'vitest';
import {
  describeDesktopLanguage,
  resolveDesktopLocaleForPushed,
  resolveDesktopLocaleFrom,
} from '../../src/main/boot-locale.ts';

describe('locale resolution from main’s held preference', () => {
  test('a stored choice wins over the OS languages', () => {
    const preference = 'es' as const;
    expect(
      resolveDesktopLocaleForPushed(preference, {
        preferredSystemLanguages: () => ['fr-FR'],
        env: {},
      }),
    ).toBe('es');
  });

  test('the system sentinel follows the OS preferred-language list', () => {
    const preference = 'system' as const;
    expect(
      resolveDesktopLocaleForPushed(preference, {
        preferredSystemLanguages: () => ['zh-TW', 'en-US'],
        env: {},
      }),
    ).toBe('zh-Hant');
  });

  test('OPENKNOWLEDGE_LANG outranks both the stored choice and the OS', () => {
    const preference = 'es' as const;
    expect(
      resolveDesktopLocaleForPushed(preference, {
        preferredSystemLanguages: () => ['fr-FR'],
        env: { OPENKNOWLEDGE_LANG: 'zh-Hant' },
      }),
    ).toBe('zh-Hant');
  });

  test('OPENKNOWLEDGE_LANG reaches an enumerated locale the picker does not offer', () => {
    const preference = 'system';
    expect(
      resolveDesktopLocaleForPushed(preference, {
        preferredSystemLanguages: () => [],
        env: { OPENKNOWLEDGE_LANG: 'bn' },
      }),
    ).toBe('bn');
  });

  test('a garbage OPENKNOWLEDGE_LANG falls through instead of throwing', () => {
    const preference = 'es' as const;
    expect(
      resolveDesktopLocaleForPushed(preference, {
        preferredSystemLanguages: () => ['fr-FR'],
        env: { OPENKNOWLEDGE_LANG: 'zh_TW.UTF-8' },
      }),
    ).toBe('es');
  });

  test('falls back to English when nothing matches', () => {
    const preference = 'system';
    expect(
      resolveDesktopLocaleForPushed(preference, {
        preferredSystemLanguages: () => ['ja-JP'],
        env: {},
      }),
    ).toBe('en');
  });

  test('an OS language whose layout is unfinished is not guessed into', () => {
    const preference = 'system';
    expect(
      resolveDesktopLocaleForPushed(preference, {
        preferredSystemLanguages: () => ['ar-EG'],
        env: {},
      }),
    ).toBe('en');
  });

  test('but asking for that language by name still reaches it', () => {
    const preference = 'ar' as const;
    expect(
      resolveDesktopLocaleForPushed(preference, {
        preferredSystemLanguages: () => ['en-US'],
        env: {},
      }),
    ).toBe('ar');
    expect(
      resolveDesktopLocaleForPushed(preference, {
        preferredSystemLanguages: () => ['en-US'],
        env: { OPENKNOWLEDGE_LANG: 'ur' },
      }),
    ).toBe('ur');
  });
});

describe('resolveDesktopLocaleFrom', () => {
  test('re-resolves a pushed preference without touching disk', () => {
    expect(
      resolveDesktopLocaleFrom({
        storedPreference: 'system',
        override: undefined,
        preferredSystemLanguages: ['zh-Hans-FI'],
      }),
    ).toBe('zh-Hans');
    expect(
      resolveDesktopLocaleFrom({
        storedPreference: 'zh-Hant',
        override: undefined,
        preferredSystemLanguages: ['en-US'],
      }),
    ).toBe('zh-Hant');
  });

  test('an empty OS list still resolves rather than throwing', () => {
    expect(
      resolveDesktopLocaleFrom({
        storedPreference: 'system',
        override: undefined,
        preferredSystemLanguages: [],
      }),
    ).toBe('en');
  });

  test('holds back the unfinished-layout locales on the pushed path too', () => {
    expect(
      resolveDesktopLocaleFrom({
        storedPreference: 'system',
        override: undefined,
        preferredSystemLanguages: ['ur-PK', 'es-ES'],
      }),
    ).toBe('es');
    expect(
      resolveDesktopLocaleFrom({
        storedPreference: 'ur',
        override: undefined,
        preferredSystemLanguages: ['en-US'],
      }),
    ).toBe('ur');
  });
});

describe('resolveDesktopLocaleForPushed', () => {
  test('answers with the main process’s held preference', () => {
    const deps = { preferredSystemLanguages: () => ['en-US'], env: {} };

    expect(resolveDesktopLocaleForPushed('es', deps)).toBe('es');
  });

  test('keeps the system sentinel following the OS rather than freezing a tag', () => {
    expect(
      resolveDesktopLocaleForPushed('system', {
        preferredSystemLanguages: () => ['zh-TW'],
        env: {},
      }),
    ).toBe('zh-Hant');
  });

  test('the override tier still outranks a pushed preference', () => {
    expect(
      resolveDesktopLocaleForPushed('es', {
        preferredSystemLanguages: () => ['en-US'],
        env: { OPENKNOWLEDGE_LANG: 'fr' },
      }),
    ).toBe('fr');
  });
});

describe('describeDesktopLanguage', () => {
  const OS_LIST = ['en-US'];
  const deps = {
    preferredSystemLanguages: () => OS_LIST,
    env: {},
  };

  test('reports the held choice unresolved, beside what it resolved to', () => {
    const preference = 'zh-Hant' as const;

    expect(describeDesktopLanguage({ preference, ...deps })).toEqual({
      preference: 'zh-Hant',
      locale: 'zh-Hant',
      source: 'explicit',
      systemLanguages: OS_LIST,
    });
  });

  test('a system preference carries the resolved locale and the list it matched', () => {
    const language = describeDesktopLanguage({
      preference: 'system',
      preferredSystemLanguages: () => ['es-ES', 'en-US'],
      env: {},
    });

    expect(language.preference).toBe('system');
    expect(language.locale).toBe('es');
    expect(language.source).toBe('system');
    expect(language.systemLanguages).toEqual(['es-ES', 'en-US']);
  });

  test('reports the main process’s current preference', () => {
    const language = describeDesktopLanguage({
      preference: 'fr',
      ...deps,
    });

    expect(language.preference).toBe('fr');
    expect(language.locale).toBe('fr');
  });

  test('an override is named as the tier that decided, keeping the stored choice visible', () => {
    const preference = 'es' as const;

    const language = describeDesktopLanguage({
      preference,
      preferredSystemLanguages: () => OS_LIST,
      env: { OPENKNOWLEDGE_LANG: 'fr' },
    });

    expect(language.locale).toBe('fr');
    expect(language.source).toBe('override');
    expect(language.preference).toBe('es');
  });
});

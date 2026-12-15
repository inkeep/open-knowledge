import { homedir } from 'node:os';
import {
  AUTO_DETECTABLE_LOCALES,
  type LanguagePreference,
  type LocaleSource,
  resolveLocale,
  SUPPORTED_LOCALES,
  type SupportedLocale,
} from '@inkeep/openknowledge-core';
import { type LocaleEnvironment, readNodeLocaleSignal } from '@inkeep/openknowledge-core/server';

import { cliSettingsAtStart } from './settings-at-start.ts';

export interface LanguageMetadata {
  preference: LanguagePreference;
  locale: SupportedLocale;
  source: LocaleSource;
  systemLanguages: readonly string[];
}

export function defaultReadLanguage({
  home = homedir(),
  env = process.env,
}: {
  home?: string;
  env?: LocaleEnvironment;
} = {}): LanguageMetadata {
  return reportLanguage(
    cliSettingsAtStart(['appearance.language'], home)['appearance.language'],
    env,
  );
}

export function reportLanguage(
  preference: LanguagePreference,
  env: LocaleEnvironment = process.env,
): LanguageMetadata {
  const { override, preferenceList } = readNodeLocaleSignal(env);
  const { locale, source } = resolveLocale({
    override,
    storedPreference: preference,
    supportedLocales: SUPPORTED_LOCALES,
    preferenceList,
    autoDetectableLocales: AUTO_DETECTABLE_LOCALES,
  });
  return { preference, locale, source, systemLanguages: preferenceList };
}

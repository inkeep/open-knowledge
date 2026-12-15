import type { LanguageMetadata } from '@inkeep/openknowledge';
import {
  AUTO_DETECTABLE_LOCALES,
  asBcp47Tag,
  type LanguagePreference,
  type LocaleResolution,
  resolveLocale,
  SUPPORTED_LOCALES,
  type SupportedLocale,
  toBcp47Tags,
} from '@inkeep/openknowledge-core';
import { LOCALE_OVERRIDE_ENV_VAR } from '@inkeep/openknowledge-core/server';

export interface DesktopLocaleDeps {
  readonly preferredSystemLanguages: () => readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
}

export function resolveDesktopLocaleForPushed(
  preference: LanguagePreference,
  deps: DesktopLocaleDeps,
): SupportedLocale {
  return resolveDesktopLocaleFrom({
    storedPreference: preference,
    override: deps.env[LOCALE_OVERRIDE_ENV_VAR],
    preferredSystemLanguages: deps.preferredSystemLanguages(),
  });
}

interface DesktopLocaleInputs {
  readonly storedPreference: LanguagePreference;
  readonly override: string | undefined;
  readonly preferredSystemLanguages: readonly string[];
}

function resolveDesktopLocaleResolution(inputs: DesktopLocaleInputs): LocaleResolution {
  return resolveLocale({
    override: (inputs.override === undefined ? null : asBcp47Tag(inputs.override)) ?? undefined,
    storedPreference: inputs.storedPreference,
    preferenceList: toBcp47Tags(inputs.preferredSystemLanguages),
    supportedLocales: SUPPORTED_LOCALES,
    autoDetectableLocales: AUTO_DETECTABLE_LOCALES,
  });
}

export function resolveDesktopLocaleFrom(inputs: DesktopLocaleInputs): SupportedLocale {
  return resolveDesktopLocaleResolution(inputs).locale;
}

export function describeDesktopLanguage(
  deps: DesktopLocaleDeps & { readonly preference: LanguagePreference },
): LanguageMetadata {
  const storedPreference = deps.preference;
  const preferredSystemLanguages = deps.preferredSystemLanguages();
  const { locale, source } = resolveDesktopLocaleResolution({
    storedPreference,
    override: deps.env[LOCALE_OVERRIDE_ENV_VAR],
    preferredSystemLanguages,
  });
  return {
    preference: storedPreference,
    locale,
    source,
    systemLanguages: preferredSystemLanguages,
  };
}

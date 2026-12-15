import type { OkSpellingLanguagesQueryResult } from '@inkeep/openknowledge-core/desktop-bridge';

import { getLogger } from './desktop-logger.ts';

interface SpellingEngine {
  readonly availableSpellCheckerLanguages: readonly string[];
  setSpellCheckerLanguages(languages: string[]): void;
  setSpellCheckerEnabled(enabled: boolean): void;
}

export type SpellingLanguageChange =
  | { readonly kind: 'keep' }
  | { readonly kind: 'set'; readonly languages: readonly string[] }
  | { readonly kind: 'reset' };

function selectedLanguages(
  change: Exclude<SpellingLanguageChange, { readonly kind: 'keep' }>,
  offered: readonly string[],
  locale: string,
): readonly string[] {
  const system = offered.includes(locale) ? [locale] : [];
  switch (change.kind) {
    case 'set':
      return change.languages.length === 0
        ? system
        : change.languages.filter((code) => offered.includes(code));
    case 'reset':
      return system.length > 0 ? system : ['en-US'];
  }
}

export function applySpelling(
  engine: SpellingEngine,
  platform: NodeJS.Platform,
  locale: string,
  enabled: boolean,
  change: SpellingLanguageChange,
): void {
  if (platform !== 'darwin' && change.kind !== 'keep') {
    try {
      const selected = selectedLanguages(change, engine.availableSpellCheckerLanguages, locale);
      if (selected.length > 0) engine.setSpellCheckerLanguages([...new Set(selected)]);
    } catch (err) {
      getLogger('spellcheck-languages').warn({ err }, 'could not apply spelling languages');
    }
  }
  engine.setSpellCheckerEnabled(enabled);
}

export function querySpellingLanguages(
  engine: Pick<SpellingEngine, 'availableSpellCheckerLanguages'>,
  locale: string,
): OkSpellingLanguagesQueryResult {
  try {
    const available = engine.availableSpellCheckerLanguages;
    return {
      kind: 'spelling-languages-query',
      ok: true,
      state: { available, defaults: [available.includes(locale) ? locale : 'en-US'] },
    };
  } catch (err) {
    getLogger('spellcheck-languages').warn({ err }, 'could not read spelling languages');
    return { kind: 'spelling-languages-query', ok: false, reason: 'engine-error' };
  }
}

import { expectTypeOf } from 'vitest';
import type { LanguagePreference } from '../i18n/locales.ts';
import type { BackgroundHostPaths } from './paths.ts';
import { readSettingsAtStart } from './personal-settings.ts';

declare const paths: BackgroundHostPaths;
const read = readSettingsAtStart(paths, ['appearance.theme', 'spelling.languages']);
expectTypeOf(read.values).toEqualTypeOf<{
  readonly 'appearance.theme': 'light' | 'dark' | 'system';
  readonly 'spelling.languages': string[];
}>();
// @ts-expect-error Brain settings have no device startup authority.
readSettingsAtStart(paths, ['validation.links']);

declare const subset: readonly ('spelling.languages' | 'appearance.language')[];
expectTypeOf(readSettingsAtStart(paths, subset).values['spelling.languages']).toEqualTypeOf<
  string[] | undefined
>();
declare const one: 'spelling.languages' | 'appearance.theme';
expectTypeOf(readSettingsAtStart(paths, [one]).values['spelling.languages']).toEqualTypeOf<
  string[] | undefined
>();

declare const startup:
  | readonly ['appearance.language']
  | readonly ['appearance.language', 'slides.enabled'];
const conditional = readSettingsAtStart(paths, startup);
expectTypeOf(conditional.values['slides.enabled']).toEqualTypeOf<boolean | undefined>();
expectTypeOf(conditional.values['appearance.language']).toEqualTypeOf<LanguagePreference>();

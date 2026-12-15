import { expect, test } from 'vitest';
import { querySpellingLanguages } from '../../src/main/spellcheck-languages.ts';
import {
  asMenuRendererSnapshot,
  asSpellingLanguagesQueryResult,
} from '../../src/shared/menu-dispatch-results.ts';

test('native language metadata reaches the picker and cannot pose as a menu snapshot', () => {
  const reply = querySpellingLanguages({ availableSpellCheckerLanguages: ['en-US', 'vi'] }, 'vi');
  expect(asSpellingLanguagesQueryResult(reply)).toEqual({
    kind: 'spelling-languages-query',
    ok: true,
    state: { available: ['en-US', 'vi'], defaults: ['vi'] },
  });
  expect(asMenuRendererSnapshot(reply)).toBeUndefined();
});

test('a menu action with no payload cannot pose as language metadata', () => {
  expect(asMenuRendererSnapshot(undefined)).toBeUndefined();
  expect(() => asSpellingLanguagesQueryResult(undefined)).toThrow(
    'expected spelling-languages-query',
  );
});

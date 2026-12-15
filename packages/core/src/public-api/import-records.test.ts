import { describe, expect, test } from 'vitest';
import { publishedImportPathReason } from './import-records.ts';

describe('the path reason a refused import publishes', () => {
  test.each([
    ['invalid-path', 'invalid_path'],
    ['reserved-path', 'reserved_path'],
    ['secret-path', 'secret_path'],
    ['ignored-path', 'ignored_path'],
    ['case-clash', 'case_clash'],
    ['name-collision', 'name_collision'],
  ] as const)('a refusal for %s is published as %s', (internal, published) => {
    expect(publishedImportPathReason(internal)).toBe(published);
  });

  test.each([['invalid-name'], ['too-large'], ['invalid-created-at']] as const)(
    'a refusal for %s, which has no published import reason, publishes none',
    (internal) => {
      expect(publishedImportPathReason(internal)).toBeUndefined();
    },
  );
});

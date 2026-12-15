import { describe, expect, test } from 'vitest';
import { normalizeKey } from './normalized-index.ts';

const ID = '0123456789abcdef0123456789abcdef';

describe('normalizeKey', () => {
  test('folds an encoded, id-suffixed link target and its spaced filename to the same key', () => {
    const link = `Garden%20Club%20Spring%20Planting%20Guide%20${ID}.md`;
    const file = `Garden Club Spring Planting Guide ${ID}.md`;
    expect(normalizeKey(link)).toBe(normalizeKey(file));
    expect(normalizeKey(file)).toBe('garden club spring planting guide');
  });

  test('strips Notion-illegal punctuation kept in titles but not filenames', () => {
    expect(normalizeKey('What are the perils (today)?')).toBe('what are the perils today');
  });

  test('matches on the last path segment for relative links', () => {
    expect(normalizeKey(`../db/Content Plan ${ID}.md`)).toBe('content plan');
  });

  test('tolerates malformed percent-encoding without throwing', () => {
    expect(normalizeKey('bad%zzname.md')).toBe('bad%zzname');
  });
});

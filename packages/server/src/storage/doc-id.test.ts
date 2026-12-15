import { describe, expect, test } from 'vitest';
import { type DocId, docIdToString, parseDocId } from './doc-id.ts';

describe('DocId mint and unwrap', () => {
  test('unwrapping a minted id returns the original string', () => {
    for (const raw of ['notes/index', 'a', 'deeply/nested/folder/doc', '2026-07-27-thing']) {
      expect(docIdToString(parseDocId(raw))).toBe(raw);
    }
  });

  test('minting preserves the exact string, including unusual characters', () => {
    const raw = 'weird name/with spaces & (parens).md';
    expect(docIdToString(parseDocId(raw))).toBe(raw);
  });

  test('ids from equal strings collide in value-keyed collections', () => {
    const byId = new Map<DocId, string>();
    byId.set(parseDocId('deeply/nested/doc'), 'first');
    byId.set(parseDocId('deeply/nested/doc'), 'second');
    expect(byId.size).toBe(1);
    expect(byId.get(parseDocId('deeply/nested/doc'))).toBe('second');

    const distinct = new Set<DocId>([parseDocId('a'), parseDocId('a'), parseDocId('b')]);
    expect(distinct.size).toBe(2);
  });
});

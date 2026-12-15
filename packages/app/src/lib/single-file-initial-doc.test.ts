import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import { seedInitialDocHash } from './single-file-initial-doc';

describe('seedInitialDocHash', () => {
  function harness(initialPath: string | null | undefined, startHash: string) {
    const initialDoc = initialPath ? storedDocumentPath(initialPath) : initialPath;
    let hash = startHash;
    const sets: string[] = [];
    seedInitialDocHash({
      initialDoc,
      getHash: () => hash,
      setHash: (h) => {
        hash = h;
        sets.push(h);
      },
    });
    return { hash, sets };
  }

  test('seeds the address of the file path when the hash is empty', () => {
    const { hash, sets } = harness('todo.md', '');
    expect(hash).toBe('#/todo.md');
    expect(sets).toEqual(['#/todo.md']);
  });

  test('seeds over the bare `#` and content-root `#/` base states', () => {
    expect(harness('todo.md', '#').hash).toBe('#/todo.md');
    expect(harness('todo.mdx', '#/').hash).toBe('#/todo.mdx');
  });

  test('percent-encodes a file path with a space', () => {
    expect(harness('My Notes.md', '').hash).toBe('#/My%20Notes.md');
  });

  test('percent-encodes a file path containing a route metacharacter', () => {
    expect(harness('# 2 - Tokens.md', '').hash).toBe('#/%23%202%20-%20Tokens.md');
  });

  test('no-op when initialDoc is null (every non-ephemeral window)', () => {
    expect(harness(null, '').sets).toEqual([]);
  });

  test('no-op when initialDoc is undefined (absent bridge field)', () => {
    expect(harness(undefined, '').sets).toEqual([]);
  });

  test('does not clobber a hash that already carries a doc target', () => {
    const { hash, sets } = harness('todo', '#/other-doc');
    expect(hash).toBe('#/other-doc');
    expect(sets).toEqual([]);
  });

  test('does not clobber an asset or dialog hash', () => {
    expect(harness('todo', '#/__asset__/img.png').sets).toEqual([]);
    expect(harness('todo', '#new-doc').sets).toEqual([]);
  });
});

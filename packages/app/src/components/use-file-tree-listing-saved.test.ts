import { expect, test } from 'vitest';
import { savedFileTreeFromRecord } from './use-file-tree-listing';

test('a saved file tree is read back only when it was written in the current format', () => {
  const entries = [{ kind: 'document', documentPath: 'notes', docExt: '.md' }];
  const stored = [{ kind: 'document', docName: 'notes', docExt: '.md' }];
  expect(savedFileTreeFromRecord({ v: 1, entries: stored })).toEqual(entries);
  expect(savedFileTreeFromRecord(entries)).toBeNull();
  expect(savedFileTreeFromRecord({ v: 2, entries })).toBeNull();
  expect(savedFileTreeFromRecord({ v: 1, entries: 'not a list' })).toBeNull();
  expect(savedFileTreeFromRecord(null)).toBeNull();
});

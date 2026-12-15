import { describe, expect, test } from 'vitest';
import {
  isSupportedDocFile,
  linkNamesDocumentFile,
  SUPPORTED_DOC_EXTENSIONS,
} from './doc-extensions.ts';

describe('SUPPORTED_DOC_EXTENSIONS', () => {
  test('is ordered by precedence — .mdx before .md', () => {
    expect(SUPPORTED_DOC_EXTENSIONS).toEqual(['.mdx', '.md']);
  });
});

describe('isSupportedDocFile', () => {
  test('matches .md and .mdx', () => {
    expect(isSupportedDocFile('foo.md')).toBe(true);
    expect(isSupportedDocFile('foo.mdx')).toBe(true);
    expect(isSupportedDocFile('nested/path/foo.mdx')).toBe(true);
  });

  test('is case-insensitive', () => {
    expect(isSupportedDocFile('foo.MD')).toBe(true);
    expect(isSupportedDocFile('foo.MDX')).toBe(true);
  });

  test('rejects other extensions', () => {
    expect(isSupportedDocFile('foo.txt')).toBe(false);
    expect(isSupportedDocFile('foo.markdown')).toBe(false);
    expect(isSupportedDocFile('foo')).toBe(false);
    expect(isSupportedDocFile('foo.mdown')).toBe(false);
  });
});

describe('linkNamesDocumentFile', () => {
  test('judges the resolved brain path, so a fragment or query does not hide the extension', () => {
    expect(linkNamesDocumentFile('./Guide.md', 'notes/a.md')).toBe(true);
    expect(linkNamesDocumentFile('./Guide.md#intro', 'notes/a.md')).toBe(true);
    expect(linkNamesDocumentFile('./Help.mdx?v=1', 'notes/a.md')).toBe(true);
    expect(linkNamesDocumentFile('../Makefile', 'notes/a.md')).toBe(false);
    expect(linkNamesDocumentFile('./guide', 'notes/a.md')).toBe(false);
  });
});

import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, describe, expect, it } from 'vitest';
import { documentIndexOf, listedDocumentPaths } from './document-index';
import {
  __resetPageListCacheForTests,
  currentDocumentIndex,
  setPageListCache,
  snapshotsEqual,
} from './page-list-cache';

afterEach(() => {
  __resetPageListCacheForTests();
});

const LISTING = [
  { kind: 'document', documentPath: 'pair/foo.mdx', path: 'pair/foo.mdx' },
  { kind: 'document', documentPath: 'pair/foo.md', path: 'pair/foo.md' },
  { kind: 'document', documentPath: 'beta.md.md', path: 'beta.md.md' },
  { kind: 'document', documentPath: 'guides/setup.mdx', path: 'guides/setup.mdx' },
  { kind: 'document', documentPath: 'README', path: 'README' },
  { kind: 'document', documentPath: 'tool.py', path: 'tool.py' },
  { kind: 'document', documentPath: 'alias.md', path: 'alias.md' },
  { kind: 'file', documentPath: 'notes/raw.log', path: 'notes/raw.log' },
  { kind: 'asset', documentPath: 'notes/linked.txt', path: 'notes/linked.txt' },
  { kind: 'folder', path: 'pair' },
  { kind: 'asset', path: 'img/chart.png' },
  { kind: 'symlink', path: 'shortcut' },
] as const;

const EXPECTED = [
  'pair/foo.mdx',
  'pair/foo.md',
  'beta.md.md',
  'guides/setup.mdx',
  'README',
  'tool.py',
  'alias.md',
  'notes/raw.log',
  'notes/linked.txt',
];

describe('the document index built from a listing', () => {
  const index = documentIndexOf(listedDocumentPaths(LISTING), true);

  it('keeps distinct paths even when documents share a stem', () => {
    expect(index.paths).toEqual(new Set(EXPECTED));
  });

  it('returns each exact listed path including extensions', () => {
    expect(EXPECTED.map((path) => index.listedPath(path))).toEqual(EXPECTED);
  });

  it('does not infer extensions or shorten paths', () => {
    expect(index.listedPath(storedDocumentPath('beta.md'))).toBeUndefined();
    expect(index.listedPath('beta')).toBeUndefined();
    expect(index.listedPath(storedDocumentPath('guides/setup'))).toBeUndefined();
    expect(index.listedPath(storedDocumentPath('guides/setup.md'))).toBeUndefined();
  });

  it('leaves out folders, links and stored files the server lists under no name', () => {
    expect(index.listedPath('pair')).toBeUndefined();
    expect(index.listedPath(storedDocumentPath('img/chart.png'))).toBeUndefined();
    expect(index.listedPath(storedDocumentPath('shortcut'))).toBeUndefined();
  });
});

describe('currentDocumentIndex', () => {
  it('knows no documents and is not authoritative before a listing is published', () => {
    const index = currentDocumentIndex();
    expect([index.authoritative, index.listedPath('README')]).toEqual([false, undefined]);
  });

  it('answers from the index the page list published', () => {
    setPageListCache({
      pages: new Set(['beta.md.md']),
      folderPaths: new Set(),
      pagesBySlug: new Map(),
      documentIndex: documentIndexOf(listedDocumentPaths(LISTING), true),
    });
    const index = currentDocumentIndex();
    expect([index.authoritative, index.listedPath('beta.md.md')]).toEqual([true, 'beta.md.md']);
  });

  it('publishes a listing whose only change is a document path, or whether it is authoritative', () => {
    const snapshot = {
      pages: new Set(['beta.md.md']),
      folderPaths: new Set<string>(),
      pagesBySlug: new Map<string, string>(),
      documentIndex: documentIndexOf(new Set([storedDocumentPath('beta.md.md')]), true),
    };
    expect(
      snapshotsEqual(snapshot, {
        ...snapshot,
        documentIndex: documentIndexOf(new Set([storedDocumentPath('beta.md.md')]), true),
      }),
    ).toBe(true);
    expect(
      snapshotsEqual(snapshot, {
        ...snapshot,
        documentIndex: documentIndexOf(new Set([storedDocumentPath('beta.mdx')]), true),
      }),
    ).toBe(false);
    expect(
      snapshotsEqual(snapshot, {
        ...snapshot,
        documentIndex: documentIndexOf(new Set([storedDocumentPath('beta.md.md')]), false),
      }),
    ).toBe(false);
  });
});

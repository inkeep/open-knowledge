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
  { kind: 'document', docName: 'pair/foo.mdx', path: 'pair/foo.mdx' },
  { kind: 'document', docName: 'pair/foo.md', path: 'pair/foo.md' },
  { kind: 'document', docName: 'beta.md', path: 'beta.md.md' },
  { kind: 'document', docName: 'guides/setup', path: 'guides/setup.mdx' },
  { kind: 'document', docName: 'README', path: 'README' },
  { kind: 'document', docName: 'tool.py', path: 'tool.py' },
  { kind: 'document', docName: 'alias', path: 'alias.md' },
  { kind: 'file', docName: 'notes/raw.log', path: 'notes/raw.log' },
  { kind: 'asset', docName: 'notes/linked.txt', path: 'notes/linked.txt' },
  { kind: 'folder', path: 'pair' },
  { kind: 'asset', path: 'img/chart.png' },
  { kind: 'symlink', path: 'shortcut' },
] as const;

const EXPECTED: readonly (readonly [string, string])[] = [
  ['pair/foo.mdx', 'pair/foo.mdx'],
  ['pair/foo.md', 'pair/foo.md'],
  ['beta.md', 'beta.md.md'],
  ['guides/setup', 'guides/setup.mdx'],
  ['README', 'README'],
  ['tool.py', 'tool.py'],
  ['alias', 'alias.md'],
  ['notes/raw.log', 'notes/raw.log'],
  ['notes/linked.txt', 'notes/linked.txt'],
];

describe('the document index built from a listing', () => {
  const index = documentIndexOf(listedDocumentPaths(LISTING), true);

  it('gives each listed document, and each file the server lists under a name, the path the server listed for it', () => {
    expect(EXPECTED.map(([docName]) => [docName, index.pathOf(docName)])).toEqual(EXPECTED);
  });

  it('gives each listed path back the name it was listed under', () => {
    expect(EXPECTED.map(([, path]) => [index.docNameAt(storedDocumentPath(path)), path])).toEqual(
      EXPECTED,
    );
  });

  it('does not read a path as a name or a name as a path', () => {
    expect(index.docNameAt(storedDocumentPath('beta.md'))).toBeUndefined();
    expect(index.pathOf('beta')).toBeUndefined();
    expect(index.docNameAt(storedDocumentPath('guides/setup'))).toBeUndefined();
    expect(index.docNameAt(storedDocumentPath('guides/setup.md'))).toBeUndefined();
  });

  it('leaves out folders, links and stored files the server lists under no name', () => {
    expect(index.pathOf('pair')).toBeUndefined();
    expect(index.docNameAt(storedDocumentPath('img/chart.png'))).toBeUndefined();
    expect(index.docNameAt(storedDocumentPath('shortcut'))).toBeUndefined();
  });
});

describe('currentDocumentIndex', () => {
  it('knows no documents and is not authoritative before a listing is published', () => {
    const index = currentDocumentIndex();
    expect([index.authoritative, index.pathOf('README')]).toEqual([false, undefined]);
  });

  it('answers from the index the page list published', () => {
    setPageListCache({
      pages: new Set(['beta.md']),
      folderPaths: new Set(),
      pagesBySlug: new Map(),
      documentIndex: documentIndexOf(listedDocumentPaths(LISTING), true),
    });
    const index = currentDocumentIndex();
    expect([index.authoritative, index.pathOf('beta.md')]).toEqual([true, 'beta.md.md']);
  });

  it('publishes a listing whose only change is a document path, or whether it is authoritative', () => {
    const snapshot = {
      pages: new Set(['beta.md']),
      folderPaths: new Set<string>(),
      pagesBySlug: new Map<string, string>(),
      documentIndex: documentIndexOf(
        new Map([['beta.md', storedDocumentPath('beta.md.md')]]),
        true,
      ),
    };
    expect(
      snapshotsEqual(snapshot, {
        ...snapshot,
        documentIndex: documentIndexOf(
          new Map([['beta.md', storedDocumentPath('beta.md.md')]]),
          true,
        ),
      }),
    ).toBe(true);
    expect(
      snapshotsEqual(snapshot, {
        ...snapshot,
        documentIndex: documentIndexOf(
          new Map([['beta.md', storedDocumentPath('beta.mdx')]]),
          true,
        ),
      }),
    ).toBe(false);
    expect(
      snapshotsEqual(snapshot, {
        ...snapshot,
        documentIndex: documentIndexOf(
          new Map([['beta.md', storedDocumentPath('beta.md.md')]]),
          false,
        ),
      }),
    ).toBe(false);
  });
});

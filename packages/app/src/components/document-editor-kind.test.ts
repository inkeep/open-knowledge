import { describe, expect, test } from 'vitest';
import { documentEditorKind, listedDocExt } from './document-editor-kind';

describe('documentEditorKind', () => {
  test.each([
    ['Makefile', '', 'text'],
    ['docker/Dockerfile', '', 'text'],
    ['.gitignore', '', 'text'],
    ['config.yaml', '', 'text'],
    ['config.yaml', undefined, 'text'],
    ['flow.mmd', '', 'mermaid'],
    ['board.excalidraw', undefined, 'excalidraw'],
    ['notes', '.md', 'markdown'],
  ] as const)('%s listed with docExt %j opens in the %s editor', (documentPath, docExt, kind) => {
    expect(documentEditorKind(documentPath, docExt)).toBe(kind);
  });

  test.each([
    ['README', '.md'],
    ['LICENSE', '.mdx'],
    ['Makefile', '.MD'],
    ['test.py', '.md'],
    ['flow.mmd', '.md'],
  ] as const)(
    'a page %s%s opens in the markdown editor whatever its name says',
    (documentPath, docExt) => {
      expect(documentEditorKind(documentPath, docExt)).toBe('markdown');
    },
  );

  test.each([
    ['notes', '.markdown', 'markdown'],
    ['scripts/build.py', '.code', 'text'],
    ['flow.mmd', '.diagram', 'mermaid'],
  ] as const)(
    '%s read with docExt %s, which this version does not know, opens by its name in the %s editor',
    (documentPath, docExt, kind) => {
      expect(documentEditorKind(documentPath, docExt)).toBe(kind);
    },
  );

  test('an extensionless name the listing has not placed yet is a page, as a new document would be', () => {
    expect(documentEditorKind('README')).toBe('markdown');
    expect(documentEditorKind('Makefile')).toBe('markdown');
  });

  test('a name the listing shows only as a file is not a page; a listed page keeps its extension', () => {
    const listing = {
      pages: new Set(['README']),
      folderPaths: new Set<string>(),
      filePaths: new Set(['Makefile', 'README']),
      assetPaths: new Set(['docker/Dockerfile']),
      pageExtensions: new Map([['README', '.md']]),
    };
    expect(documentEditorKind('Makefile', listedDocExt(listing, 'Makefile'))).toBe('text');
    expect(
      documentEditorKind('docker/Dockerfile', listedDocExt(listing, 'docker/Dockerfile')),
    ).toBe('text');
    expect(documentEditorKind('README', listedDocExt(listing, 'README'))).toBe('markdown');
    expect(documentEditorKind('LICENSE', listedDocExt(listing, 'LICENSE'))).toBe('markdown');
    expect(documentEditorKind('LICENSE', listedDocExt(null, 'LICENSE'))).toBe('markdown');
  });
});

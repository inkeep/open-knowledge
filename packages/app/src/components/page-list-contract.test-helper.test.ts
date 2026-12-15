import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import { documentIndexOf } from '@/editor/document-index';
import { pageListContractViolations } from './page-list-contract.test-helper';

function completePageList() {
  return {
    pages: new Set<string>(['notes']),
    pagesBySlug: new Map<string, string>(),
    pagesByBasename: new Map<string, string>(),
    pageTitles: new Map<string, string>(),
    pageMeta: new Map(),
    pageExtensions: new Map<string, string>(),
    documentIndex: documentIndexOf(new Map([['notes', storedDocumentPath('notes.md')]]), true),
    folderPaths: new Set<string>(),
    assetPaths: new Set<string>(),
    uploadStates: new Map(),
    assetVersions: new Map<string, string>(),
    assetSizes: new Map<string, number>(),
    assetClasses: new Map<string, string>(),
    storedFileReasons: new Map<string, string>(),
    filePaths: new Set<string>(),
    loading: false,
    listed: true,
    savedListing: false,
    error: null,
    refetch: async () => 'loaded' as const,
    addPage: () => {},
  };
}

describe('a page list checked against what the page-list provider declares', () => {
  test('a page list with every declared field of its declared kind has no violations', () => {
    expect(pageListContractViolations(completePageList())).toEqual([]);
    expect(pageListContractViolations({ ...completePageList(), error: 'offline' })).toEqual([]);
  });

  test('each declared field a page list omits is named', () => {
    const {
      assetSizes: _assetSizes,
      storedFileReasons: _storedFileReasons,
      refetch: _refetch,
      ...partial
    } = completePageList();

    expect(pageListContractViolations(partial)).toEqual([
      'assetSizes is missing',
      'storedFileReasons is missing',
      'refetch is missing',
    ]);
  });

  test('a declared field holding a value of another kind is named with the kind it needs', () => {
    expect(
      pageListContractViolations({
        ...completePageList(),
        pages: new Map(),
        assetSizes: undefined,
        storedFileReasons: new Set(),
        loading: 'no',
        error: 0,
        addPage: null,
      }),
    ).toEqual([
      'pages is not a set',
      'assetSizes is not a map',
      'storedFileReasons is not a map',
      'loading is not a boolean',
      'error is not a string or null',
      'addPage is not a function',
    ]);
  });

  test('a missing page list is not a page list', () => {
    expect(pageListContractViolations(undefined)).toEqual(['undefined is not a page list']);
    expect(pageListContractViolations(null)).toEqual(['null is not a page list']);
  });
});

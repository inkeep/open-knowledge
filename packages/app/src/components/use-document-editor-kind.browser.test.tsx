import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { brainDirectoryScope } from '@/lib/brain-directory-scope';
import { useDocumentEditorKind } from './use-document-editor-kind';

function placeListing(listing: {
  pages?: readonly string[];
  filePaths?: readonly string[];
  pageExtensions?: readonly (readonly [string, string])[];
}): void {
  setPageListCache({
    pages: new Set(listing.pages ?? []),
    folderPaths: new Set(),
    filePaths: new Set(listing.filePaths ?? []),
    pagesBySlug: new Map(),
    pageExtensions: new Map(listing.pageExtensions ?? []),
    scope: brainDirectoryScope(),
  });
}

describe('the editor kind every consumer reads', () => {
  beforeEach(() => __resetPageListCacheForTests());
  afterEach(() => {
    cleanup();
    __resetPageListCacheForTests();
  });

  test('a Makefile has no kind until the listing places it, then it is a text document', () => {
    const { result } = renderHook(() => useDocumentEditorKind('Makefile'));
    expect(result.current).toBeNull();

    act(() => placeListing({ filePaths: ['Makefile'] }));

    expect(result.current).toBe('text');
  });

  test('a README page has no kind until the listing places it, then it is Markdown', () => {
    const { result } = renderHook(() => useDocumentEditorKind('README'));
    expect(result.current).toBeNull();

    act(() => placeListing({ pages: ['README'], pageExtensions: [['README', '.md']] }));

    expect(result.current).toBe('markdown');
  });

  test('once the listing is placed, an allowlisted name it does not hold is a new page', () => {
    act(() => placeListing({}));

    const { result } = renderHook(() => useDocumentEditorKind('Makefile'));

    expect(result.current).toBe('markdown');
  });

  test('a current scope-less listing still places an absent allowlisted name as a new page', () => {
    act(() => {
      setPageListCache({
        pages: new Set(),
        folderPaths: new Set(),
        filePaths: new Set(),
        pagesBySlug: new Map(),
        pageExtensions: new Map(),
      });
    });

    const { result } = renderHook(() => useDocumentEditorKind('Makefile'));

    expect(result.current).toBe('markdown');
  });

  test('an arbitrary extensionless catalog document opens as text', () => {
    act(() =>
      placeListing({
        pages: ['Makefile copy'],
        pageExtensions: [['Makefile copy', '']],
      }),
    );

    const { result } = renderHook(() => useDocumentEditorKind('Makefile copy'));

    expect(result.current).toBe('text');
  });

  test('a name whose extension decides its kind needs no listing', () => {
    const { result } = renderHook(() => useDocumentEditorKind('src/app.ts'));

    expect(result.current).toBe('text');
  });
});

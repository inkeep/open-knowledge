import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { useOptionalPageList } from '@/components/PageListContext';
import { type DocumentIndex, documentIndexOf } from '@/editor/document-index';

export type PageList = NonNullable<ReturnType<typeof useOptionalPageList>>;

function listedPagesIndex(
  pages: ReadonlySet<string>,
  pageExtensions: ReadonlyMap<string, string>,
  authoritative: boolean,
): DocumentIndex {
  const paths = new Map(
    Array.from(pages, (docName) => [
      docName,
      storedDocumentPath(`${docName}${pageExtensions.get(docName) ?? '.md'}`),
    ]),
  );
  return documentIndexOf(paths, authoritative);
}

export function pageListDouble(overrides: Partial<PageList> = {}): PageList {
  const pages = overrides.pages ?? new Set<string>();
  const pageExtensions = overrides.pageExtensions ?? new Map<string, string>();
  const listed = overrides.listed ?? overrides.loading !== true;
  return {
    pages,
    pagesBySlug: new Map(),
    pagesByBasename: new Map(),
    pageTitles: new Map(),
    pageMeta: new Map(),
    pageExtensions,
    documentIndex: listedPagesIndex(pages, pageExtensions, listed),
    folderPaths: new Set(),
    assetPaths: new Set(),
    uploadStates: new Map(),
    assetVersions: new Map(),
    assetSizes: new Map(),
    assetClasses: new Map(),
    storedFileReasons: new Map(),
    filePaths: new Set(),
    loading: false,
    listed,
    error: null,
    savedListing: false,
    refetch: async () => 'loaded' as const,
    addPage: () => {},
    ...overrides,
  };
}

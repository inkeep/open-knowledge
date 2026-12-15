import { renderHook } from '@testing-library/react';
import { afterAll, afterEach, expect } from 'vitest';
import type { useOptionalPageList } from '@/components/PageListContext';
import type { DocumentIndex } from '@/editor/document-index';

type PageList = NonNullable<ReturnType<typeof useOptionalPageList>>;

type FieldKind<T> = T extends DocumentIndex
  ? 'document index'
  : T extends ReadonlyMap<unknown, unknown>
    ? 'map'
    : T extends ReadonlySet<unknown>
      ? 'set'
      : T extends (...args: never[]) => unknown
        ? 'function'
        : T extends boolean
          ? 'boolean'
          : T extends string | null
            ? 'string or null'
            : never;

const PAGE_LIST_FIELD_KINDS = {
  pages: 'set',
  pagesBySlug: 'map',
  pagesByBasename: 'map',
  pageTitles: 'map',
  pageMeta: 'map',
  pageExtensions: 'map',
  documentIndex: 'document index',
  folderPaths: 'set',
  assetPaths: 'set',
  uploadStates: 'map',
  assetVersions: 'map',
  assetSizes: 'map',
  assetClasses: 'map',
  storedFileReasons: 'map',
  filePaths: 'set',
  loading: 'boolean',
  listed: 'boolean',
  savedListing: 'boolean',
  error: 'string or null',
  refetch: 'function',
  addPage: 'function',
} as const satisfies { readonly [Field in keyof PageList]-?: FieldKind<PageList[Field]> };

type Kind = (typeof PAGE_LIST_FIELD_KINDS)[keyof PageList];

const IS_KIND = {
  map: (value) => value instanceof Map,
  set: (value) => value instanceof Set,
  function: (value) => typeof value === 'function',
  boolean: (value) => typeof value === 'boolean',
  'string or null': (value) => value === null || typeof value === 'string',
  'document index': (value) =>
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'pathOf') === 'function' &&
    typeof Reflect.get(value, 'docNameAt') === 'function' &&
    Reflect.get(value, 'paths') instanceof Map,
} satisfies Record<Kind, (value: unknown) => boolean>;

export function pageListContractViolations(value: unknown): string[] {
  if (typeof value !== 'object' || value === null) return [`${String(value)} is not a page list`];
  return Object.entries(PAGE_LIST_FIELD_KINDS).flatMap(([field, kind]) => {
    if (!(field in value)) return [`${field} is missing`];
    return IS_KIND[kind](Reflect.get(value, field)) ? [] : [`${field} is not a ${kind}`];
  });
}

type PageListHook = 'usePageList' | 'useOptionalPageList';

export function expectPageListDoublesToConform(...hooks: PageListHook[]): void {
  const nonConforming = new Map<string, string>();
  afterEach(async () => {
    const pageList = await import('@/components/PageListContext');
    for (const hook of hooks) {
      const probe = renderHook(() => pageList[hook](), {
        container: document.createElement('div'),
      });
      const value = probe.result.current;
      probe.unmount();
      if (hook === 'useOptionalPageList' && value === null) continue;
      const violations = pageListContractViolations(value);
      if (violations.length === 0) continue;
      const key = `${hook}: ${violations.join(', ')}`;
      if (!nonConforming.has(key)) {
        nonConforming.set(key, expect.getState().currentTestName ?? '');
      }
    }
  });
  afterAll(() => {
    expect(Object.fromEntries(nonConforming)).toEqual({});
  });
}

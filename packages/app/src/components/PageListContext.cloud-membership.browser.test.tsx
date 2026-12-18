import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import type { BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';

let listedEntries: unknown[] = [];
const listBrainEntries = vi.fn(async (_query: BrainListingQuery, _signal?: AbortSignal) =>
  listingOf(listedEntries),
);
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

const { PageListProvider, usePageList } = await import('./PageListContext');
const { __resetDocumentListInflightForTests } = await import('@/lib/documents-fetch');
const { loadBrainListing } = await import('@/lib/brain-listing-loader');
await loadBrainListing();

function registryDocumentRow(documentPath: string) {
  return {
    kind: 'document',
    documentPath,
    docExt: '.md',
    size: 0,
    modified: '1970-01-01T00:00:00.000Z',
    isSymlink: false,
    targetPath: null,
  };
}

function titledDocumentRow(
  documentPath: string,
  title: string,
  extra: Record<string, unknown> = {},
) {
  return {
    ...registryDocumentRow(documentPath),
    title,
    size: 1,
    modified: '2026-01-01T00:00:00.000Z',
    ...extra,
  };
}

type PageListValue = ReturnType<typeof usePageList>;
let latestValue: PageListValue | null = null;

function currentPageList(): PageListValue {
  if (!latestValue) throw new Error('PageList probe has not rendered yet');
  return latestValue;
}

function Probe() {
  const value = usePageList();
  latestValue = value;
  if (value.loading) return <div data-testid="page-list-skeleton" />;
  return <div data-testid="page-list-content">{[...value.pages].sort().join(',')}</div>;
}

async function mountAndSettle() {
  render(
    <PageListProvider>
      <Probe />
    </PageListProvider>,
  );
  await waitFor(() => {
    expect(screen.getByTestId('page-list-content')).not.toBeNull();
  });
  return screen.getByTestId('page-list-content');
}

beforeEach(() => {
  latestValue = null;
  listedEntries = [];
  __resetDocumentListInflightForTests();
});

afterEach(() => {
  cleanup();
  __resetDocumentListInflightForTests();
  __resetPageListCacheForTests();
  listBrainEntries.mockClear();
});

describe('PageListContext membership across storage profiles', () => {
  test('cloud profile: an untitled registry document is a pages member titled by its name once loading settles', async () => {
    const registryPaths = [
      'qa-empty',
      'qa-journey-alpha',
      'qa-link-source',
      'qa-link-target',
      'qa-no-headings',
    ];
    listedEntries = registryPaths.map(registryDocumentRow);

    const content = await mountAndSettle();

    expect(content.textContent).toBe(registryPaths.join(','));
    const list = currentPageList();
    expect(list.pages.has('qa-journey-alpha')).toBe(true);
    expect(list.pagesBySlug.get('qa-journey-alpha')).toBe('qa-journey-alpha');
    expect(list.pageTitles.get('qa-journey-alpha')).toBe('qa-journey-alpha');
  });

  test('a document carries its title, icon, extension, size and modified time into the page metadata', async () => {
    listedEntries = [
      titledDocumentRow('guides/alpha', 'Alpha guide', {
        docExt: '.mdx',
        icon: 'rocket',
        size: 42,
        modified: '2026-03-04T05:06:07.000Z',
      }),
    ];

    await mountAndSettle();

    const list = currentPageList();
    expect(list.pageTitles.get('guides/alpha')).toBe('Alpha guide');
    expect(list.pageMeta.get('guides/alpha')).toEqual({
      size: 42,
      modified: '2026-03-04T05:06:07.000Z',
      docExt: '.mdx',
      icon: 'rocket',
    });
  });

  test('a symlink alias is a pages member without page metadata of its own', async () => {
    listedEntries = [
      titledDocumentRow('notes', 'Notes'),
      {
        ...registryDocumentRow('alias'),
        isSymlink: true,
        targetPath: 'notes.md',
      },
    ];

    const content = await mountAndSettle();

    expect(content.textContent).toBe('alias,notes');
    const list = currentPageList();
    expect(list.pageMeta.has('alias')).toBe(false);
    expect(list.pageTitles.get('alias')).toBeUndefined();
    expect(list.pageTitles.get('notes')).toBe('Notes');
  });

  test('local profile: membership is the listed documents; folder/asset/file rows never leak in', async () => {
    listedEntries = [
      titledDocumentRow('guides/alpha', 'guides/alpha'),
      titledDocumentRow('beta', 'beta'),
      {
        kind: 'folder',
        path: 'attachments',
        size: 0,
        modified: '2026-01-01T00:00:00.000Z',
        docExt: '.md',
        isSymlink: false,
        targetPath: null,
      },
      {
        kind: 'asset',
        documentPath: 'images/pic.png',
        path: 'images/pic.png',
        docExt: '.png',
        assetExt: '.png',
        mediaKind: 'image',
        referencedBy: ['guides/alpha'],
        size: 5,
        modified: '2026-01-01T00:00:00.000Z',
        isSymlink: false,
        targetPath: null,
      },
      { kind: 'file', path: 'data/notes.csv', size: 3, modified: '2026-01-01T00:00:00.000Z' },
    ];

    const content = await mountAndSettle();

    expect(content.textContent).toBe('beta,guides/alpha');
    const list = currentPageList();
    expect(list.assetPaths.has('images/pic.png')).toBe(true);
    expect(list.filePaths.has('data/notes.csv')).toBe(true);
    expect(list.folderPaths.has('attachments')).toBe(true);
    expect(list.pages.has('images/pic.png')).toBe(false);
    expect(list.pages.has('data/notes.csv')).toBe(false);
    expect(list.pages.has('attachments')).toBe(false);
  });
});

import type { DirectorySortSpec } from '@inkeep/openknowledge-core';
import { CLOUD_ASSET_WRITE_LISTED_ASSETS_MAX } from '@inkeep/openknowledge-core/desktop-bridge';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type {
  DirectoryListingSource,
  DirectoryPageRequest,
} from '@/components/file-tree-listing-source';
import type { FileEntry } from '@/components/file-tree-utils';
import { useFileTreeListing } from '@/components/use-file-tree-listing';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf, listingUnreachable } from '@/lib/brain-listing.test-helper';
import { writeThroughDaemon } from '@/lib/daemon-upload-path';
import {
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import { emitDocumentsChanged } from '@/lib/documents-events';
import {
  __resetDocumentListInflightForTests,
  fetchDocumentListShared,
} from '@/lib/documents-fetch';

const listBrainEntries = vi.hoisted(() =>
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
);
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

const SORT: DirectorySortSpec = { order: 'default', lexicographic: 'default', reverse: false };
const MODIFIED = '2026-10-10T00:00:00.000Z';
const LOGO_DIGEST = 'a'.repeat(64);

const messages = {
  fallbackErrorTitle: 'Failed to load documents',
  couldNotReachServerTitle: 'Could not reach server',
};

function asset(path: string, uploadState?: 'uploading' | 'incomplete'): FileEntry {
  return {
    kind: 'asset',
    entryKey: `asset:${path}`,
    path,
    assetExt: path.slice(path.lastIndexOf('.') + 1),
    mediaKind: 'image',
    size: 3,
    modified: MODIFIED,
    referencedBy: [],
    ...(uploadState === undefined ? {} : { uploadState }),
  };
}

function namespace(initial: readonly FileEntry[]) {
  const entries = [...initial];
  let revision = 1;
  const source: DirectoryListingSource = {
    async listPage(request: DirectoryPageRequest) {
      const children = request.path === '' ? [...entries] : [];
      return {
        kind: 'page',
        page: { entries: children, nextCursor: null, revision: String(revision) },
      };
    },
    async readRevisions(paths) {
      return {
        kind: 'revisions',
        revisions: new Map(paths.map((path) => [path, String(revision)])),
      };
    },
  };
  return {
    source,
    add(entry: FileEntry) {
      entries.push(entry);
      revision += 1;
    },
  };
}

function sidebar(source: DirectoryListingSource) {
  return renderHook(() =>
    useFileTreeListing({
      showHiddenFiles: false,
      sort: SORT,
      messages,
      source,
    }),
  );
}

function shownPaths(entries: readonly FileEntry[]): string[] {
  return entries
    .map((entry) => (entry.kind === 'document' ? entry.documentPath : entry.path))
    .sort();
}

let documentRows: unknown[] = [];
let reachable = true;

function stubDocumentsListing(): void {
  listBrainEntries.mockImplementation(async () => {
    if (!reachable) throw listingUnreachable();
    return listingOf(documentRows);
  });
}

async function cutNetwork(): Promise<void> {
  reachable = false;
  await expect(fetchDocumentListShared()).rejects.toThrow('Failed to fetch');
}

async function paste(name: string): Promise<void> {
  const written = await writeThroughDaemon(new File([new Uint8Array([1, 2, 3])], name), {
    parentPath: 'note',
    linksPage: true,
  });
  expect(written.kind).toBe('written');
}

let host: DesktopCloudHost;

beforeEach(() => {
  host = installDesktopCloudHost({ bound: false });
  documentRows = [{ kind: 'document', documentPath: 'note', docExt: '.md' }];
  reachable = true;
  stubDocumentsListing();
});

afterEach(() => {
  cleanup();
  host.uninstall();
  __resetDocumentListInflightForTests();
  listBrainEntries.mockReset();
});

describe('the names a Desktop write tells main to keep a staged drop off', () => {
  test("a collaborator's upload the sidebar shows, with the network cut before the window's documents listing refreshed, is named to main so the paste stages under another name", async () => {
    await fetchDocumentListShared();
    const listing = namespace([]);
    const shown = sidebar(listing.source);
    await waitFor(() => expect(shown.result.current.loading).toBe(false));

    listing.add(asset('shot.png'));
    act(() => emitDocumentsChanged(['files'], { dirs: [''] }));
    await waitFor(() => expect(shownPaths(shown.result.current.documents)).toEqual(['shot.png']));
    await cutNetwork();
    await paste('shot.png');

    expect(host.writes.map((write) => write.target.listedAssets)).toEqual([[{ path: 'shot.png' }]]);
  });

  test("a finished file both listings show keeps the documents listing's digest, so a drop of the same bytes can keep its name", async () => {
    documentRows = [
      { kind: 'document', documentPath: 'note', docExt: '.md' },
      { kind: 'asset', path: 'logo.png', assetExt: 'png', sha256: LOGO_DIGEST },
    ];
    await fetchDocumentListShared();
    const shown = sidebar(namespace([asset('logo.png')]).source);
    await waitFor(() => expect(shownPaths(shown.result.current.documents)).toEqual(['logo.png']));
    await paste('logo.png');

    expect(host.writes.map((write) => write.target.listedAssets)).toEqual([
      [{ path: 'logo.png', sha256: LOGO_DIGEST }],
    ]);
  });

  test.each(['uploading', 'incomplete'] as const)(
    'a file the sidebar shows as %s is named with no digest even when the documents listing had a finished copy',
    async (uploadState) => {
      documentRows = [{ kind: 'asset', path: 'logo.png', assetExt: 'png', sha256: LOGO_DIGEST }];
      await fetchDocumentListShared();
      const shown = sidebar(namespace([asset('logo.png', uploadState)]).source);
      await waitFor(() => expect(shownPaths(shown.result.current.documents)).toEqual(['logo.png']));
      await paste('photo.png');

      expect(host.writes.map((write) => write.target.listedAssets)).toEqual([
        [{ path: 'logo.png' }],
      ]);
    },
  );

  test('pages and folders the sidebar shows are not named, only files', async () => {
    const shown = sidebar(
      namespace([
        {
          kind: 'document',
          entryKey: 'doc:note',
          documentPath: 'note',
          size: 1,
          modified: MODIFIED,
        },
        { kind: 'folder', entryKey: 'folder:art', path: 'art', size: 0, modified: MODIFIED },
        asset('art.png'),
      ]).source,
    );
    await waitFor(() =>
      expect(shownPaths(shown.result.current.documents)).toEqual(['art', 'art.png', 'note']),
    );
    await paste('photo.png');

    expect(host.writes.map((write) => write.target.listedAssets)).toEqual([[{ path: 'art.png' }]]);
  });

  test('once the sidebar is gone, the files it showed are no longer named', async () => {
    const shown = sidebar(namespace([asset('shot.png')]).source);
    await waitFor(() => expect(shownPaths(shown.result.current.documents)).toEqual(['shot.png']));
    shown.unmount();
    await paste('shot.png');

    expect(host.writes.map((write) => write.target.listedAssets)).toEqual([undefined]);
  });

  test('the names sent stop at the write call cap, documents listing first', async () => {
    documentRows = Array.from({ length: CLOUD_ASSET_WRITE_LISTED_ASSETS_MAX }, (_, index) => ({
      kind: 'asset',
      path: `listed-${index}.png`,
      assetExt: 'png',
    }));
    await fetchDocumentListShared();
    const shown = sidebar(namespace([asset('shown-only.png')]).source);
    await waitFor(() =>
      expect(shownPaths(shown.result.current.documents)).toEqual(['shown-only.png']),
    );
    await paste('photo.png');

    const [listed] = host.writes.map((write) => write.target.listedAssets ?? []);
    expect(listed).toHaveLength(CLOUD_ASSET_WRITE_LISTED_ASSETS_MAX);
    expect(listed?.at(-1)).toEqual({
      path: `listed-${CLOUD_ASSET_WRITE_LISTED_ASSETS_MAX - 1}.png`,
    });
  });
});

import { act, waitFor } from '@testing-library/react';
import { expect, vi } from 'vitest';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { assetRoutePath } from '@/test-utils/brain-api-fetch.test-helper';

export const brainListingFake = {
  listBrainEntries:
    vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
};

export type ReplaceMode = 'cloud' | 'cloud-multipart' | 'local';

export const REPLACE_MODES: readonly ReplaceMode[] = ['cloud', 'cloud-multipart', 'local'];

export type ListedRowKind = 'asset' | 'file';

export type LocalRowVersion = 'change-key' | 'size-modified';

interface ListedAsset {
  readonly path: string;
  readonly size: number;
  modified: string;
  sha256: string;
  changeKey: string;
  text: string;
  readonly history: { readonly sha256: string; readonly text: string }[];
}

export interface ListedAssetReplaceStub {
  readonly textReads: (path: string) => number;
  replaceBytes(path: string, text?: string): void;
  restoreFirstBytes(path: string): void;
  announceFilesChanged(publication?: {
    path: string;
    read: () => string | undefined;
  }): Promise<void>;
  uninstall(): void;
}

function digest(revision: number): string {
  return revision.toString(16).padStart(64, '0');
}

function partsEtag(sha256: string): string {
  return `"sha256-parts-8388608-${sha256}"`;
}

function wholeFileEtag(sha256: string): string {
  return `"sha256-${sha256}"`;
}

function cloudVersion(mode: ReplaceMode, asset: ListedAsset) {
  if (mode === 'cloud')
    return {
      assetId: `asset-${asset.path}`,
      sha256: asset.sha256,
      etag: wholeFileEtag(asset.sha256),
    };
  if (mode === 'cloud-multipart')
    return { assetId: `asset-${asset.path}`, etag: partsEtag(asset.sha256) };
  return {};
}

function changeKey(revision: number): string {
  return revision.toString(16).padStart(16, '0');
}

function listingRow(
  mode: ReplaceMode,
  rowKind: ListedRowKind,
  localVersion: LocalRowVersion,
  asset: ListedAsset,
) {
  const ext = asset.path.slice(asset.path.lastIndexOf('.'));
  return {
    kind: rowKind,
    docName: asset.path,
    path: asset.path,
    docExt: ext,
    assetExt: rowKind === 'file' ? ext.slice(1) : ext,
    size: asset.size,
    modified: asset.modified,
    isSymlink: false,
    canonicalDocName: null,
    targetPath: null,
    ...cloudVersion(mode, asset),
    ...(mode === 'local' && localVersion === 'change-key' ? { changeKey: asset.changeKey } : {}),
  };
}

export function stubListedAssetReplace(
  mode: ReplaceMode,
  assets: Readonly<Record<string, string>>,
  rowKind: ListedRowKind = 'asset',
  localVersion: LocalRowVersion = 'change-key',
): ListedAssetReplaceStub {
  const originalFetch = globalThis.fetch;
  let revision = 0;
  let documentsReads = 0;
  const textReads = new Map<string, number>();
  const listed = new Map<string, ListedAsset>(
    Object.entries(assets).map(([path, text]) => {
      const sha256 = digest(++revision);
      return [
        path,
        {
          path,
          size: 4096,
          modified: '2026-10-01T00:00:00.000Z',
          sha256,
          changeKey: changeKey(revision),
          text,
          history: [{ sha256, text }],
        },
      ];
    }),
  );
  window.history.replaceState(null, '', mode === 'local' ? '/' : '/projects/p1/');
  setBrowserBrainId(mode === 'local' ? null : 'p1');
  __resetDocumentListInflightForTests();
  brainListingFake.listBrainEntries.mockImplementation(async () => {
    documentsReads++;
    return listingOf(
      [...listed.values()].map((asset) => listingRow(mode, rowKind, localVersion, asset)),
    );
  });
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const path = assetRoutePath(input);
    if (path !== null) {
      textReads.set(path, (textReads.get(path) ?? 0) + 1);
      const asset = listed.get(path);
      return Promise.resolve(
        asset === undefined ? new Response('Not found', { status: 404 }) : new Response(asset.text),
      );
    }
    return Promise.resolve(new Response('not stubbed', { status: 404 }));
  }) as typeof globalThis.fetch;

  return {
    textReads: (path) => textReads.get(path) ?? 0,
    replaceBytes(path, text) {
      const asset = listed.get(path);
      if (asset === undefined) throw new Error(`${path} is not listed`);
      if (mode !== 'local') asset.sha256 = digest(++revision);
      else if (localVersion === 'change-key') asset.changeKey = changeKey(++revision);
      else asset.modified = new Date(Date.parse(asset.modified) + 1_000).toISOString();
      if (text !== undefined) asset.text = text;
      asset.history.push({ sha256: asset.sha256, text: asset.text });
    },
    restoreFirstBytes(path) {
      const asset = listed.get(path);
      if (asset === undefined) throw new Error(`${path} is not listed`);
      if (mode === 'local') throw new Error('restoring a file version is a Cloud operation');
      const [first] = asset.history;
      if (first === undefined) throw new Error(`${path} has no first version`);
      asset.sha256 = first.sha256;
      asset.text = first.text;
      asset.history.push(first);
    },
    async announceFilesChanged(publication?: { path: string; read: () => string | undefined }) {
      const before = documentsReads;
      act(() => emitDocumentsChanged(['files']));
      await waitFor(() => {
        expect(documentsReads).toBeGreaterThan(before);
        if (publication !== undefined) {
          const asset = listed.get(publication.path);
          if (asset === undefined) throw new Error(`${publication.path} is not listed`);
          const version =
            mode === 'cloud'
              ? wholeFileEtag(asset.sha256)
              : mode === 'cloud-multipart'
                ? partsEtag(asset.sha256)
                : localVersion === 'change-key'
                  ? asset.changeKey
                  : `${asset.size}-${asset.modified}`;
          expect(publication.read()).toBe(version);
        }
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    },
    uninstall() {
      globalThis.fetch = originalFetch;
      brainListingFake.listBrainEntries.mockReset();
      window.history.replaceState(null, '', '/');
      setBrowserBrainId(null);
      __resetDocumentListInflightForTests();
    },
  };
}

export function expectSameAssetRequest(before: string, after: string, assetPath: string): void {
  const earlier = new URL(before, 'http://localhost');
  const later = new URL(after, 'http://localhost');
  expect({
    pathname: later.pathname,
    addressesAsset: decodeURIComponent(`${later.pathname}${later.search}`).includes(assetPath),
  }).toEqual({ pathname: earlier.pathname, addressesAsset: true });
}

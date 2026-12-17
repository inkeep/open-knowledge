import type { InlineAssetMediaKind } from '@inkeep/openknowledge-core/constants/upload';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { describe, expect, test } from 'vitest';
import { createNamespaceListingSource } from '@/components/file-tree-listing-sources';
import {
  applyDuplicateToDocuments,
  applyRenameToDocuments,
} from '@/components/file-tree-operations';
import { withPendingUploadRows } from '@/components/file-tree-pending-uploads';
import type { FileEntry } from '@/components/file-tree-utils';
import { assetNavigationTarget } from '@/components/navigation-targets';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { fileItemsOf } from '../../../server/src/file-listing.ts';
import { type AssetView, assetVersionViewOf, assetViewOf } from './asset-view';

const SIZE = 4096;
const STORED_AT = Date.UTC(2026, 9, 1);

interface StoredFile {
  readonly path: string;
  readonly storedClass: string;
  readonly servedType: string;
}

function leafOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function folderOf(path: string): string {
  return path.slice(0, path.lastIndexOf('/'));
}

async function listedItemOf(file: StoredFile) {
  const [item] = await fileItemsOf(
    { pageExists: () => false },
    [
      {
        kind: 'asset',
        id: generateResourceId('asset'),
        parentFolderId: null,
        path: file.path,
        createdAt: STORED_AT,
        updatedAt: STORED_AT,
        state: 'complete',
        size: SIZE,
        assetClass: file.storedClass,
        contentType: file.servedType,
        sha256: null,
        etag: '"stored"',
        executable: false,
      },
    ],
    false,
  );
  if (item?.kind !== 'asset') throw new Error(`the listing has no asset ${file.path}`);
  return { ...item, brainId: FIXTURE_BRAIN_ID, historyBytes: 0 };
}

async function kindTheNamespaceListingGives(
  path: string,
  item: Readonly<Record<string, unknown>>,
): Promise<InlineAssetMediaKind | null> {
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://brain.example',
    fetch: async () =>
      Response.json({
        items: [item],
        nextCursor: null,
        folderRevision: '1',
      }),
  });
  const source = createNamespaceListingSource(
    async () => client,
    () => 'p1',
  );
  const result = await source.listPage({
    path: folderOf(path),
    sort: { order: 'default', lexicographic: 'default', reverse: false },
    limit: 50,
    signal: new AbortController().signal,
    messages: { fallbackErrorTitle: 'Could not load files' },
  });
  if (result.kind !== 'page') throw new Error(`the namespace listing answered ${result.kind}`);
  const entry = result.page.entries.find((candidate) => candidate.path === path);
  if (entry?.kind !== 'asset') throw new Error(`the namespace listing has no asset ${path}`);
  return entry.mediaKind;
}

function versionOf(file: StoredFile): AssetVersion {
  return {
    brainId: FIXTURE_BRAIN_ID,
    assetId: 'ast_01jxk2m3n4p5q6r7s8t9v0w1x2',
    version: 'v1',
    etag: `"sha256-${'a'.repeat(64)}"`,
    size: SIZE,
    contentType: file.servedType,
    assetClass: file.storedClass,
    source: 'upload',
    createdAt: '2026-11-01T09:00:00.000Z',
    current: false,
    restoredFrom: null,
    name: leafOf(file.path),
  };
}

function viewOpenedWith(
  file: StoredFile,
  mediaKind: InlineAssetMediaKind | null,
  listedClass: string | undefined,
): AssetView['kind'] {
  return assetViewOf({ mediaKind, name: file.path, assetClass: listedClass, byteLength: SIZE })
    .kind;
}

interface EntryPointRow extends StoredFile {
  readonly kind: InlineAssetMediaKind | null;
  readonly view: AssetView['kind'];
}

const OCTET = 'application/octet-stream';

describe('every way of reaching a stored file previews it the same way', () => {
  test.each<EntryPointRow>([
    {
      path: 'skills/demo/LOGO.PNG',
      storedClass: 'skillfile',
      servedType: OCTET,
      kind: 'image',
      view: 'image',
    },
    {
      path: 'skills/demo/logo.svg',
      storedClass: 'skillfile',
      servedType: OCTET,
      kind: null,
      view: 'card',
    },
    {
      path: 'art/anim.png',
      storedClass: 'apng',
      servedType: 'image/apng',
      kind: 'image',
      view: 'image',
    },
    {
      path: 'art/icon.bmp',
      storedClass: 'bmp',
      servedType: 'image/bmp',
      kind: 'image',
      view: 'image',
    },
    {
      path: 'art/favicon.ico',
      storedClass: 'ico',
      servedType: OCTET,
      kind: 'image',
      view: 'image',
    },
    {
      path: 'art/photo.heic',
      storedClass: 'heic',
      servedType: 'image/heic',
      kind: null,
      view: 'card',
    },
    {
      path: 'art/photo.heif',
      storedClass: 'heif',
      servedType: 'image/heif',
      kind: null,
      view: 'card',
    },
    {
      path: 'art/scan.tiff',
      storedClass: 'tiff',
      servedType: 'image/tiff',
      kind: null,
      view: 'card',
    },
    {
      path: 'docs/paper.pdf',
      storedClass: 'pdf',
      servedType: 'application/pdf',
      kind: 'pdf',
      view: 'pdf',
    },
    {
      path: 'docs/diagram.mmd',
      storedClass: 'text',
      servedType: 'text/plain',
      kind: 'mermaid',
      view: 'mermaid',
    },
    { path: 'docs/blob.bin', storedClass: 'generic', servedType: OCTET, kind: null, view: 'card' },
  ])(
    '$path of class $storedClass carries kind $kind and opens as $view from the listing, the sidebar, a link and its history',
    async ({ kind, view, ...file }) => {
      const listed = await listedItemOf(file);
      expect(listed.assetClass).toBe(file.storedClass);
      const sidebarKind = await kindTheNamespaceListingGives(file.path, listed);
      const link = assetNavigationTarget(file.path, file.storedClass);

      expect({
        listing: listed.mediaKind,
        sidebar: sidebarKind,
        link: link.mediaKind,
      }).toEqual({ listing: kind, sidebar: kind, link: kind });

      expect({
        sidebar: viewOpenedWith(file, sidebarKind, file.storedClass),
        link: viewOpenedWith(file, link.mediaKind, file.storedClass),
        history: assetVersionViewOf(versionOf(file), false).kind,
      }).toEqual({ sidebar: view, link: view, history: view });
    },
  );
});

function kindOfAssetAt(entries: readonly FileEntry[], path: string): InlineAssetMediaKind | null {
  const entry = entries.find((candidate) => candidate.kind === 'asset' && candidate.path === path);
  if (entry?.kind !== 'asset') throw new Error(`no sidebar asset ${path}`);
  return entry.mediaKind;
}

describe('a stored file whose class is not listed yet carries the same kind in the sidebar as from a link', () => {
  test.each<{ readonly path: string; readonly kind: InlineAssetMediaKind | null }>([
    { path: 'art/icon.bmp', kind: 'image' },
    { path: 'art/favicon.ico', kind: 'image' },
    { path: 'art/anim.apng', kind: 'image' },
    { path: 'art/photo.png', kind: 'image' },
    { path: 'art/scan.tiff', kind: null },
    { path: 'docs/diagram.mmd', kind: 'mermaid' },
    { path: 'docs/blob.dat', kind: null },
  ])(
    '$path carries kind $kind as a linked entry, an upload, a rename, a copy, a link and a restored tab',
    async ({ path, kind }) => {
      const linkedEntry = await kindTheNamespaceListingGives(path, {
        kind: 'symlink',
        id: generateResourceId('symlink'),
        brainId: FIXTURE_BRAIN_ID,
        path,
        createdAt: new Date(STORED_AT).toISOString(),
        updatedAt: new Date(STORED_AT).toISOString(),
        linkTarget: `../media/${leafOf(path)}`,
        resolved: { kind: 'asset', assetId: generateResourceId('asset') },
      });
      const uploading = withPendingUploadRows([], new Map(), new Set([path]), {
        showHiddenFiles: true,
      }).documents;
      const renamed = applyRenameToDocuments(
        [
          {
            kind: 'document',
            documentPath: 'drafts/note.md',
            docExt: '.md',
            size: SIZE,
            modified: 'now',
          },
        ],
        [],
        [],
        [{ fromPath: 'drafts/note.md', toPath: path }],
      );
      const copied = applyDuplicateToDocuments(
        [],
        { kind: 'asset', path: 'drafts/original', name: 'original' },
        { kind: 'asset', path, duplicatedPaths: [] },
      );

      expect({
        linkedEntry,
        uploading: kindOfAssetAt(uploading, path),
        renamed: kindOfAssetAt(renamed, path),
        copied: kindOfAssetAt(copied, path),
        linkOrRestoredTab: assetNavigationTarget(path, undefined).mediaKind,
      }).toEqual({
        linkedEntry: kind,
        uploading: kind,
        renamed: kind,
        copied: kind,
        linkOrRestoredTab: kind,
      });
    },
  );
});

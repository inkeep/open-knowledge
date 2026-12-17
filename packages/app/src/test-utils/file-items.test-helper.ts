import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import type {
  AssetItem,
  DocumentItem,
  FileEntry,
  FileListEntry,
  FilePage,
  FileReference,
  FolderItem,
  ListedFile,
  SymlinkItem,
} from '@inkeep/openknowledge-core/schemas/api';

const RECORDED_AT = '2026-01-01T00:00:00.000Z';
export const FIXTURE_BRAIN_ID = 'brn_01jcx3r7m8e9fq2v5w6yz0fixt';

const ids = new Map<string, string>();

function idOf(kind: 'document' | 'asset' | 'folder' | 'symlink', path: string): string {
  const key = `${kind}:${path}`;
  const held = ids.get(key);
  if (held !== undefined) return held;
  const minted = generateResourceId(kind);
  ids.set(key, minted);
  return minted;
}

export function documentItem(path: string, fields: Partial<DocumentItem> = {}): DocumentItem {
  const markdown = /\.mdx?$/i.test(path);
  return {
    kind: 'document',
    id: idOf('document', path),
    brainId: FIXTURE_BRAIN_ID,
    path,
    createdAt: RECORDED_AT,
    updatedAt: RECORDED_AT,
    title: (path.split('/').pop() ?? path).replace(/\.mdx?$/i, ''),
    documentType: markdown ? 'markdown' : 'text',
    size: 0,
    version: 'e1.1',
    executable: false,
    ...fields,
  };
}

export function assetItem(path: string, fields: Partial<AssetItem> = {}): AssetItem {
  return {
    kind: 'asset',
    id: idOf('asset', path),
    brainId: FIXTURE_BRAIN_ID,
    path,
    createdAt: RECORDED_AT,
    updatedAt: RECORDED_AT,
    size: 1,
    contentType: 'application/octet-stream',
    assetClass: 'generic',
    mediaKind: null,
    sha256: null,
    etag: `"${path}"`,
    executable: false,
    status: 'complete',
    assetReason: null,
    ...fields,
  };
}

export function uploadedAssetItem(
  path: string,
  fields: Partial<AssetItem> = {},
): Omit<AssetItem, 'link' | 'expiresAt'> {
  const { link: _link, expiresAt: _expiresAt, ...asset } = assetItem(path, fields);
  return asset;
}

export function uploadingAssetItem(
  path: string,
  status: 'uploading' | 'incomplete' = 'uploading',
  fields: Partial<AssetItem> = {},
): AssetItem {
  return assetItem(path, {
    status,
    contentType: null,
    sha256: null,
    etag: null,
    ...fields,
  });
}

export function linkedAssetItem(
  path: string,
  link: string,
  fields: Partial<AssetItem> = {},
): AssetItem {
  return assetItem(path, {
    link,
    expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    ...fields,
  });
}

export function folderItem(path: string, fields: Partial<FolderItem> = {}): FolderItem {
  return {
    kind: 'folder',
    id: idOf('folder', path),
    brainId: FIXTURE_BRAIN_ID,
    path,
    createdAt: RECORDED_AT,
    updatedAt: RECORDED_AT,
    hasChildren: false,
    ...fields,
  };
}

export function symlinkItem(
  path: string,
  linkTarget: string,
  resolved: FileReference | null,
  fields: Partial<SymlinkItem> = {},
): SymlinkItem {
  return {
    kind: 'symlink',
    id: idOf('symlink', path),
    brainId: FIXTURE_BRAIN_ID,
    path,
    createdAt: RECORDED_AT,
    updatedAt: RECORDED_AT,
    linkTarget,
    resolved,
    ...fields,
  };
}

export function withAncestorFolders(items: readonly ListedFile[]): ListedFile[] {
  const listed = new Set(items.map((item) => item.path));
  const folders = new Map<string, FolderItem>();
  for (const item of items) {
    const parts = item.path.split('/');
    for (let depth = 1; depth < parts.length; depth += 1) {
      const path = parts.slice(0, depth).join('/');
      if (!listed.has(path) && !folders.has(path))
        folders.set(path, folderItem(path, { hasChildren: true }));
    }
  }
  return [...folders.values(), ...items];
}

export function folderReference(path: string): FileReference {
  return { kind: 'folder', folderId: idOf('folder', path) };
}

function listedEntryOf(item: FileEntry): FileListEntry {
  return item.kind === 'document' || item.kind === 'asset' ? { historyBytes: 0, ...item } : item;
}

export function filePage(items: readonly FileEntry[], nextCursor: string | null = null): FilePage {
  return { items: items.map(listedEntryOf), nextCursor, folderRevision: null };
}

export function filePageAnswer(
  items: readonly FileEntry[],
  options: { readonly nextCursor?: string | null; readonly etag?: string } = {},
): Response {
  return Response.json(filePage(items, options.nextCursor ?? null), {
    headers: options.etag === undefined ? {} : { etag: options.etag },
  });
}

export function isFileListRequest(input: RequestInfo | URL): boolean {
  const url = new URL(input instanceof Request ? input.url : String(input), 'http://localhost');
  return /\/v1\/brains\/[^/]+\/files$/.test(url.pathname);
}

export function filesListedAt(items: readonly ListedFile[], url: URL): FilePage {
  const id = url.searchParams.get('folderId');
  const folder =
    id === null
      ? (url.searchParams.get('folderPath') ?? '')
      : items.find((item) => item.kind === 'folder' && item.id === id)?.path;
  if (folder === undefined) throw new Error(`Missing fixture folder ${id}`);
  const recursive = url.searchParams.get('recursive') === 'true';
  const prefix = folder === '' ? '' : `${folder}/`;
  return filePage(
    items.filter((item) => {
      if (!item.path.startsWith(prefix)) return false;
      return recursive || !item.path.slice(prefix.length).includes('/');
    }),
  );
}

export function filesAnswer(items: readonly ListedFile[]) {
  return (request: Request) => ({
    status: 200 as const,
    headers: {},
    body: filesListedAt(items, new URL(request.url)),
  });
}

export function isWholeBrainListing(url: URL): boolean {
  return (
    /\/v1\/brains\/[^/]+\/files$/.test(url.pathname) && url.searchParams.get('recursive') === 'true'
  );
}

import { storedAssetMediaKind } from '@inkeep/openknowledge-core/asset-type';
import {
  FILE_GROUPS,
  FILE_NAME_ORDERS,
  FILE_SORT_ORDERS,
} from '@inkeep/openknowledge-core/public-api';
import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import type {
  AssetItem,
  DocumentItem,
  DocumentListEntry,
  FolderItem,
  FileEntry as ListedFile,
} from '@inkeep/openknowledge-core/schemas/api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { compareFileOrder, type FileOrderItem, type FilesOrder } from './file-tree-order';

type FixtureKind = 'document' | 'asset' | 'folder' | 'symlink';

const FIXTURE_CREATED_AT = new Date(0).toISOString();
const FIXTURE_BRAIN_ID = 'brn_01jcx3r7m8e9fq2v5w6yz0fixt';
const pathsByFolderId = new Map<string, string>();
const pathsByFixtureId = new Map<string, string>();

function hex32(key: string): string {
  let out = '';
  for (let seed = 0; seed < 4; seed += 1) {
    let hash = 2_166_136_261 ^ seed;
    for (const char of key) {
      hash ^= char.charCodeAt(0);
      hash = Math.imul(hash, 16_777_619);
    }
    out += (hash >>> 0).toString(16).padStart(8, '0');
  }
  return out;
}

export function fixtureId(kind: FixtureKind, path: string): string {
  const hex = hex32(`${kind}:${path}`);
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  const id = resourceIdFromUuid(kind, uuid);
  if (kind === 'folder') pathsByFolderId.set(id, path);
  pathsByFixtureId.set(id, path);
  return id;
}

export function fixturePath(id: string): string | undefined {
  return pathsByFixtureId.get(id);
}

export function fixtureFolderPath(folderId: string): string | undefined {
  return pathsByFolderId.get(folderId);
}

export interface NamespaceFixtureRequest {
  readonly kind: 'children' | 'revisions' | 'folder';
  readonly parentPath: string;
  readonly cursor?: string;
  readonly limit: number;
  readonly ifNoneMatch?: string;
  readonly query: URLSearchParams;
  readonly folderIds: readonly string[];
  readonly paths: readonly string[];
}

function parentOf(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}

function leafOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function resolvedPath(linkPath: string, target: string): string {
  const segments = target.startsWith('/') ? [] : parentOf(linkPath).split('/').filter(Boolean);
  for (const segment of target.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') segments.pop();
    else segments.push(segment);
  }
  return segments.join('/');
}

function isMarkdownExtension(docExt: string): boolean {
  return /^\.mdx?$/i.test(docExt);
}

function pathOf(entry: DocumentListEntry): string | undefined {
  if (entry.kind !== 'document') return entry.path ?? entry.docName;
  if (entry.docName === undefined) return undefined;
  const docExt = entry.docExt ?? '.md';
  return isMarkdownExtension(docExt) || !entry.docName.endsWith(docExt)
    ? `${entry.docName}${docExt}`
    : entry.docName;
}

function linkItem(
  path: string,
  updatedAt: string,
  target: string,
  targetKind: string | undefined,
  broken: boolean,
): ListedFile {
  const targetPath = resolvedPath(path, target);
  return {
    kind: 'symlink',
    id: fixtureId('symlink', path),
    brainId: FIXTURE_BRAIN_ID,
    path,
    createdAt: FIXTURE_CREATED_AT,
    updatedAt,
    linkTarget: target,
    resolved: broken
      ? null
      : targetKind === 'folder'
        ? { kind: 'folder', folderId: fixtureId('folder', targetPath) }
        : targetKind === 'document'
          ? { kind: 'document', documentId: fixtureId('document', targetPath) }
          : { kind: 'asset', assetId: fixtureId('asset', targetPath) },
  };
}

function itemOf(entry: DocumentListEntry, path: string): ListedFile {
  const updatedAt = entry.modified || FIXTURE_CREATED_AT;
  if (entry.kind === 'symlink')
    return linkItem(
      path,
      updatedAt,
      entry.symlinkTarget ?? entry.targetPath ?? '',
      entry.symlinkTargetKind,
      entry.symlinkBroken === true,
    );
  if (entry.isSymlink && entry.targetPath)
    return linkItem(path, updatedAt, entry.targetPath, entry.kind, false);
  if (entry.kind === 'document')
    return {
      kind: 'document',
      id: fixtureId('document', path),
      brainId: FIXTURE_BRAIN_ID,
      path,
      createdAt: FIXTURE_CREATED_AT,
      updatedAt,
      title: leafOf(entry.docName ?? path),
      documentType: isMarkdownExtension(entry.docExt ?? '.md') ? 'markdown' : 'text',
      size: entry.size ?? 0,
      version: 'fixture.1',
      executable: false,
    };
  const assetClass = (entry.assetClass ?? entry.assetExt ?? entry.docExt ?? '').replace(/^\./, '');
  const status =
    entry.state === undefined || entry.state === 'complete'
      ? 'complete'
      : entry.state === 'incomplete'
        ? 'incomplete'
        : 'uploading';
  return {
    kind: 'asset',
    id: fixtureId('asset', path),
    brainId: FIXTURE_BRAIN_ID,
    path,
    createdAt: FIXTURE_CREATED_AT,
    updatedAt,
    size: entry.size ?? 0,
    contentType: status === 'complete' ? 'application/octet-stream' : null,
    assetClass: assetClass === '' ? 'generic' : assetClass,
    mediaKind: storedAssetMediaKind({ assetClass, name: path }),
    sha256: null,
    etag: null,
    executable: false,
    status,
    assetReason: null,
  };
}

function filesByFolder(documents: readonly DocumentListEntry[]): Map<string, ListedFile[]> {
  const byFolder = new Map<string, ListedFile[]>();
  const add = (item: ListedFile) => {
    const folder = parentOf(item.path);
    const list = byFolder.get(folder);
    if (list === undefined) byFolder.set(folder, [item]);
    else if (!list.some((existing) => existing.path === item.path)) list.push(item);
  };
  const folders = new Set<string>();
  for (const entry of documents) {
    const path = pathOf(entry);
    if (path === undefined) continue;
    const segments = path.split('/');
    for (let index = 1; index < segments.length; index += 1)
      folders.add(segments.slice(0, index).join('/'));
    if (entry.kind === 'folder' && !(entry.isSymlink && entry.targetPath)) folders.add(path);
  }
  for (const folder of folders) {
    const listed = documents.find((entry) => entry.kind === 'folder' && pathOf(entry) === folder);
    const id = typeof listed?.folderId === 'string' ? listed.folderId : fixtureId('folder', folder);
    pathsByFolderId.set(id, folder);
    pathsByFixtureId.set(id, folder);
    add({
      kind: 'folder',
      id,
      brainId: FIXTURE_BRAIN_ID,
      path: folder,
      createdAt: FIXTURE_CREATED_AT,
      updatedAt: listed?.modified || FIXTURE_CREATED_AT,
      hasChildren:
        listed?.hasChildren ??
        documents.some((entry) => {
          const path = pathOf(entry);
          return path !== undefined && parentOf(path) === folder;
        }),
    });
  }
  for (const entry of documents) {
    const path = pathOf(entry);
    if (path === undefined || folders.has(path)) continue;
    add(itemOf(entry, path));
  }
  return byFolder;
}

const TREE_SORT_FIELDS = ['name', 'extension', 'updatedAt'] as const;

function chosen<Value extends string>(
  values: readonly Value[],
  asked: string | null,
  fallback: Value,
): Value {
  return values.find((value) => value === asked) ?? fallback;
}

function filesOrderOfQuery(query: URLSearchParams): FilesOrder {
  return {
    group: chosen(FILE_GROUPS, query.get('group'), 'none'),
    sortBy: chosen(TREE_SORT_FIELDS, query.get('sortBy'), 'name'),
    sortOrder: chosen(FILE_SORT_ORDERS, query.get('sortOrder'), 'asc'),
    nameOrder: chosen(FILE_NAME_ORDERS, query.get('nameOrder'), 'natural'),
  };
}

function orderItemOf(item: ListedFile): FileOrderItem {
  return {
    folder: item.kind === 'folder',
    path: item.path,
    id: item.id,
    updatedAt: Date.parse(item.updatedAt),
  };
}

export function parseNamespaceRequest(
  url: string,
  init?: RequestInit,
): NamespaceFixtureRequest | undefined {
  const parsed = new URL(url, 'http://localhost');
  const ifNoneMatch = new Headers(init?.headers).get('if-none-match');
  const folderIdMatch = /\/v1\/brains\/[^/]+\/folders\/(fld_[^/]+)$/.exec(parsed.pathname)?.[1];
  if (folderIdMatch && (init?.method ?? 'GET').toUpperCase() === 'GET') {
    return {
      kind: 'folder',
      parentPath: fixtureFolderPath(folderIdMatch) ?? '',
      limit: 1,
      query: parsed.searchParams,
      folderIds: [folderIdMatch],
      paths: [],
    };
  }
  if (/\/v1\/brains\/[^/]+\/files$/.test(parsed.pathname)) {
    const cursor = parsed.searchParams.get('cursor');
    const folderId = parsed.searchParams.get('folderId');
    return {
      kind: 'children',
      parentPath:
        parsed.searchParams.get('folderPath') ??
        (folderId === null ? '' : (fixtureFolderPath(folderId) ?? '')),
      ...(cursor === null ? {} : { cursor }),
      limit: Number(parsed.searchParams.get('limit') ?? '50'),
      ...(ifNoneMatch === null ? {} : { ifNoneMatch }),
      query: parsed.searchParams,
      folderIds: [],
      paths: [],
    };
  }
  if (/\/v1\/brains\/[^/]+\/folders\/revisions$/.test(parsed.pathname)) {
    const body =
      typeof init?.body === 'string' ? (JSON.parse(init.body) as { folderIds?: string[] }) : {};
    const folderIds = body.folderIds ?? [];
    return {
      kind: 'revisions',
      parentPath: '',
      limit: 0,
      query: parsed.searchParams,
      folderIds,
      paths: folderIds.map((folderId) => fixtureFolderPath(folderId) ?? folderId),
    };
  }
  return undefined;
}

export function namespaceListingResponse(
  request: NamespaceFixtureRequest,
  documents: readonly DocumentListEntry[],
  options: {
    readonly revision?: number | string | ((path: string) => number | string | null);
    readonly etag?: string;
  } = {},
): Response {
  const revisionOf = (path: string) => {
    const revision =
      typeof options.revision === 'function' ? options.revision(path) : (options.revision ?? 1);
    return revision === null ? null : String(revision);
  };
  const byFolder = filesByFolder(documents);
  const folderPaths = new Set(
    [...byFolder.values()].flat().flatMap((item) => (item.kind === 'folder' ? [item.path] : [])),
  );
  if (request.kind === 'revisions') {
    return Response.json({
      items: request.folderIds.map((folderId, index) => {
        const path = request.paths[index] ?? '';
        return { folderId, revision: folderPaths.has(path) ? revisionOf(path) : null };
      }),
    });
  }
  if (request.kind === 'folder') {
    const folder = [...byFolder.values()]
      .flat()
      .find((item) => item.kind === 'folder' && item.id === request.folderIds[0]);
    if (folder) return Response.json(folder);
  }
  if (
    request.kind === 'folder' ||
    (request.parentPath !== '' && !folderPaths.has(request.parentPath))
  ) {
    const { body, headers, status } = publicApiErrorEnvelope(
      'NOT_FOUND',
      'Folder not found',
      { defined: true },
      { resource: 'folder' },
    );
    return new Response(body, { headers, status });
  }
  if (
    options.etag !== undefined &&
    request.cursor === undefined &&
    request.ifNoneMatch === options.etag
  )
    return new Response(null, { status: 304, headers: { etag: options.etag } });
  const order = filesOrderOfQuery(request.query);
  const recursive = request.query.get('recursive') === 'true';
  const kinds = request.query.getAll('kind');
  const under = (path: string) =>
    request.parentPath === '' || path.startsWith(`${request.parentPath}/`);
  const listed = recursive
    ? [...byFolder.entries()].flatMap(([folder, children]) =>
        folder === request.parentPath || under(folder) ? children : [],
      )
    : (byFolder.get(request.parentPath) ?? []);
  const items = listed
    .filter((item) => kinds.length === 0 || kinds.includes(item.kind))
    .sort((left, right) => compareFileOrder(orderItemOf(left), orderItemOf(right), order));
  const offset = request.cursor === undefined ? 0 : Number(request.cursor);
  const page = items.slice(offset, offset + request.limit);
  const next = offset + page.length;
  return Response.json(
    {
      items: page,
      nextCursor: next < items.length ? String(next) : null,
      folderRevision: recursive ? null : (revisionOf(request.parentPath) ?? '0'),
    },
    options.etag === undefined ? {} : { headers: { etag: options.etag } },
  );
}

export interface FolderListingServer {
  readonly listings: { readonly folderPath: string; readonly recursive: boolean }[];
  answer(url: string, init?: RequestInit): Promise<Response> | undefined;
  changed(): void;
  setReachable(reachable: boolean): void;
}

const STATUS_CODES: Readonly<Record<number, Parameters<typeof publicApiErrorEnvelope>[0]>> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  412: 'PRECONDITION_FAILED',
  429: 'TOO_MANY_REQUESTS',
  503: 'SERVICE_UNAVAILABLE',
  504: 'GATEWAY_TIMEOUT',
};

function refusalResponse(error: { readonly message: string; readonly status: number }): Response {
  const { body, headers, status } = publicApiErrorEnvelope(
    STATUS_CODES[error.status] ?? 'INTERNAL_SERVER_ERROR',
    error.message,
  );
  return new Response(body, { headers, status });
}

export function serveFolderListings(
  listFolder: (
    folderPath: string,
    signal: AbortSignal | undefined,
  ) => readonly unknown[] | Promise<readonly unknown[]>,
  options: { readonly revisionOf?: (folderPath: string) => string } = {},
): FolderListingServer {
  let epoch = 1;
  let reachable = true;
  const revisionOf = (folderPath: string) =>
    options.revisionOf === undefined ? String(epoch) : hex32(options.revisionOf(folderPath));
  const listings: { folderPath: string; recursive: boolean }[] = [];
  return {
    listings,
    changed() {
      epoch += 1;
    },
    setReachable(next) {
      reachable = next;
    },
    answer(url, init) {
      const request = parseNamespaceRequest(url, init);
      if (request === undefined) return undefined;
      if (!reachable) return Promise.reject(new TypeError('Failed to fetch'));
      if (request.kind === 'folder')
        return Promise.resolve(
          Response.json(fixtureFileItem('folder', request.parentPath, request.folderIds[0])),
        );
      if (request.kind === 'revisions')
        return Promise.resolve(
          Response.json({
            items: request.folderIds.map((folderId, index) => ({
              folderId,
              revision: revisionOf(request.paths[index] ?? folderId),
            })),
          }),
        );
      if (request.parentPath === '' && request.cursor === undefined && request.limit === 1)
        return Promise.resolve(
          Response.json({ items: [], nextCursor: null, folderRevision: revisionOf('') }),
        );
      const folderPath = request.parentPath;
      const revision = revisionOf(folderPath);
      listings.push({ folderPath, recursive: request.query.get('recursive') === 'true' });
      return (async () => {
        let entries: readonly unknown[];
        try {
          entries = await listFolder(folderPath, init?.signal ?? undefined);
        } catch (error) {
          const failure = error as { message: string; status: number | null; source?: string };
          if (failure.source === 'transport' || failure.status === null)
            throw new TypeError(failure.message);
          return refusalResponse({ message: failure.message, status: failure.status });
        }
        const listed = entries as readonly DocumentListEntry[];
        const withFolder: readonly DocumentListEntry[] =
          folderPath === ''
            ? listed
            : [...listed, { kind: 'folder', path: folderPath } as DocumentListEntry];
        return namespaceListingResponse(request, withFolder, { revision: () => revision });
      })();
    },
  };
}

type FileActionItemKind = 'document' | 'folder' | 'asset';

export type FileActionFixtureItem = DocumentItem | FolderItem | AssetItem;

export function fixtureFileItem(
  kind: FileActionItemKind,
  path: string,
  id: string = fixtureId(kind, path),
): FileActionFixtureItem {
  const recorded = { id, brainId: FIXTURE_BRAIN_ID, path, createdAt: FIXTURE_CREATED_AT };
  if (kind === 'folder')
    return { kind, ...recorded, updatedAt: FIXTURE_CREATED_AT, hasChildren: false };
  if (kind === 'document')
    return {
      kind,
      ...recorded,
      updatedAt: FIXTURE_CREATED_AT,
      title: leafOf(path).replace(/\.mdx?$/i, ''),
      documentType: /\.mdx?$/i.test(path) ? 'markdown' : 'text',
      size: 0,
      version: 'fixture.1',
      executable: false,
    };
  return {
    kind,
    ...recorded,
    updatedAt: FIXTURE_CREATED_AT,
    size: 0,
    contentType: 'application/octet-stream',
    assetClass: 'generic',
    mediaKind: storedAssetMediaKind({ assetClass: 'generic', name: path }),
    sha256: null,
    etag: null,
    executable: false,
    status: 'complete',
    assetReason: null,
  };
}

export interface FileActionFixtureRequest {
  readonly kind: FileActionItemKind | 'symlink';
  readonly action: 'move' | 'duplicate' | 'delete';
  readonly id: string;
  readonly path: string | undefined;
  readonly body: Record<string, unknown>;
  readonly query: URLSearchParams;
}

const FILE_ACTION_ROUTE =
  /\/v1\/brains\/[^/]+\/(documents|folders|assets|symlinks)\/([^/]+)(?:\/(move|duplicate))?$/;

const KIND_OF_COLLECTION = {
  documents: 'document',
  folders: 'folder',
  assets: 'asset',
  symlinks: 'symlink',
} as const;

function isCollection(value: string | undefined): value is keyof typeof KIND_OF_COLLECTION {
  return value !== undefined && Object.hasOwn(KIND_OF_COLLECTION, value);
}

export function parseFileActionRequest(
  url: string,
  init?: RequestInit,
): FileActionFixtureRequest | undefined {
  const parsed = new URL(url, 'http://localhost');
  const match = FILE_ACTION_ROUTE.exec(parsed.pathname);
  const collection = match?.[1];
  const encodedId = match?.[2];
  if (!isCollection(collection) || encodedId === undefined) return undefined;
  const method = (init?.method ?? 'GET').toUpperCase();
  const named = match?.[3] as 'move' | 'duplicate' | undefined;
  const action = named ?? (method === 'DELETE' ? 'delete' : undefined);
  if (action === undefined || (named !== undefined && method !== 'POST')) return undefined;
  const kind = KIND_OF_COLLECTION[collection];
  if (kind === 'symlink' && action !== 'delete') return undefined;
  const id = decodeURIComponent(encodedId);
  return {
    kind,
    action,
    id,
    path: fixturePath(id),
    body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {},
    query: parsed.searchParams,
  };
}

export const NO_LINK_CHANGES = { rewritten: [], skipped: [], incomplete: null } as const;

export function fileMovedAnswer(
  request: Pick<FileActionFixtureRequest, 'kind' | 'id'>,
  toPath: string,
  extra: { readonly links?: unknown; readonly moved?: unknown } = {},
): Response {
  if (request.kind === 'symlink') throw new Error('a link cannot be moved');
  return Response.json({
    [request.kind]: fixtureFileItem(request.kind, toPath, request.id),
    links: NO_LINK_CHANGES,
    ...extra,
  });
}

export function fileDuplicatedAnswer(
  kind: FileActionItemKind,
  copyPath: string,
  created?: readonly FileActionFixtureItem[],
): Response {
  const copy = fixtureFileItem(kind, copyPath);
  if (kind !== 'folder') return Response.json(copy, { status: 201 });
  return Response.json(
    { folder: copy, ...(created === undefined ? {} : { created }) },
    { status: 201 },
  );
}

export function fixtureTrashEntry(
  kind: FileActionItemKind,
  path: string,
  id: string,
  fields: { readonly expiresAt?: string; readonly fileCount?: number } = {},
) {
  return {
    id,
    kind,
    path,
    deletedAt: FIXTURE_CREATED_AT,
    createdAt: FIXTURE_CREATED_AT,
    expiresAt: fields.expiresAt ?? new Date(Date.now() + 30 * 86_400_000).toISOString(),
    bytes: null,
    fileCount: fields.fileCount ?? 1,
  };
}

export type DeletedFixtureReference =
  | { readonly kind: 'document'; readonly documentId: string }
  | { readonly kind: 'asset'; readonly assetId: string }
  | { readonly kind: 'folder'; readonly folderId: string };

export function fileDeletedAnswer(
  request: Pick<FileActionFixtureRequest, 'kind' | 'id' | 'path'>,
  trashEntry: ReturnType<typeof fixtureTrashEntry> | null,
  deleted?: readonly DeletedFixtureReference[],
): Response {
  const path = request.path ?? request.id;
  if (request.kind === 'symlink')
    return Response.json({
      symlink: {
        kind: 'symlink',
        id: request.id,
        brainId: FIXTURE_BRAIN_ID,
        path,
        createdAt: FIXTURE_CREATED_AT,
        updatedAt: FIXTURE_CREATED_AT,
        linkTarget: '',
        resolved: null,
      },
    });
  return Response.json({
    [request.kind]: fixtureFileItem(request.kind, path, request.id),
    trashEntry,
    ...(deleted === undefined ? {} : { deleted }),
  });
}

const LOOKUP_ROUTE = /\/v1\/brains\/[^/]+\/(documents|folders)\/lookup$/;

export function fixtureLookupAnswer(
  url: string,
  init: RequestInit | undefined,
  holds: (kind: 'document' | 'folder', path: string) => boolean,
): Response | undefined {
  const parsed = new URL(url, 'http://localhost');
  const collection = LOOKUP_ROUTE.exec(parsed.pathname)?.[1];
  if (collection === undefined || (init?.method ?? 'GET').toUpperCase() !== 'GET') return undefined;
  const kind = collection === 'documents' ? 'document' : 'folder';
  const path = parsed.searchParams.get('path') ?? '';
  if (holds(kind, path)) return Response.json(fixtureFileItem(kind, path));
  const { body, headers, status } = publicApiErrorEnvelope(
    'NOT_FOUND',
    `No ${kind} is at ${path}`,
    { defined: true },
    { resource: kind },
  );
  return new Response(body, { headers, status });
}

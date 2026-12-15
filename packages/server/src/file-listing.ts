import { createHash, randomUUID } from 'node:crypto';
import {
  DOCUMENT_OPEN_BYTE_LIMIT,
  epochMillisToIso,
  textFileYieldsToPageSibling,
} from '@inkeep/openknowledge-core';
import {
  SKILL_FILE_ASSET_EXT,
  storedAssetMediaKind,
  TEXT_ASSET_CLASS,
} from '@inkeep/openknowledge-core/asset-type';
import {
  compareNamespaceBytes,
  namespaceCaseRanks,
  namespaceNaturalKey,
  namespaceSortExtension,
  namespaceUnicodeKey,
} from '@inkeep/openknowledge-core/namespace/order';
import type {
  FileGroup,
  FileNameOrder,
  FileSortField,
  FileSortOrder,
} from '@inkeep/openknowledge-core/public-api';
import { isDocumentName } from '@inkeep/openknowledge-core/route-admit';
import type {
  KnownAssetItem as AssetItem,
  FileKind,
  FolderItem,
  KnownFileEntry,
  KnownFilePage,
  KnownFileReference,
  StoredFileReason,
  SymlinkItem,
} from '@inkeep/openknowledge-core/schemas/api';
import { publishedUploadState } from '@inkeep/openknowledge-core/uploads';
import { type DocumentItemReaderOptions, documentItemsOf } from './document-listing.ts';
import type { DocId } from './storage/doc-id.ts';
import type {
  NamespaceRepository,
  StoredFileListing,
  StoredFileReference,
  StoredFileRow,
} from './storage/providers.ts';

export interface DownloadLink {
  readonly link: string;
  readonly expiresAt: string;
}

type WithoutBrain<T> = T extends unknown ? Omit<T, 'brainId'> : never;

export type ListedFileEntry = WithoutBrain<KnownFileEntry>;

type ListedFilePage = Omit<KnownFilePage, 'items'> & {
  readonly items: ListedFileEntry[];
};

type FileEntry = ListedFileEntry;
type FilePage = ListedFilePage;

export interface FileItemOptions
  extends Pick<
    DocumentItemReaderOptions,
    'stats' | 'pageIdentityFallback' | 'resolveLaggingPageIdentity'
  > {
  readonly pageExists: (pagePath: string) => boolean;
  readonly failedConversionAssetIds?: () => ReadonlySet<string>;
  readonly downloadLinks?: (
    assetIds: readonly string[],
  ) => Promise<ReadonlyMap<string, DownloadLink | null>>;
}

interface ListingRevision {
  readonly value: string;
  readonly uploadTimes: Map<string, number>;
}

export type ReadListingRevision = () => ListingRevision;

export function createListingRevisionReader(read: () => string): ReadListingRevision {
  let current: ListingRevision | undefined;
  return () => {
    const value = read();
    if (current?.value !== value) current = { value, uploadTimes: new Map() };
    return current;
  };
}

export interface FileListingOptions extends FileItemOptions {
  readonly namespace: Pick<NamespaceRepository, 'listFiles'>;
  readonly revision?: ReadListingRevision;
}

export type FileListingFolder = { readonly id: string } | { readonly path: string } | null;

export interface FileListingQuery {
  readonly kinds: readonly FileKind[] | undefined;
  readonly folder: FileListingFolder;
  readonly recursive: boolean;
  readonly sortBy: FileSortField;
  readonly sortOrder: FileSortOrder;
  readonly group: FileGroup;
  readonly nameOrder: FileNameOrder;
  readonly cursor: string | undefined;
  readonly limit: number;
  readonly includeTotalCount: boolean;
  readonly includeDownloadLink: boolean;
  readonly ifNoneMatch: string | undefined;
}

export type FileListingAnswer =
  | { readonly kind: 'unchanged'; readonly etag: string }
  | { readonly kind: 'page'; readonly etag: string | undefined; readonly page: FilePage };

export class ListingChangedError extends Error {
  constructor() {
    super('The listing changed since its first page; list it again from the first page.');
    this.name = 'ListingChangedError';
  }
}

export class CursorMismatchError extends Error {
  constructor() {
    super('This cursor was issued for other filters, sorting or grouping.');
    this.name = 'CursorMismatchError';
  }
}

export class DownloadLinkRefusedError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super('A download link could not be made for an asset in this listing.');
    this.name = 'DownloadLinkRefusedError';
    this.reason = reason;
  }
}

export class InvalidListingCursorError extends Error {
  constructor() {
    super('This cursor was not issued by this server.');
    this.name = 'InvalidListingCursorError';
  }
}

function referenceOf(reference: StoredFileReference | null): KnownFileReference | null {
  if (reference === null) return null;
  switch (reference.kind) {
    case 'document':
      return { kind: 'document', documentId: reference.id };
    case 'asset':
      return { kind: 'asset', assetId: reference.id };
    case 'folder':
      return { kind: 'folder', folderId: reference.id };
  }
}

function assetReasonOf(
  row: Extract<StoredFileRow, { readonly kind: 'asset'; readonly state: 'complete' }>,
  options: FileItemOptions,
): StoredFileReason | null {
  if (row.path.toLowerCase().endsWith('.svg')) return 'svg';
  if (!isDocumentName(row.path)) return null;
  if (textFileYieldsToPageSibling(row.path, options.pageExists)) return 'page_collision';
  if (row.size > DOCUMENT_OPEN_BYTE_LIMIT) return 'over_edit_limit';
  if (row.assetClass !== TEXT_ASSET_CLASS && row.assetClass !== SKILL_FILE_ASSET_EXT)
    return 'not_utf8';
  return options.failedConversionAssetIds?.().has(row.id) === true
    ? 'conversion_failed'
    : 'retained_as_asset';
}

function linkFields(
  links: ReadonlyMap<string, DownloadLink | null> | undefined,
  id: string,
): Pick<AssetItem, 'link' | 'expiresAt'> {
  if (links === undefined) return {};
  const link = links.get(id) ?? null;
  return { link: link?.link ?? null, expiresAt: link?.expiresAt ?? null };
}

export async function fileItemsOf(
  options: FileItemOptions,
  rows: readonly StoredFileRow[],
  includeDownloadLink: boolean,
): Promise<FileEntry[]> {
  const documents = await documentItemsOf(
    options,
    rows.flatMap((row) =>
      row.kind === 'document'
        ? [
            {
              id: row.id as DocId,
              docName: row.docName,
              path: row.path,
              executable: row.executable,
              createdAt: row.createdAt,
            },
          ]
        : [],
    ),
  );
  const complete = rows.flatMap((row) =>
    row.kind === 'asset' && row.state === 'complete' ? [row.id] : [],
  );
  const links = !includeDownloadLink
    ? undefined
    : complete.length === 0 || options.downloadLinks === undefined
      ? new Map<string, DownloadLink | null>()
      : await options.downloadLinks(complete);
  let nextDocument = 0;
  const itemOf = (row: StoredFileRow): FileEntry => {
    const times = {
      createdAt: epochMillisToIso(row.createdAt),
      updatedAt: epochMillisToIso(row.updatedAt),
    };
    switch (row.kind) {
      case 'document': {
        const item = documents[nextDocument];
        nextDocument += 1;
        if (item === undefined) throw new Error(`No document item was built for ${row.path}`);
        return item;
      }
      case 'folder':
        return {
          kind: 'folder',
          id: row.id,
          path: row.path,
          ...times,
          hasChildren: row.hasChildren,
        } satisfies WithoutBrain<FolderItem>;
      case 'symlink':
        return {
          kind: 'symlink',
          id: row.id,
          path: row.path,
          ...times,
          linkTarget: row.linkTarget,
          resolved: referenceOf(row.resolved),
        } satisfies WithoutBrain<SymlinkItem>;
      case 'asset':
        return row.state === 'complete'
          ? ({
              kind: 'asset',
              id: row.id,
              path: row.path,
              ...times,
              size: row.size,
              contentType: row.contentType,
              assetClass: row.assetClass,
              mediaKind: storedAssetMediaKind({ assetClass: row.assetClass, name: row.path }),
              sha256: row.sha256,
              etag: row.etag,
              executable: row.executable,
              status: 'complete',
              assetReason: assetReasonOf(row, options),
              ...linkFields(links, row.id),
            } satisfies WithoutBrain<AssetItem>)
          : ({
              kind: 'asset',
              id: row.id,
              path: row.path,
              ...times,
              size: row.size,
              contentType: null,
              assetClass: row.assetClass,
              mediaKind: storedAssetMediaKind({ assetClass: row.assetClass, name: row.path }),
              sha256: null,
              etag: null,
              executable: false,
              status: publishedUploadState(row.state),
              assetReason: null,
              ...linkFields(links, row.id),
            } satisfies WithoutBrain<AssetItem>);
    }
  };
  return rows.map(itemOf);
}

async function withDownloadLinks(
  options: FileItemOptions,
  entries: readonly FileEntry[],
): Promise<FileEntry[]> {
  const complete = entries.flatMap((entry) =>
    entry.kind === 'asset' && entry.status === 'complete' ? [entry.id] : [],
  );
  const links =
    complete.length === 0 || options.downloadLinks === undefined
      ? new Map<string, DownloadLink | null>()
      : await options.downloadLinks(complete);
  return entries.map((entry) =>
    entry.kind === 'asset' ? { ...entry, ...linkFields(links, entry.id) } : entry,
  );
}

interface OrderKey {
  readonly folder: boolean;
  readonly primary: number | string | undefined;
  readonly natural: Uint8Array;
  readonly unicode: Uint8Array;
  readonly upperRank: number;
  readonly lowerRank: number;
  readonly path: Uint8Array;
  readonly id: string;
}

const UTF8 = new TextEncoder();

function leafOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function orderKeyOf(
  entry: { readonly kind: FileKind; readonly id: string; readonly path: string },
  sortBy: FileSortField,
  primary: { readonly updatedAt: number; readonly size: number | undefined },
): OrderKey {
  const name = leafOf(entry.path);
  const ranks = namespaceCaseRanks(name);
  return {
    folder: entry.kind === 'folder',
    primary:
      sortBy === 'extension'
        ? namespaceSortExtension(name).toLowerCase()
        : sortBy === 'updatedAt'
          ? primary.updatedAt
          : sortBy === 'size'
            ? primary.size
            : undefined,
    natural: namespaceNaturalKey(name),
    unicode: namespaceUnicodeKey(name),
    upperRank: ranks.upperRank,
    lowerRank: ranks.lowerRank,
    path: UTF8.encode(entry.path),
    id: entry.id,
  };
}

function compareScalars(left: number | string, right: number | string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareNames(left: OrderKey, right: OrderKey, nameOrder: FileNameOrder): number {
  if (nameOrder === 'unicode') return compareNamespaceBytes(left.unicode, right.unicode);
  const rank =
    nameOrder === 'upper'
      ? left.upperRank - right.upperRank
      : nameOrder === 'lower'
        ? left.lowerRank - right.lowerRank
        : 0;
  return (
    Math.sign(rank) ||
    compareNamespaceBytes(left.natural, right.natural) ||
    compareNamespaceBytes(left.unicode, right.unicode)
  );
}

function groupRank(key: OrderKey, group: FileGroup): number {
  if (group === 'none') return 0;
  return key.folder === (group === 'folders') ? 0 : 1;
}

export function compareFileOrder(
  left: OrderKey,
  right: OrderKey,
  order: Pick<FileListingQuery, 'group' | 'sortOrder' | 'nameOrder' | 'sortBy'>,
): number {
  const grouped = groupRank(left, order.group) - groupRank(right, order.group);
  if (grouped !== 0) return grouped;
  if (order.sortBy === 'size') {
    const unsized = Number(left.primary === undefined) - Number(right.primary === undefined);
    if (unsized !== 0) return unsized;
  }
  const direction = order.sortOrder === 'desc' ? -1 : 1;
  const primary =
    left.primary === undefined || right.primary === undefined
      ? 0
      : compareScalars(left.primary, right.primary);
  return (
    direction *
    (primary ||
      compareNames(left, right, order.nameOrder) ||
      compareNamespaceBytes(left.path, right.path) ||
      compareScalars(left.id, right.id))
  );
}

function sizeOf(entry: FileEntry): number | undefined {
  return entry.kind === 'document' || entry.kind === 'asset' ? entry.size : undefined;
}

function sortedEntries(entries: readonly FileEntry[], query: FileListingQuery): FileEntry[] {
  const keyed = entries.map((entry) => ({
    entry,
    key: orderKeyOf(entry, query.sortBy, {
      updatedAt: Date.parse(entry.updatedAt),
      size: sizeOf(entry),
    }),
  }));
  keyed.sort((left, right) => compareFileOrder(left.key, right.key, query));
  return keyed.map(({ entry }) => entry);
}

function sortedRows(rows: readonly StoredFileRow[], query: FileListingQuery): StoredFileRow[] {
  const keyed = rows.map((row) => ({
    row,
    key: orderKeyOf(row, query.sortBy, { updatedAt: row.updatedAt, size: undefined }),
  }));
  keyed.sort((left, right) => compareFileOrder(left.key, right.key, query));
  return keyed.map(({ row }) => row);
}

function kindFilter(query: FileListingQuery): (entry: { readonly kind: FileKind }) => boolean {
  const kinds = query.kinds === undefined ? undefined : new Set(query.kinds);
  return (entry) => kinds === undefined || kinds.has(entry.kind);
}

function listingRows(
  rows: readonly StoredFileRow[],
  query: FileListingQuery,
  revision: ListingRevision | undefined,
): StoredFileRow[] {
  const include = kindFilter(query);
  const selected: StoredFileRow[] = [];
  for (const row of rows) {
    if (!include(row)) continue;
    if (revision !== undefined && row.kind === 'asset' && row.state === 'uploading') {
      const updatedAt = revision.uploadTimes.get(row.id);
      if (updatedAt === undefined) revision.uploadTimes.set(row.id, row.updatedAt);
      else if (updatedAt !== row.updatedAt) {
        selected.push({ ...row, updatedAt });
        continue;
      }
    }
    selected.push(row);
  }
  return selected;
}

function queryKeyOf(query: FileListingQuery): string {
  return JSON.stringify([
    query.kinds === undefined ? null : [...new Set(query.kinds)].sort(),
    query.folder,
    query.recursive,
    query.sortBy,
    query.sortOrder,
    query.group,
    query.nameOrder,
    query.includeDownloadLink,
  ]);
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('base64url').slice(0, 32);
}

type CursorMode = 'brain' | 'folder' | 'snapshot';

interface ListingCursor {
  readonly query: string;
  readonly mode: CursorMode;
  readonly validator: string;
  readonly offset: number;
}

function encodeCursor(cursor: ListingCursor): string {
  return `f1.${Buffer.from(JSON.stringify([cursor.query, cursor.mode, cursor.validator, cursor.offset])).toString('base64url')}`;
}

function decodeCursor(raw: string): ListingCursor {
  if (!raw.startsWith('f1.')) throw new InvalidListingCursorError();
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(raw.slice(3), 'base64url').toString('utf8'));
  } catch {
    throw new InvalidListingCursorError();
  }
  if (
    !Array.isArray(value) ||
    value.length !== 4 ||
    typeof value[0] !== 'string' ||
    (value[1] !== 'brain' && value[1] !== 'folder' && value[1] !== 'snapshot') ||
    typeof value[2] !== 'string' ||
    !Number.isSafeInteger(value[3]) ||
    value[3] < 1
  )
    throw new InvalidListingCursorError();
  return { query: value[0], mode: value[1], validator: value[2], offset: value[3] };
}

function matchesNoneOf(ifNoneMatch: string, etag: string): boolean {
  const listed = ifNoneMatch.split(',').map((value) => value.trim().replace(/^W\//, ''));
  return !listed.some((value) => value === '*' || value === etag);
}

interface BuiltListing {
  readonly entries: readonly FileEntry[];
  readonly folderRevision: number;
}

const MEMOIZED_LISTINGS = 8;
const SNAPSHOTS = 8;
const SNAPSHOT_TTL_MS = 60_000;

export interface FileListing {
  list(query: FileListingQuery): Promise<FileListingAnswer>;
}

export function createFileListing(options: FileListingOptions): FileListing {
  const memo = new Map<string, Promise<BuiltListing>>();
  const snapshots = new Map<
    string,
    { readonly query: string; readonly listing: BuiltListing; expiresAt: number }
  >();

  const readAll = async (
    query: FileListingQuery,
    view?: ListingRevision,
  ): Promise<BuiltListing> => {
    const listed = await options.namespace.listFiles({
      folder: query.folder,
      recursive: query.recursive,
    });
    const entries = await fileItemsOf(options, listingRows(listed.rows, query, view), false);
    return { entries: sortedEntries(entries, query), folderRevision: listed.folderRevision };
  };

  const memoized = (
    key: string,
    query: FileListingQuery,
    view: ListingRevision,
  ): Promise<BuiltListing> => {
    const held = memo.get(key);
    if (held !== undefined) return held;
    const built = readAll(query, view);
    memo.set(key, built);
    built.catch(() => {
      if (memo.get(key) === built) memo.delete(key);
    });
    for (const oldest of memo.keys()) {
      if (memo.size <= MEMOIZED_LISTINGS) break;
      memo.delete(oldest);
    }
    return built;
  };

  const page = async (
    query: FileListingQuery,
    entries: readonly FileEntry[],
    offset: number,
    next: (end: number) => string,
    folderRevision: number,
    totalCount: number,
  ): Promise<FilePage> => {
    const listed = entries.slice(offset, offset + query.limit);
    const end = offset + listed.length;
    const items = query.includeDownloadLink ? await withDownloadLinks(options, listed) : listed;
    return {
      items,
      nextCursor: end < totalCount ? next(end) : null,
      ...(query.includeTotalCount ? { totalCount } : {}),
      folderRevision: query.recursive ? null : String(folderRevision),
    };
  };

  return {
    async list(query) {
      const queryKey = queryKeyOf(query);
      const queryDigest = digest(queryKey);
      const view = options.revision?.();
      const etag =
        view === undefined || query.includeDownloadLink
          ? undefined
          : `"${digest(`${view.value}|${queryKey}|${query.includeTotalCount}`)}"`;
      const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
      if (cursor !== undefined && cursor.query !== queryDigest) throw new CursorMismatchError();
      if (
        cursor === undefined &&
        etag !== undefined &&
        query.ifNoneMatch !== undefined &&
        !matchesNoneOf(query.ifNoneMatch, etag)
      )
        return { kind: 'unchanged', etag };
      const offset = cursor?.offset ?? 0;
      const wholeListing =
        query.recursive || query.sortBy === 'size' || query.sortBy === 'updatedAt';

      if (wholeListing && view !== undefined) {
        const revision = view.value;
        if (cursor !== undefined && (cursor.mode !== 'brain' || cursor.validator !== revision))
          throw new ListingChangedError();
        for (const key of memo.keys()) if (!key.startsWith(`${revision}|`)) memo.delete(key);
        const built = await memoized(`${revision}|${queryKey}`, query, view);
        return {
          kind: 'page',
          etag,
          page: await page(
            query,
            built.entries,
            offset,
            (end) =>
              encodeCursor({ query: queryDigest, mode: 'brain', validator: revision, offset: end }),
            built.folderRevision,
            built.entries.length,
          ),
        };
      }

      if (wholeListing) {
        const now = performance.now();
        for (const [token, held] of snapshots) if (held.expiresAt <= now) snapshots.delete(token);
        let token: string;
        let built: BuiltListing;
        if (cursor !== undefined) {
          const held = cursor.mode === 'snapshot' ? snapshots.get(cursor.validator) : undefined;
          if (held === undefined || held.query !== queryDigest) throw new ListingChangedError();
          token = cursor.validator;
          built = held.listing;
          held.expiresAt = now + SNAPSHOT_TTL_MS;
        } else {
          token = randomUUID();
          built = await readAll(query);
        }
        const answered = await page(
          query,
          built.entries,
          offset,
          (end) =>
            encodeCursor({ query: queryDigest, mode: 'snapshot', validator: token, offset: end }),
          built.folderRevision,
          built.entries.length,
        );
        snapshots.delete(token);
        if (answered.nextCursor !== null) {
          snapshots.set(token, {
            query: queryDigest,
            listing: built,
            expiresAt: performance.now() + SNAPSHOT_TTL_MS,
          });
          for (const oldest of snapshots.keys()) {
            if (snapshots.size <= SNAPSHOTS) break;
            snapshots.delete(oldest);
          }
        }
        return { kind: 'page', etag, page: answered };
      }

      const listed: StoredFileListing = await options.namespace.listFiles({
        folder: query.folder,
        recursive: false,
      });
      const validator = JSON.stringify([listed.folderId, listed.folderRevision]);
      if (cursor !== undefined && (cursor.mode !== 'folder' || cursor.validator !== validator))
        throw new ListingChangedError();
      const rows = sortedRows(listingRows(listed.rows, query, view), query);
      const pageRows = rows.slice(offset, offset + query.limit);
      const items = await fileItemsOf(options, pageRows, query.includeDownloadLink);
      const end = offset + items.length;
      return {
        kind: 'page',
        etag,
        page: {
          items,
          nextCursor:
            end < rows.length
              ? encodeCursor({ query: queryDigest, mode: 'folder', validator, offset: end })
              : null,
          ...(query.includeTotalCount ? { totalCount: rows.length } : {}),
          folderRevision: String(listed.folderRevision),
        },
      };
    },
  };
}

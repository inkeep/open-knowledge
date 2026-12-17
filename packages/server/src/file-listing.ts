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
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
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
  KnownFileListEntry,
  KnownFilePage,
  KnownFileReference,
  StoredFileReason,
  SymlinkItem,
} from '@inkeep/openknowledge-core/schemas/api';
import { publishedUploadState } from '@inkeep/openknowledge-core/uploads';
import { type DocumentItemReaderOptions, documentItemsOf } from './document-listing.ts';
import { parseDocId } from './storage/doc-id.ts';
import {
  DirectoryNotFoundError,
  type FileListingScope,
  type NamespaceRepository,
  type StoredFileReference,
  type StoredFileRow,
  type StoredFileTree,
  type StoredListedFileLeaf,
} from './storage/providers.ts';

export interface DownloadLink {
  readonly link: string;
  readonly expiresAt: string;
}

type WithoutBrain<T> = T extends unknown ? Omit<T, 'brainId'> : never;

export type ListedFileEntry = WithoutBrain<KnownFileEntry>;

export type FileListItem = WithoutBrain<KnownFileListEntry>;

type ListedFilePage = Omit<KnownFilePage, 'items'> & {
  readonly items: FileListItem[];
};

type FileEntry = ListedFileEntry;
type WithoutPath<T> = T extends unknown ? Omit<T, 'path'> : never;
type HeldEntry = WithoutPath<FileEntry>;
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
  readonly namespace: Pick<NamespaceRepository, 'listFileTree' | 'resolveDirectory'>;
  readonly memoBytes?: number;
  readonly revision?: ReadListingRevision;
}

export type FileListingFolder = FileListingScope['folder'];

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

function documentFacts(rows: readonly StoredFileRow[]) {
  return rows.flatMap((row) =>
    row.kind === 'document'
      ? [
          {
            id: parseDocId(row.id),
            path: row.path,
            executable: row.executable,
            createdAt: row.createdAt,
          },
        ]
      : [],
  );
}

export async function fileItemsOf(
  options: FileItemOptions,
  rows: readonly StoredFileRow[],
  includeDownloadLink: boolean,
): Promise<FileEntry[]> {
  const documents = await documentItemsOf(options, documentFacts(rows));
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

const ESTIMATED_NAME_OVERHEAD = 384;
const ESTIMATED_ROW_OVERHEAD = 256;
const DOCUMENT_BATCH_SIZE = 256;

interface NameKey {
  readonly name: string;
  readonly natural: Uint8Array;
  readonly unicode: Uint8Array;
  readonly upperRank: number;
  readonly lowerRank: number;
  readonly extension: string;
}

interface IndexedFile {
  readonly row: StoredListedFileLeaf;
  readonly parent: IndexedFile | null;
  readonly key: NameKey;
  pathRank: number;
}

interface FileIndex {
  readonly files: readonly IndexedFile[];
  readonly materialize: StoredFileTree['materialize'];
  readonly folderPath: string;
  readonly folderId: string | null;
  readonly folderRevision: number;
  readonly bytes: number;
}

interface Edge {
  readonly file: IndexedFile;
  readonly bytes: Uint8Array;
  readonly subtree: boolean;
}

function indexOf(listed: StoredFileTree): FileIndex {
  const files: IndexedFile[] = [];
  const names = new Map<string, NameKey>();
  let bytes = 2 * (listed.folderPath.length + (listed.folderId?.length ?? 0));
  function edgesOf(parent: IndexedFile | null) {
    const edges: Edge[] = [];
    function add(row: StoredListedFileLeaf) {
      const { name } = row;
      let key = names.get(name);
      if (key === undefined) {
        key = {
          name,
          ...namespaceCaseRanks(name),
          natural: namespaceNaturalKey(name),
          unicode: namespaceUnicodeKey(name),
          extension: namespaceSortExtension(name).toLowerCase(),
        };
        names.set(name, key);
        bytes +=
          ESTIMATED_NAME_OVERHEAD +
          key.natural.byteLength +
          key.unicode.byteLength +
          2 * key.extension.length;
      }
      const file: IndexedFile = { row, parent, key, pathRank: 0 };
      edges.push({ file, bytes: key.unicode, subtree: false });
      if (row.kind === 'folder' && listed.children.has(row.id)) {
        const subtree = new Uint8Array(key.unicode.length + 1);
        subtree.set(key.unicode);
        subtree[key.unicode.length] = 0x2f;
        edges.push({ file, bytes: subtree, subtree: true });
      }
      bytes += ESTIMATED_ROW_OVERHEAD;
      for (const value of Object.values(row))
        if (typeof value === 'string') bytes += value.length * 2;
    }
    for (const row of listed.children.get(parent === null ? listed.folderId : parent.row.id) ?? [])
      add(row);
    edges.sort((a, b) => compareNamespaceBytes(a.bytes, b.bytes));
    return { edges, next: 0 };
  }
  const stack = [edgesOf(null)];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame.next === frame.edges.length) {
      stack.pop();
      continue;
    }
    const previous = frame.edges[frame.next - 1];
    const edge = frame.edges[frame.next++];
    if (edge.subtree) {
      stack.push(edgesOf(edge.file));
      continue;
    }
    edge.file.pathRank =
      previous !== undefined && compareNamespaceBytes(previous.bytes, edge.bytes) === 0
        ? previous.file.pathRank
        : files.length;
    files.push(edge.file);
  }
  return {
    files,
    bytes,
    materialize: listed.materialize,
    folderId: listed.folderId,
    folderPath: listed.folderPath,
    folderRevision: listed.folderRevision,
  };
}

async function readIndex(
  namespace: FileListingOptions['namespace'],
  scope: FileListingScope,
): Promise<FileIndex> {
  const input = { folder: scope.folder, recursive: scope.recursive };
  return indexOf(await namespace.listFileTree(input));
}

function pathAt(index: FileIndex, ordinal: number): string {
  const file = index.files[ordinal];
  const parts = [file.row.name];
  for (let parent = file.parent; parent !== null; parent = parent.parent) {
    parts.push(parent.key.name);
  }
  if (index.folderPath !== '') parts.push(index.folderPath);
  return parts.reverse().join('/');
}

function rowAt(index: FileIndex, ordinal: number): StoredFileRow {
  return index.materialize(index.files[ordinal].row, pathAt(index, ordinal));
}

function heldAt(index: FileIndex, ordinal: number, entry: HeldEntry): FileEntry {
  const path = pathAt(index, ordinal);
  return entry.kind === 'document'
    ? { ...entry, path: storedDocumentPath(path) }
    : { ...entry, path };
}

function compareScalars(left: number | string, right: number | string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareNames(left: NameKey, right: NameKey, nameOrder: FileNameOrder): number {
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

function groupRank(key: IndexedFile, group: FileGroup): number {
  if (group === 'none') return 0;
  return (key.row.kind === 'folder') === (group === 'folders') ? 0 : 1;
}

function sortsBySize(query: FileListingQuery): boolean {
  return query.sortBy === 'size' || query.sortBy === 'sizeWithHistory';
}

function primaryOf(file: IndexedFile, query: FileListingQuery, value: number | undefined) {
  if (query.sortBy === 'extension') return file.key.extension;
  if (sortsBySize(query) && file.row.kind !== 'document' && file.row.kind !== 'asset')
    return undefined;
  return value;
}

function historyBytesOf(leaf: StoredListedFileLeaf): number {
  if (leaf.kind === 'folder' || leaf.kind === 'symlink')
    throw new Error(`No history was read for ${leaf.name}`);
  return leaf.historyBytes;
}

function sortedSizeOf(leaf: StoredListedFileLeaf, size: number, query: FileListingQuery): number {
  return query.sortBy === 'sizeWithHistory' ? size + historyBytesOf(leaf) : size;
}

function listedItemOf(leaf: StoredListedFileLeaf, item: FileEntry): FileListItem {
  if (item.kind === 'folder' || item.kind === 'symlink') return item;
  return { ...item, historyBytes: historyBytesOf(leaf) };
}

function compareFileOrder(
  left: IndexedFile,
  right: IndexedFile,
  order: FileListingQuery,
  a: number | undefined,
  b: number | undefined,
): number {
  const grouped = groupRank(left, order.group) - groupRank(right, order.group);
  if (grouped !== 0) return grouped;
  const x = primaryOf(left, order, a);
  const y = primaryOf(right, order, b);
  if (sortsBySize(order)) {
    const unsized = Number(x === undefined) - Number(y === undefined);
    if (unsized !== 0) return unsized;
  }
  const direction = order.sortOrder === 'desc' ? -1 : 1;
  const primary = x === undefined || y === undefined ? 0 : compareScalars(x, y);
  return (
    direction *
    (primary ||
      compareNames(left.key, right.key, order.nameOrder) ||
      left.pathRank - right.pathRank ||
      compareScalars(left.row.id, right.row.id))
  );
}

interface BuiltListing {
  readonly index: FileIndex;
  readonly order: Uint32Array;
  readonly values?: Float64Array;
  readonly held?: ReadonlyMap<number, HeldEntry>;
  readonly reasons?: ReadonlyMap<number, StoredFileReason | null>;
}

async function buildListing(
  options: FileListingOptions,
  index: FileIndex,
  query: FileListingQuery,
  { view, hold = false }: { readonly view?: ListingRevision; readonly hold?: boolean } = {},
): Promise<BuiltListing> {
  const kinds = query.kinds === undefined ? undefined : new Set(query.kinds);
  const selected: number[] = [];
  const values =
    sortsBySize(query) || query.sortBy === 'updatedAt'
      ? new Float64Array(index.files.length)
      : undefined;
  const held = hold ? new Map<number, HeldEntry>() : undefined;
  const reasons = hold ? new Map<number, StoredFileReason | null>() : undefined;
  const documents: number[] = [];
  const symlinks =
    held === undefined || (kinds !== undefined && !kinds.has('symlink'))
      ? []
      : index.files.flatMap(({ row }, ordinal) => (row.kind === 'symlink' ? [ordinal] : []));
  const symlinkRows = symlinks.map((ordinal) => rowAt(index, ordinal));
  const readStats = async () => {
    const rows = documents.map((ordinal) => rowAt(index, ordinal));
    const items = await documentItemsOf(options, documentFacts(rows));
    for (const [i, { path: _path, ...item }] of items.entries()) {
      const ordinal = documents[i];
      if (values !== undefined)
        values[ordinal] =
          query.sortBy === 'updatedAt'
            ? Date.parse(item.updatedAt)
            : sortedSizeOf(index.files[ordinal].row, item.size, query);
      held?.set(ordinal, item);
    }
    documents.length = 0;
  };
  for (const [ordinal, { row }] of index.files.entries()) {
    if (kinds !== undefined && !kinds.has(row.kind)) continue;
    selected.push(ordinal);
    if (
      view !== undefined &&
      row.kind === 'asset' &&
      row.state === 'uploading' &&
      !view.uploadTimes.has(row.id)
    )
      view.uploadTimes.set(row.id, row.updatedAt);
    if (row.kind === 'document') {
      if (values === undefined && held === undefined) continue;
      documents.push(ordinal);
      if (documents.length === DOCUMENT_BATCH_SIZE) await readStats();
      continue;
    }
    if (reasons !== undefined && row.kind === 'asset' && row.state === 'complete') {
      const stored = rowAt(index, ordinal);
      if (stored.kind === 'asset' && stored.state === 'complete' && isDocumentName(stored.path))
        reasons.set(ordinal, assetReasonOf(stored, options));
    }
    if (values === undefined) continue;
    if (query.sortBy === 'updatedAt') {
      values[ordinal] =
        row.kind === 'asset' && row.state === 'uploading'
          ? (view?.uploadTimes.get(row.id) ?? row.updatedAt)
          : row.updatedAt;
    } else if (row.kind === 'asset') values[ordinal] = sortedSizeOf(row, row.size, query);
  }
  if (documents.length > 0) await readStats();
  if (held !== undefined && symlinks.length > 0) {
    const items = await fileItemsOf(options, symlinkRows, false);
    for (const [i, { path: _path, ...item }] of items.entries()) held.set(symlinks[i], item);
  }
  const order = Uint32Array.from(selected);
  order.sort((a, b) =>
    compareFileOrder(index.files[a], index.files[b], query, values?.[a], values?.[b]),
  );
  return { index, order, values, held, reasons };
}

async function pageOf(
  options: FileListingOptions,
  built: BuiltListing,
  query: FileListingQuery,
  offset: number,
  next: (end: number) => string,
  view?: ListingRevision,
): Promise<FilePage> {
  const { index, order, values, held, reasons } = built;
  const ordinals = order.subarray(offset, offset + query.limit);
  const rows: StoredFileRow[] = [];
  for (const ordinal of ordinals) {
    if (held?.has(ordinal)) continue;
    const row = rowAt(index, ordinal);
    rows.push(
      view !== undefined && row.kind === 'asset' && row.state === 'uploading'
        ? { ...row, updatedAt: view.uploadTimes.get(row.id) ?? row.updatedAt }
        : row,
    );
  }
  const fresh = await fileItemsOf(options, rows, query.includeDownloadLink);
  let unheld = 0;
  const items = Array.from(ordinals, (ordinal) => {
    const entry = held?.get(ordinal);
    if (entry !== undefined) return heldAt(index, ordinal, entry);
    const item = fresh[unheld++];
    const reason = reasons?.get(ordinal);
    return reason === undefined || item.kind !== 'asset' ? item : { ...item, assetReason: reason };
  });
  if (values !== undefined) {
    for (const [i, item] of items.entries()) {
      const value = values[ordinals[i]];
      if (query.sortBy === 'updatedAt') items[i] = { ...item, updatedAt: epochMillisToIso(value) };
      else if (item.kind === 'document' || item.kind === 'asset')
        items[i] = {
          ...item,
          size:
            query.sortBy === 'sizeWithHistory'
              ? value - historyBytesOf(index.files[ordinals[i]].row)
              : value,
        };
    }
  }
  const end = offset + items.length;
  return {
    items: items.map((item, i) => listedItemOf(index.files[ordinals[i]].row, item)),
    nextCursor: end < order.length ? next(end) : null,
    ...(query.includeTotalCount ? { totalCount: order.length } : {}),
    folderRevision: query.recursive ? null : String(index.folderRevision),
  };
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

const MEMOIZED_LISTINGS = 8;
const MEMO_BYTES = 8 * 1024 * 1024;

function revisionMemo(options: FileListingOptions, view: ListingRevision) {
  const indexes = new Map<string, Promise<FileIndex>>();
  const pending = new Map<string, { scope: string; build: Promise<BuiltListing> }>();
  const completed = new Map<string, { scope: string; listing: BuiltListing }>();

  function trim() {
    const used = new Set<string>();
    let bytes = 0;
    let count = 0;
    for (const [key, { scope, listing }] of Array.from(completed).reverse()) {
      bytes +=
        2 * (key.length + scope.length) +
        listing.order.byteLength +
        (listing.values?.byteLength ?? 0);
      if (!used.has(scope)) bytes += listing.index.bytes;
      if (count > 0 && (count >= MEMOIZED_LISTINGS || bytes > (options.memoBytes ?? MEMO_BYTES))) {
        completed.delete(key);
      } else {
        used.add(scope);
        count++;
      }
    }
    for (const { scope } of pending.values()) used.add(scope);
    for (const scope of indexes.keys()) if (!used.has(scope)) indexes.delete(scope);
  }

  async function get(key: string, query: FileListingQuery) {
    const hit = completed.get(key);
    if (hit !== undefined) {
      completed.delete(key);
      completed.set(key, hit);
      return hit.listing;
    }
    const active = pending.get(key);
    if (active !== undefined) return active.build;
    let folder = query.folder;
    if (folder !== null && 'path' in folder) {
      const resolved = await options.namespace.resolveDirectory(folder.path);
      if (!resolved) throw new DirectoryNotFoundError();
      folder = resolved.folderId === null ? null : { id: resolved.folderId };
      const shared = completed.get(key)?.listing ?? pending.get(key)?.build;
      if (shared !== undefined) return shared;
    }
    const scope = JSON.stringify([folder, query.recursive]);
    const index =
      indexes.get(scope) ?? readIndex(options.namespace, { folder, recursive: query.recursive });
    indexes.set(scope, index);
    const build = index.then((tree) => buildListing(options, tree, query, { view }));
    pending.set(key, { scope, build });
    try {
      const listing = await build;
      completed.set(key, { scope, listing });
      return listing;
    } finally {
      if (pending.get(key)?.build === build) pending.delete(key);
      trim();
    }
  }
  return { revision: view.value, get };
}

const SNAPSHOTS = 8;
const SNAPSHOT_TTL_MS = 60_000;

export interface FileListing {
  list(query: FileListingQuery): Promise<FileListingAnswer>;
}

export function createFileListing(options: FileListingOptions): FileListing {
  let memo: ReturnType<typeof revisionMemo> | undefined;
  const snapshots = new Map<
    string,
    { readonly query: string; readonly listing: BuiltListing; expiresAt: number }
  >();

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
      const wholeListing = query.recursive || sortsBySize(query) || query.sortBy === 'updatedAt';

      if (wholeListing && view !== undefined) {
        const revision = view.value;
        if (cursor !== undefined && (cursor.mode !== 'brain' || cursor.validator !== revision))
          throw new ListingChangedError();
        if (memo?.revision !== revision) memo = revisionMemo(options, view);
        const built = await memo.get(queryKeyOf({ ...query, includeDownloadLink: false }), query);
        return {
          kind: 'page',
          etag,
          page: await pageOf(
            options,
            built,
            query,
            offset,
            (end) =>
              encodeCursor({ query: queryDigest, mode: 'brain', validator: revision, offset: end }),
            view,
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
          built = await buildListing(options, await readIndex(options.namespace, query), query, {
            hold: true,
          });
        }
        const answered = await pageOf(options, built, query, offset, (end) =>
          encodeCursor({ query: queryDigest, mode: 'snapshot', validator: token, offset: end }),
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

      const index = await readIndex(options.namespace, query);
      const validator = JSON.stringify([index.folderId, index.folderRevision]);
      if (cursor !== undefined && (cursor.mode !== 'folder' || cursor.validator !== validator))
        throw new ListingChangedError();
      const built = await buildListing(options, index, query, { view });
      return {
        kind: 'page',
        etag,
        page: await pageOf(
          options,
          built,
          query,
          offset,
          (end) => encodeCursor({ query: queryDigest, mode: 'folder', validator, offset: end }),
          view,
        ),
      };
    },
  };
}

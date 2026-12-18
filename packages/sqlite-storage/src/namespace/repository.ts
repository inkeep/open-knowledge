import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { resolveLinkPath } from '@inkeep/openknowledge-core/link-resolution';
import {
  DirectoryNotFoundError,
  type FileListingScope,
  foldAssetName,
  type StoredFileKind,
  type StoredFileLeaf,
  type StoredFileListing,
  type StoredFileReference,
  type StoredFileRow,
  type StoredFileTree,
  type StoredListedFileLeaf,
  type StoredListedFileRow,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainDb, BrainTransaction } from '../db/contract.ts';
import type { AssetDigestKind } from '../db/schema.ts';
import { ROOT_PARENT_SENTINEL } from '../db/schema.ts';
import { EFFECTIVE_KEY } from '../doclog/erase-assets.ts';
import { assetEtagOf } from '../registry/asset-records.ts';

export interface NamespaceSymlinkResolver {
  symlinkResolution(path: string): StoredFileReference | null | undefined;
}

export { DirectoryNotFoundError };

interface FolderSqlRow {
  readonly folder_id: string;
  readonly parent_folder_id: string | null;
  readonly name: string;
  readonly created_at: number;
  readonly content_modified_at: number;
  readonly child_count: number | null;
}

interface DocSqlRow {
  readonly doc_id: string;
  readonly parent_folder_id: string | null;
  readonly name: string;
  readonly executable: number | boolean;
  readonly created_at: number;
  readonly content_modified_at: number;
  readonly history_bytes: number;
}

interface AssetSqlRow {
  readonly asset_id: string;
  readonly parent_folder_id: string | null;
  readonly name: string;
  readonly ext: string;
  readonly sha256: string;
  readonly digest_kind: AssetDigestKind;
  readonly part_size: number | null;
  readonly byte_length: number;
  readonly content_type: string;
  readonly executable: number | boolean;
  readonly created_at: number;
  readonly content_modified_at: number;
}

interface ListedAssetSqlRow extends AssetSqlRow {
  readonly history_bytes: number;
}

interface UploadSqlRow {
  readonly asset_id: string;
  readonly parent_folder_id: string | null;
  readonly name: string;
  readonly ext: string;
  readonly state: 'uploading' | 'unfinished';
  readonly declared_size: number;
  readonly created_at: number;
  readonly last_progress_at: number;
}

interface SymlinkSqlRow {
  readonly symlink_id: string;
  readonly parent_folder_id: string | null;
  readonly name: string;
  readonly target: string;
  readonly created_at: number;
  readonly updated_at: number;
}

const FOLDER_COLUMNS = `n.folder_id, n.parent_folder_id, n.name, n.created_at, n.content_modified_at,
  r.child_count`;
const FOLDER_JOIN = 'LEFT JOIN directory_revisions r ON r.parent_folder_key = n.folder_id';
const FOLDER_FROM = `folders n ${FOLDER_JOIN}`;
const DOC_COLUMNS = `doc_id, parent_folder_id, name, executable, created_at,
  content_modified_at,
  COALESCE((SELECT s.live_bytes FROM doc_log_state s
    WHERE s.doc_id = docs.doc_id AND s.epoch = docs.current_epoch), 0)
  + COALESCE((SELECT SUM(k.total_bytes) FROM doc_keyframes k
    WHERE k.doc_id = docs.doc_id AND k.epoch = docs.current_epoch), 0) AS history_bytes`;
const ASSET_COLUMNS = `asset_id, parent_folder_id, name, ext, sha256, digest_kind, part_size,
  byte_length, content_type, executable, created_at, content_modified_at`;
const LISTED_ASSET_COLUMNS = `${ASSET_COLUMNS},
  COALESCE((SELECT SUM(o.byte_length) FROM stored_objects o
    WHERE o.brain_id = assets.brain_id AND o.stored_key IN (
      SELECT v.stored_key FROM asset_versions v
        WHERE v.asset_id = assets.asset_id AND v.stored_key <> ${EFFECTIVE_KEY('assets')})), 0)
    AS history_bytes`;
const UPLOAD_COLUMNS = `asset_id, parent_folder_id, name, declared_ext AS ext, state, declared_size,
  created_at, last_progress_at`;
const HELD_UPLOAD = `state IN ('uploading', 'unfinished') AND replace_expected_etag IS NULL
  AND sync_operation_id IS NULL`;
const SYMLINK_COLUMNS = 'symlink_id, parent_folder_id, name, target, created_at, updated_at';

function joinPath(folder: string, name: string): string {
  return folder === '' ? name : `${folder}/${name}`;
}

function splitLeaf(path: string): { readonly parent: string; readonly leaf: string } {
  const slash = path.lastIndexOf('/');
  return slash < 0
    ? { parent: '', leaf: path }
    : { parent: path.slice(0, slash), leaf: path.slice(slash + 1) };
}

type StoredBlobLeaf = Extract<StoredFileLeaf, { readonly kind: 'asset' }>;

type StoredListedBlobLeaf = Extract<StoredListedFileLeaf, { readonly kind: 'asset' }>;

type FolderPathOf = (folderId: string | null) => string | undefined;

function assetLeafOf(row: AssetSqlRow): StoredBlobLeaf {
  return {
    kind: 'asset',
    state: 'complete',
    id: row.asset_id,
    parentFolderId: row.parent_folder_id,
    name: row.name,
    size: Number(row.byte_length),
    assetClass: row.ext,
    contentType: row.content_type,
    sha256: row.digest_kind === 'sha256' ? row.sha256 : null,
    etag: assetEtagOf({
      sha256: row.sha256,
      digestKind: row.digest_kind,
      partSize: row.part_size === null ? null : Number(row.part_size),
    }),
    executable: Boolean(row.executable),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.content_modified_at),
  };
}

function selectRows<Row, Leaf extends StoredFileLeaf>(
  tx: BrainTransaction,
  sql: string,
  params: readonly unknown[],
  key: 'n.rowid' | 'rowid' | 'n.name' | 'name' | 'name_fold',
  leafOf: (row: Row) => Leaf,
): Leaf[] {
  const leaves: Leaf[] = [];
  const limit = 512;
  let after: number | string | undefined;
  for (;;) {
    const batch: (Row & { position: number | string })[] = tx.query<
      Row & { position: number | string }
    >(
      `SELECT ${key} AS position, ${sql}${after === undefined ? '' : ` AND ${key} > ?`} ORDER BY ${key} LIMIT ${limit}`,
      after === undefined ? params : [...params, after],
    ).rows;
    for (const row of batch) leaves.push(leafOf(row));
    if (batch.length < limit) return leaves;
    after = batch[batch.length - 1].position;
  }
}

export class SqliteNamespaceRepository {
  readonly #db: BrainDb;
  readonly #brainId: string;
  readonly #symlinks: NamespaceSymlinkResolver | undefined;

  constructor(db: BrainDb, brainId: string, symlinks?: NamespaceSymlinkResolver) {
    this.#db = db;
    this.#brainId = brainId;
    this.#symlinks = symlinks;
  }

  async resolveDirectory(path: string): Promise<{ readonly folderId: string | null } | undefined> {
    return this.#db.transaction((tx) => this.#resolveDirectoryPath(tx, path)?.directory);
  }

  async directoryPath(folderId: string | null): Promise<string | undefined> {
    return this.#db.transaction((tx) => this.#folderPathOf(tx)(folderId));
  }

  async readRevisions(folderIds: readonly string[]): Promise<{
    readonly revisions: readonly (number | null)[];
  }> {
    return this.#db.transaction((tx) => {
      const revisions = new Map<string, number>();
      const batchSize = this.#db.maxBoundParameters - 1;
      for (let start = 0; start < folderIds.length; start += batchSize) {
        const batch = folderIds.slice(start, start + batchSize);
        const { rows } = tx.query<{ folder_id: string; revision: number }>(
          `WITH requested(folder_id) AS (VALUES ${batch.map(() => '(?)').join(', ')})
           SELECT n.folder_id, coalesce(r.revision, 0) AS revision
           FROM requested CROSS JOIN ${FOLDER_FROM}
           WHERE n.folder_id = requested.folder_id AND n.brain_id = ? AND n.deleted_at IS NULL`,
          [...batch, this.#brainId],
        );
        for (const row of rows) revisions.set(row.folder_id, row.revision);
      }
      return { revisions: folderIds.map((id) => revisions.get(id) ?? null) };
    });
  }

  async listFiles(input: FileListingScope): Promise<StoredFileListing> {
    const { children, folderId, folderPath, folderRevision } = await this.listFileTree(input);
    const rows: StoredListedFileRow[] = [];
    const stack = [{ id: folderId, path: folderPath }];
    while (stack.length > 0) {
      const { id, path } = stack[stack.length - 1];
      stack.pop();
      for (const leaf of children.get(id) ?? []) {
        const fullPath = joinPath(path, leaf.name);
        rows.push(this.#materialize(leaf, fullPath));
        if (input.recursive && leaf.kind === 'folder') stack.push({ id: leaf.id, path: fullPath });
      }
    }
    return { rows, folderId, folderPath, folderRevision };
  }

  async listFileTree(input: FileListingScope): Promise<StoredFileTree> {
    return this.#db.transaction((tx) => {
      const pathOf = this.#folderPathOf(tx);
      let folderId: string | null = null;
      let folderPath = '';
      if (input.folder !== null && 'id' in input.folder) {
        const path = this.#liveFolder(tx, input.folder.id) ? pathOf(input.folder.id) : undefined;
        if (path === undefined) throw new DirectoryNotFoundError();
        folderId = input.folder.id;
        folderPath = path;
      } else if (input.folder !== null) {
        const resolved = this.#resolveDirectoryPath(tx, input.folder.path);
        if (resolved === undefined) throw new DirectoryNotFoundError();
        folderId = resolved.directory.folderId;
        folderPath = resolved.path;
      }
      const params = input.recursive
        ? [this.#brainId]
        : [this.#brainId, folderId ?? ROOT_PARENT_SENTINEL, folderId];
      const scope = (alias = '') =>
        input.recursive
          ? `${alias}brain_id = ?`
          : `${alias}brain_id = ? AND coalesce(${alias}parent_folder_id, '${ROOT_PARENT_SENTINEL}') = ?
         AND ${alias}parent_folder_id IS ?`;
      const live = `${scope()} AND deleted_at IS NULL`;
      const children = new Map<string | null, StoredListedFileLeaf[]>();
      const add = (leaves: StoredListedFileLeaf[]) => {
        for (const leaf of leaves) {
          const siblings = children.get(leaf.parentFolderId);
          if (siblings === undefined) children.set(leaf.parentFolderId, [leaf]);
          else siblings.push(leaf);
        }
      };
      add(this.#folderRows(tx, `${scope('n.')} AND n.deleted_at IS NULL`, params, input.recursive));
      add(this.#docRows(tx, live, params, input.recursive));
      add(this.#listedAssetRows(tx, live, params, input.recursive));
      add(this.#uploadRows(tx, `${scope()} AND ${HELD_UPLOAD}`, params, input.recursive));
      add(this.#symlinkRows(tx, live, params, input.recursive));
      return {
        children,
        folderId,
        folderPath,
        folderRevision: this.#folderRevision(tx, folderId),
        materialize: this.#materialize.bind(this),
      };
    });
  }

  async fileById(kind: StoredFileKind, id: string): Promise<StoredFileRow | undefined> {
    return this.#db.transaction((tx) => {
      const pathOf = this.#folderPathOf(tx);
      const where = (column: string) => `brain_id = ? AND ${column} = ?`;
      switch (kind) {
        case 'folder':
          return this.#folderRows(
            tx,
            `n.brain_id = ? AND n.folder_id = ? AND n.deleted_at IS NULL`,
            [this.#brainId, id],
          ).flatMap((folder) => this.#rowAt(pathOf, folder))[0];
        case 'symlink':
          return this.#symlinkRows(tx, `${where('symlink_id')} AND deleted_at IS NULL`, [
            this.#brainId,
            id,
          ]).flatMap((link) => this.#rowAt(pathOf, link))[0];
        case 'asset':
          return [
            ...this.#assetRows(tx, `${where('asset_id')} AND deleted_at IS NULL`, [
              this.#brainId,
              id,
            ]),
            ...this.#uploadRows(tx, `${where('asset_id')} AND ${HELD_UPLOAD}`, [this.#brainId, id]),
          ].flatMap((asset) => this.#rowAt(pathOf, asset))[0];
      }
    });
  }

  async fileAtPath(kind: 'folder' | 'asset', path: string): Promise<StoredFileRow | undefined> {
    if (path === '') return undefined;
    const found = await this.#db.transaction(
      (tx): StoredFileRow | { readonly link: string } | undefined => {
        if (kind === 'folder') {
          const resolved = this.#resolveDirectoryPath(tx, path);
          const id = resolved?.directory.folderId;
          if (id === undefined || id === null) return undefined;
          const folder = this.#folderRows(
            tx,
            'n.brain_id = ? AND n.folder_id = ? AND n.deleted_at IS NULL',
            [this.#brainId, id],
          )[0];
          return folder === undefined
            ? undefined
            : this.#materialize(folder, resolved?.path ?? path);
        }
        const { parent, leaf } = splitLeaf(path);
        const folder = this.#resolveDirectoryPath(tx, parent);
        if (folder === undefined) return undefined;
        const parentId = folder.directory.folderId;
        const fold = foldAssetName(leaf);
        const named = (extra: string) =>
          `brain_id = ? AND coalesce(parent_folder_id, '${ROOT_PARENT_SENTINEL}') = ?
           AND parent_folder_id IS ? AND name_fold = ? AND ${extra}`;
        const params = [this.#brainId, parentId ?? ROOT_PARENT_SENTINEL, parentId, fold];
        const asset =
          this.#assetRows(tx, named('deleted_at IS NULL'), params)[0] ??
          this.#uploadRows(tx, named(HELD_UPLOAD), params)[0];
        if (asset !== undefined) return this.#materialize(asset, joinPath(folder.path, leaf));
        const link = this.#symlinkRows(tx, named('deleted_at IS NULL'), params)[0];
        return link === undefined ? undefined : { link: joinPath(folder.path, link.name) };
      },
    );
    if (found === undefined || !('link' in found)) return found;
    const reached = this.#symlinks?.symlinkResolution(found.link);
    return reached?.kind === 'asset' ? this.fileById('asset', reached.id) : undefined;
  }

  #materialize(leaf: StoredListedFileLeaf, path: string): StoredListedFileRow;
  #materialize(leaf: StoredFileLeaf, path: string): StoredFileRow;
  #materialize(leaf: StoredFileLeaf, path: string): StoredFileRow {
    const { name: _name, ...row } = leaf;
    if (row.kind === 'document') return { ...row, path: storedDocumentPath(path) };
    if (row.kind === 'symlink')
      return { ...row, path, resolved: this.#symlinks?.symlinkResolution(path) ?? null };
    return { ...row, path };
  }

  #rowAt(pathOf: FolderPathOf, row: StoredFileLeaf): StoredFileRow[] {
    const parent = pathOf(row.parentFolderId);
    return parent === undefined ? [] : [this.#materialize(row, joinPath(parent, row.name))];
  }

  #folderRows(
    tx: BrainTransaction,
    where: string,
    params: readonly unknown[],
    recursive = false,
  ): Extract<StoredFileLeaf, { readonly kind: 'folder' }>[] {
    return selectRows<FolderSqlRow, Extract<StoredFileLeaf, { readonly kind: 'folder' }>>(
      tx,
      `${FOLDER_COLUMNS} FROM folders n ${recursive ? 'NOT INDEXED' : ''} ${FOLDER_JOIN} WHERE ${where}`,
      params,
      recursive ? 'n.rowid' : 'n.name',
      (row) => ({
        kind: 'folder',
        id: row.folder_id,
        parentFolderId: row.parent_folder_id,
        name: row.name,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.content_modified_at),
        hasChildren: Number(row.child_count ?? 0) > 0,
      }),
    );
  }

  #docRows(
    tx: BrainTransaction,
    where: string,
    params: readonly unknown[],
    recursive = false,
  ): StoredListedFileLeaf[] {
    return selectRows<DocSqlRow, StoredListedFileLeaf>(
      tx,
      `${DOC_COLUMNS} FROM docs${recursive ? ' NOT INDEXED' : ''} WHERE ${where}`,
      params,
      recursive ? 'rowid' : 'name',
      (row) => {
        return {
          kind: 'document',
          id: row.doc_id,
          parentFolderId: row.parent_folder_id,
          name: row.name,
          executable: Boolean(row.executable),
          createdAt: Number(row.created_at),
          updatedAt: Number(row.content_modified_at),
          historyBytes: Number(row.history_bytes),
        };
      },
    );
  }

  #assetRows(
    tx: BrainTransaction,
    where: string,
    params: readonly unknown[],
    recursive = false,
  ): StoredBlobLeaf[] {
    return selectRows<AssetSqlRow, StoredBlobLeaf>(
      tx,
      `${ASSET_COLUMNS} FROM assets${recursive ? ' NOT INDEXED' : ''} WHERE ${where}`,
      params,
      recursive ? 'rowid' : 'name_fold',
      assetLeafOf,
    );
  }

  #listedAssetRows(
    tx: BrainTransaction,
    where: string,
    params: readonly unknown[],
    recursive: boolean,
  ): StoredListedBlobLeaf[] {
    return selectRows<ListedAssetSqlRow, StoredListedBlobLeaf>(
      tx,
      `${LISTED_ASSET_COLUMNS} FROM assets${recursive ? ' NOT INDEXED' : ''} WHERE ${where}`,
      params,
      recursive ? 'rowid' : 'name_fold',
      (row) => ({ ...assetLeafOf(row), historyBytes: Number(row.history_bytes) }),
    );
  }

  #uploadRows(
    tx: BrainTransaction,
    where: string,
    params: readonly unknown[],
    recursive = false,
  ): StoredListedBlobLeaf[] {
    return selectRows<UploadSqlRow, StoredListedBlobLeaf>(
      tx,
      `${UPLOAD_COLUMNS} FROM uploads WHERE ${where}`,
      params,
      recursive ? 'rowid' : 'name_fold',
      (row) => ({
        kind: 'asset',
        state: row.state,
        id: row.asset_id,
        parentFolderId: row.parent_folder_id,
        name: row.name,
        size: Number(row.declared_size),
        assetClass: row.ext,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.last_progress_at),
        historyBytes: 0,
      }),
    );
  }

  #symlinkRows(
    tx: BrainTransaction,
    where: string,
    params: readonly unknown[],
    recursive = false,
  ): Extract<StoredFileLeaf, { readonly kind: 'symlink' }>[] {
    return selectRows<SymlinkSqlRow, Extract<StoredFileLeaf, { readonly kind: 'symlink' }>>(
      tx,
      `${SYMLINK_COLUMNS} FROM symlinks${recursive ? ' NOT INDEXED' : ''} WHERE ${where}`,
      params,
      recursive ? 'rowid' : 'name_fold',
      (row) => ({
        kind: 'symlink',
        id: row.symlink_id,
        parentFolderId: row.parent_folder_id,
        name: row.name,
        linkTarget: row.target,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
      }),
    );
  }

  #liveFolder(tx: BrainTransaction, folderId: string): boolean {
    return (
      tx.query<{ folder_id: string }>(
        'SELECT folder_id FROM folders WHERE brain_id = ? AND folder_id = ? AND deleted_at IS NULL',
        [this.#brainId, folderId],
      ).rows[0] !== undefined
    );
  }

  #folderRevision(tx: BrainTransaction, folderId: string | null): number {
    return (
      tx.query<{ revision: number }>(
        'SELECT revision FROM directory_revisions WHERE parent_folder_key = ?',
        [folderId ?? ROOT_PARENT_SENTINEL],
      ).rows[0]?.revision ?? 0
    );
  }

  #folderPathOf(tx: BrainTransaction): FolderPathOf {
    const known = new Map<string | null, string | undefined>([[null, '']]);
    const pathOf: FolderPathOf = (folderId) => {
      if (known.has(folderId)) return known.get(folderId);
      const segments: string[] = [];
      let current: string | null = folderId;
      let resolved: string | undefined;
      while (true) {
        if (known.has(current)) {
          const base = known.get(current);
          resolved = base === undefined ? undefined : [base, ...segments].filter(Boolean).join('/');
          break;
        }
        const row: { name: string; parent_folder_id: string | null } | undefined = tx.query<{
          name: string;
          parent_folder_id: string | null;
        }>(
          `SELECT name, parent_folder_id FROM folders
           WHERE brain_id = ? AND folder_id = ? AND deleted_at IS NULL`,
          [this.#brainId, current],
        ).rows[0];
        if (row === undefined || segments.length > 4096) break;
        segments.unshift(row.name);
        current = row.parent_folder_id;
      }
      known.set(folderId, resolved);
      return resolved;
    };
    return pathOf;
  }

  #resolveDirectoryPath(
    tx: BrainTransaction,
    path: string,
  ):
    | { readonly directory: { readonly folderId: string | null }; readonly path: string }
    | undefined {
    if (path === '') return { directory: { folderId: null }, path };
    const children = new Map<string | null, { name: string; id: string | undefined }>();
    const childFolder = (parent: string | null, name: string) => {
      const known = children.get(parent);
      if (known?.name === name) return known.id;
      const id = tx.query<{ folder_id: string }>(
        `SELECT folder_id FROM folders
         WHERE brain_id = ? AND coalesce(parent_folder_id, '${ROOT_PARENT_SENTINEL}') = ?
           AND parent_folder_id IS ? AND name = ? AND deleted_at IS NULL`,
        [this.#brainId, parent ?? ROOT_PARENT_SENTINEL, parent, name],
      ).rows[0]?.folder_id;
      children.set(parent, { name, id });
      return id;
    };
    const folderAt = (candidate: string): string | null | undefined => {
      let parent: string | null | undefined = null;
      if (candidate === '') return parent;
      for (const segment of candidate.split('/')) {
        parent = childFolder(parent, segment);
        if (parent === undefined) break;
      }
      return parent;
    };
    const direct = folderAt(path);
    if (direct !== undefined) return { directory: { folderId: direct }, path };
    const resolution = resolveLinkPath<string | null>(
      {
        root: null,
        lookupChild: (parent, name) => {
          const link = tx.query<{ target: string }>(
            `SELECT target FROM symlinks
             WHERE brain_id = ? AND coalesce(parent_folder_id, '${ROOT_PARENT_SENTINEL}') = ?
               AND parent_folder_id IS ? AND name_fold = ? AND deleted_at IS NULL`,
            [this.#brainId, parent ?? ROOT_PARENT_SENTINEL, parent, foldAssetName(name)],
          ).rows[0];
          if (link !== undefined) return link;
          const node = childFolder(parent, name);
          return node === undefined ? undefined : { node };
        },
        targetExists: (node) => node !== undefined,
      },
      path,
    );
    if (resolution.kind !== 'resolved') return undefined;
    const folderId = folderAt(resolution.path);
    return folderId === undefined ? undefined : { directory: { folderId }, path: resolution.path };
  }
}

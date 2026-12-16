import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { resolveLinkPath } from '@inkeep/openknowledge-core/link-resolution';
import {
  DirectoryNotFoundError,
  foldAssetName,
  type StoredFileKind,
  type StoredFileListing,
  type StoredFileReference,
  type StoredFileRow,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainDb, BrainTransaction } from '../db/contract.ts';
import type { AssetDigestKind } from '../db/schema.ts';
import { ROOT_PARENT_SENTINEL } from '../db/schema.ts';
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
const FOLDER_FROM = `folders n LEFT JOIN directory_revisions r ON r.parent_folder_key = n.folder_id`;
const DOC_COLUMNS = `doc_id, parent_folder_id, name, executable, created_at,
  content_modified_at`;
const ASSET_COLUMNS = `asset_id, parent_folder_id, name, ext, sha256, digest_kind, part_size,
  byte_length, content_type, executable, created_at, content_modified_at`;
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

type StoredBlobRow = Extract<StoredFileRow, { readonly kind: 'asset' }>;

type FolderPathOf = (folderId: string | null) => string | undefined;

function placedIn(folderPath: string, row: StoredFileRow): StoredFileRow {
  const path = joinPath(folderPath, row.path);
  return row.kind === 'document' ? { ...row, path: storedDocumentPath(path) } : { ...row, path };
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

  async listFiles(input: {
    readonly folder: { readonly id: string } | { readonly path: string } | null;
    readonly recursive: boolean;
  }): Promise<StoredFileListing> {
    const listing = await this.#db.transaction((tx) => {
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
      const rows = input.recursive
        ? this.#subtreeRows(tx, folderId)
        : this.#childRows(tx, folderId, folderPath);
      return { rows, folderId, folderPath, folderRevision: this.#folderRevision(tx, folderId) };
    });
    return { ...listing, rows: listing.rows.map((row) => this.#withResolution(row)) };
  }

  async fileById(kind: StoredFileKind, id: string): Promise<StoredFileRow | undefined> {
    const row = await this.#db.transaction((tx) => {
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
    return row === undefined ? undefined : this.#withResolution(row);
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
          return folder === undefined ? undefined : { ...folder, path: resolved?.path ?? path };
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
        if (asset !== undefined) return { ...asset, path: joinPath(folder.path, leaf) };
        const link = this.#symlinkRows(tx, named('deleted_at IS NULL'), params)[0];
        return link === undefined ? undefined : { link: joinPath(folder.path, link.path) };
      },
    );
    if (found === undefined || !('link' in found)) return found;
    const reached = this.#symlinks?.symlinkResolution(found.link);
    return reached?.kind === 'asset' ? this.fileById('asset', reached.id) : undefined;
  }

  #withResolution(row: StoredFileRow): StoredFileRow {
    if (row.kind !== 'symlink') return row;
    return { ...row, resolved: this.#symlinks?.symlinkResolution(row.path) ?? null };
  }

  #rowAt(pathOf: FolderPathOf, row: StoredFileRow): StoredFileRow[] {
    const parent = pathOf(row.parentFolderId);
    return parent === undefined ? [] : [placedIn(parent, row)];
  }

  #childRows(tx: BrainTransaction, folderId: string | null, folderPath: string): StoredFileRow[] {
    const params = [this.#brainId, folderId ?? ROOT_PARENT_SENTINEL, folderId];
    const inFolder = (alias: string) =>
      `${alias}brain_id = ? AND coalesce(${alias}parent_folder_id, '${ROOT_PARENT_SENTINEL}') = ?
       AND ${alias}parent_folder_id IS ?`;
    return [
      ...this.#folderRows(tx, `${inFolder('n.')} AND n.deleted_at IS NULL`, params),
      ...this.#docRows(tx, `${inFolder('')} AND deleted_at IS NULL`, params),
      ...this.#assetRows(tx, `${inFolder('')} AND deleted_at IS NULL`, params),
      ...this.#uploadRows(tx, `${inFolder('')} AND ${HELD_UPLOAD}`, params),
      ...this.#symlinkRows(tx, `${inFolder('')} AND deleted_at IS NULL`, params),
    ].map((row) => placedIn(folderPath, row));
  }

  #subtreeRows(tx: BrainTransaction, folderId: string | null): StoredFileRow[] {
    const params = [this.#brainId];
    const rows = [
      ...this.#folderRows(tx, 'n.brain_id = ? AND n.deleted_at IS NULL', params),
      ...this.#docRows(tx, 'brain_id = ? AND deleted_at IS NULL', params),
      ...this.#assetRows(tx, 'brain_id = ? AND deleted_at IS NULL', params),
      ...this.#uploadRows(tx, `brain_id = ? AND ${HELD_UPLOAD}`, params),
      ...this.#symlinkRows(tx, 'brain_id = ? AND deleted_at IS NULL', params),
    ];
    const folders = new Map(
      rows.flatMap((row) => (row.kind === 'folder' ? [[row.id, row] as const] : [])),
    );
    const parents = new Map([...folders].map(([id, row]) => [id, row.parentFolderId] as const));
    const paths = new Map<string | null, string | undefined>([[null, '']]);
    const loadedPathOf: FolderPathOf = (id) => {
      if (paths.has(id)) return paths.get(id);
      const chain: StoredFileRow[] = [];
      let current = id;
      while (current !== null && !paths.has(current)) {
        const folder = folders.get(current);
        if (folder === undefined || chain.includes(folder)) break;
        chain.push(folder);
        current = folder.parentFolderId;
      }
      let path = paths.get(current);
      for (const folder of chain.reverse()) {
        path = path === undefined ? undefined : joinPath(path, folder.path);
        paths.set(folder.id, path);
      }
      return paths.get(id);
    };
    const under = (parentFolderId: string | null): boolean => {
      const seen = new Set<string>();
      for (let current = parentFolderId; ; ) {
        if (current === folderId) return true;
        if (current === null || seen.has(current)) return false;
        seen.add(current);
        current = parents.get(current) ?? null;
      }
    };
    return rows.flatMap((row) => (under(row.parentFolderId) ? this.#rowAt(loadedPathOf, row) : []));
  }

  #folderRows(
    tx: BrainTransaction,
    where: string,
    params: readonly unknown[],
  ): Extract<StoredFileRow, { readonly kind: 'folder' }>[] {
    return tx
      .query<FolderSqlRow>(`SELECT ${FOLDER_COLUMNS} FROM ${FOLDER_FROM} WHERE ${where}`, [
        ...params,
      ])
      .rows.map((row) => ({
        kind: 'folder',
        id: row.folder_id,
        parentFolderId: row.parent_folder_id,
        path: row.name,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.content_modified_at),
        hasChildren: Number(row.child_count ?? 0) > 0,
      }));
  }

  #docRows(tx: BrainTransaction, where: string, params: readonly unknown[]): StoredFileRow[] {
    return tx
      .query<DocSqlRow>(`SELECT ${DOC_COLUMNS} FROM docs WHERE ${where}`, [...params])
      .rows.map((row) => {
        return {
          kind: 'document',
          id: row.doc_id,
          parentFolderId: row.parent_folder_id,
          path: storedDocumentPath(row.name),
          executable: Boolean(row.executable),
          createdAt: Number(row.created_at),
          updatedAt: Number(row.content_modified_at),
        };
      });
  }

  #assetRows(tx: BrainTransaction, where: string, params: readonly unknown[]): StoredBlobRow[] {
    return tx
      .query<AssetSqlRow>(`SELECT ${ASSET_COLUMNS} FROM assets WHERE ${where}`, [...params])
      .rows.map((row) => ({
        kind: 'asset',
        state: 'complete',
        id: row.asset_id,
        parentFolderId: row.parent_folder_id,
        path: row.name,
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
      }));
  }

  #uploadRows(tx: BrainTransaction, where: string, params: readonly unknown[]): StoredBlobRow[] {
    return tx
      .query<UploadSqlRow>(`SELECT ${UPLOAD_COLUMNS} FROM uploads WHERE ${where}`, [...params])
      .rows.map((row) => ({
        kind: 'asset',
        state: row.state,
        id: row.asset_id,
        parentFolderId: row.parent_folder_id,
        path: row.name,
        size: Number(row.declared_size),
        assetClass: row.ext,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.last_progress_at),
      }));
  }

  #symlinkRows(tx: BrainTransaction, where: string, params: readonly unknown[]): StoredFileRow[] {
    return tx
      .query<SymlinkSqlRow>(`SELECT ${SYMLINK_COLUMNS} FROM symlinks WHERE ${where}`, [...params])
      .rows.map((row) => ({
        kind: 'symlink',
        id: row.symlink_id,
        parentFolderId: row.parent_folder_id,
        path: row.name,
        linkTarget: row.target,
        resolved: null,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
      }));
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
    const folderAt = (candidate: string): string | null | undefined => {
      let folderId: string | null = null;
      if (candidate === '') return folderId;
      for (const segment of candidate.split('/')) {
        const row: { folder_id: string } | undefined = tx.query<{ folder_id: string }>(
          `SELECT folder_id FROM folders
           WHERE brain_id = ? AND coalesce(parent_folder_id, '${ROOT_PARENT_SENTINEL}') = ?
             AND name = ? AND deleted_at IS NULL`,
          [this.#brainId, folderId ?? ROOT_PARENT_SENTINEL, segment],
        ).rows[0];
        if (row === undefined) return undefined;
        folderId = row.folder_id;
      }
      return folderId;
    };
    const direct = folderAt(path);
    if (direct !== undefined) return { directory: { folderId: direct }, path };
    const resolution = resolveLinkPath(
      {
        linkTarget: (candidate) => {
          const { parent: parentPath, leaf } = splitLeaf(candidate);
          const parent = folderAt(parentPath);
          if (parent === undefined) return undefined;
          return tx.query<{ target: string }>(
            `SELECT target FROM symlinks
             WHERE brain_id = ? AND coalesce(parent_folder_id, '${ROOT_PARENT_SENTINEL}') = ?
               AND name_fold = ? AND deleted_at IS NULL`,
            [this.#brainId, parent ?? ROOT_PARENT_SENTINEL, foldAssetName(leaf)],
          ).rows[0]?.target;
        },
        exists: (candidate) => folderAt(candidate) !== undefined,
      },
      path,
    );
    if (resolution.kind !== 'resolved') return undefined;
    const folderId = folderAt(resolution.path);
    return folderId === undefined ? undefined : { directory: { folderId }, path: resolution.path };
  }
}

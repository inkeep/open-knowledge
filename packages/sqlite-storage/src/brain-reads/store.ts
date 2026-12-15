import { createHash } from 'node:crypto';
import type { BrainEntry, DocumentMetadataResult } from '@inkeep/openknowledge-core/brain-reads';
import { type BrainReadStore, BrainReadStoreError } from '@inkeep/openknowledge-server/brain-reads';
import type {
  CatalogSnapshotEntry,
  CollaborationPersistence,
  DocId,
  FolderNode,
  HistoryReadRefusal,
  StoredHeadVersion,
} from '@inkeep/openknowledge-server/storage-runtime';
import { isSystemDoc, parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import * as Y from 'yjs';
import type { BrainDb } from '../db/open.ts';
import {
  createMirroredHeadReader,
  createMirroredHeadsMentioningReader,
} from '../persistence/head-mirror-read.ts';
import { createStoredHeadReader } from '../persistence/stored-head-read.ts';
import type { SqliteDocRegistry } from '../registry/registry.ts';

export class BrainReadBackendLimitError extends BrainReadStoreError {
  readonly maxEntries: number;

  constructor(maxEntries: number) {
    super('RESOURCE_EXHAUSTED', `Brain read catalog exceeds ${maxEntries} entries`);
    this.name = 'ProjectReadBackendLimitError';
    this.maxEntries = maxEntries;
  }
}

export type BrainBackendReadResult =
  | { readonly ok: true; readonly content: string; readonly version: StoredHeadVersion }
  | { readonly ok: false; readonly reason: 'not-found' | 'not-mirrored' | 'version-mismatch' }
  | HistoryReadRefusal;

export interface BrainBackendDocumentMetadata {
  readonly persistedVersion: StoredHeadVersion;
  readonly modifiedAt: number;
  readonly mirrored?: {
    readonly version: StoredHeadVersion;
    readonly byteLength: number;
  };
}

interface HeadRow {
  readonly doc_id: string;
  readonly epoch: string;
  readonly seq: number;
  readonly modified_at: number;
  readonly mirror_epoch: string | null;
  readonly mirror_seq: number | null;
  readonly mirror_bytes: number | null;
}

const HEAD_ROWS_SQL = `SELECT d.doc_id, d.current_epoch AS epoch, coalesce(s.head_seq, 0) AS seq,
                d.content_modified_at AS modified_at, m.epoch AS mirror_epoch,
                m.seq AS mirror_seq, m.total_bytes AS mirror_bytes
           FROM docs d LEFT JOIN doc_log_state s
             ON s.doc_id = d.doc_id AND s.epoch = d.current_epoch
           LEFT JOIN doc_md_heads m ON m.doc_id = d.doc_id
          WHERE d.brain_id = ? AND d.deleted_at IS NULL`;

function sameVersion(left: StoredHeadVersion, right: StoredHeadVersion): boolean {
  return left.epoch === right.epoch && left.seq === right.seq;
}

export function createSqliteBrainReadBackend(options: {
  readonly db: BrainDb;
  readonly registry: SqliteDocRegistry;
  readonly persistence: Pick<CollaborationPersistence, 'replayStoredState'>;
  readonly maxEntries?: number;
  readonly textReuse?: { readonly maxBytes: number; readonly maxEntries: number };
  readonly onStoredHeadRead?: (source: 'mirror' | 'replay' | 'reuse') => void;
}) {
  const { db, registry, persistence } = options;
  const replayStoredState = persistence.replayStoredState;
  if (replayStoredState === undefined) {
    throw new TypeError('Brain reads require stored-state replay');
  }
  const maxEntries = options.maxEntries ?? 10_000;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new RangeError('maxEntries must be a positive safe integer');
  }
  const readPersisted = createStoredHeadReader({
    db,
    registry,
    textReuse: options.textReuse,
    onRead: options.onStoredHeadRead,
  });
  const readMirror = createMirroredHeadReader({ db, registry });
  const mentions = createMirroredHeadsMentioningReader({ db, registry });

  const snapshot = () =>
    db.transaction(
      (tx) => {
        const rows = tx.query<HeadRow>(`${HEAD_ROWS_SQL} ORDER BY d.doc_id LIMIT ?`, [
          registry.brainId,
          maxEntries + 1,
        ]).rows;
        if (rows.length > maxEntries) throw new BrainReadBackendLimitError(maxEntries);
        const folderIds = tx.query<{ folder_id: string; path: string }>(
          `WITH RECURSIVE paths(folder_id, path) AS (
           SELECT folder_id, name FROM folders
            WHERE brain_id = ? AND deleted_at IS NULL AND parent_folder_id IS NULL
           UNION ALL
           SELECT f.folder_id, p.path || '/' || f.name FROM folders f
             JOIN paths p ON f.parent_folder_id = p.folder_id
            WHERE f.brain_id = ? AND f.deleted_at IS NULL
         ) SELECT folder_id, path FROM paths ORDER BY path LIMIT ?`,
          [registry.brainId, registry.brainId, maxEntries + 1],
        ).rows;
        if (folderIds.length > maxEntries) throw new BrainReadBackendLimitError(maxEntries);
        const documents = registry
          .catalogSnapshot()
          .filter((document) => !isSystemDoc(document.name));
        const folders = registry.folderGraph();
        const size =
          documents.length +
          folders.length +
          folders.reduce((total, folder) => total + (folder.assets?.length ?? 0), 0);
        if (size > maxEntries) throw new BrainReadBackendLimitError(maxEntries);
        const revision = createHash('sha256')
          .update(JSON.stringify([documents, folders, folderIds, rows]))
          .digest('hex');
        return { revision, documents, folders, folderIds, rows };
      },
      { mode: 'deferred' },
    );

  const admittedName = (id: DocId) => {
    const name = registry.nameForId(id);
    return name === undefined || isSystemDoc(name) ? undefined : name;
  };

  const headRows = (documentIds: readonly DocId[]) =>
    db.transaction(
      (tx) => {
        const rows: HeadRow[] = [];
        const perQuery = Math.max(1, db.maxBoundParameters - 1);
        for (let start = 0; start < documentIds.length; start += perQuery) {
          const batch = documentIds.slice(start, start + perQuery);
          rows.push(
            ...tx.query<HeadRow>(
              `${HEAD_ROWS_SQL} AND d.doc_id IN (${batch.map(() => '?').join(', ')})`,
              [registry.brainId, ...batch],
            ).rows,
          );
        }
        return rows;
      },
      { mode: 'deferred' },
    );

  return {
    async catalog() {
      const { rows: _, ...catalog } = await snapshot();
      return catalog;
    },
    async read(input: {
      readonly documentId: DocId;
      readonly source: 'persisted' | 'mirror';
      readonly version?: StoredHeadVersion;
    }): Promise<BrainBackendReadResult> {
      const name = admittedName(input.documentId);
      if (name === undefined) return { ok: false, reason: 'not-found' };
      if (input.source === 'mirror') {
        const read = await readMirror(name);
        if (!read.ok) return read;
        return input.version && !sameVersion(read.version, input.version)
          ? { ok: false, reason: 'version-mismatch' }
          : read;
      }
      if (input.version === undefined) {
        const read = await readPersisted(name);
        if (!read.ok) return read;
        if (read.version === undefined) return { ok: false, reason: 'version-mismatch' };
        return { ok: true, content: read.content, version: read.version };
      }
      if (registry.currentEpochForName(name) !== input.version.epoch) {
        return { ok: false, reason: 'version-mismatch' };
      }
      const [head] = await headRows([input.documentId]);
      if (
        head === undefined ||
        head.epoch !== input.version.epoch ||
        head.seq < input.version.seq
      ) {
        return { ok: false, reason: 'version-mismatch' };
      }
      const scratch = new Y.Doc();
      try {
        const read = await replayStoredState.call(persistence, name, scratch, input.version);
        if (!read.ok) return read;
        if (!sameVersion(read.version, input.version)) {
          return { ok: false, reason: 'version-mismatch' };
        }
        return { ok: true, content: scratch.getText('source').toString(), version: read.version };
      } finally {
        scratch.destroy();
      }
    },
    async metadata(documentIds: readonly DocId[]) {
      const admitted = documentIds.filter((id) => admittedName(id) !== undefined);
      const byId = new Map(
        (admitted.length === 0 ? [] : await headRows(admitted)).map((row) => [row.doc_id, row]),
      );
      const result = new Map<DocId, BrainBackendDocumentMetadata>();
      for (const id of admitted) {
        const row = byId.get(id);
        if (row === undefined) continue;
        result.set(id, {
          persistedVersion: { epoch: row.epoch, seq: row.seq },
          modifiedAt: row.modified_at,
          ...(row.mirror_epoch === null || row.mirror_seq === null || row.mirror_bytes === null
            ? {}
            : {
                mirrored: {
                  version: { epoch: row.mirror_epoch, seq: row.mirror_seq },
                  byteLength: row.mirror_bytes,
                },
              }),
        });
      }
      return result;
    },
    async candidates(input: {
      readonly revision: string;
      readonly documentIds: readonly DocId[];
      readonly needles: readonly string[];
    }) {
      const before = await snapshot();
      if (before.revision !== input.revision) {
        return { ok: false, reason: 'revision-changed', revision: before.revision } as const;
      }
      const admitted = new Map(before.documents.map((document) => [document.id, document.name]));
      let ids = input.documentIds.filter((id) => admitted.has(id));
      if (
        input.needles.length > 0 &&
        input.needles.every((needle) => /^[\x20-\x7e]+$/.test(needle))
      ) {
        const hits = await mentions(input.needles);
        const unicode = await db.query<{ doc_id: string }>(
          `SELECT DISTINCT d.doc_id FROM docs d JOIN doc_md_chunks c ON c.doc_id = d.doc_id
            WHERE d.brain_id = ? AND d.deleted_at IS NULL
              AND (c.md_text GLOB ? OR c.overlap GLOB ?
                OR instr(c.md_text, char(0)) > 0 OR instr(c.overlap, char(0)) > 0) LIMIT ?`,
          [registry.brainId, '*[^\x01-\x7f]*', '*[^\x01-\x7f]*', maxEntries + 1],
        );
        if (unicode.rows.length > maxEntries) throw new BrainReadBackendLimitError(maxEntries);
        const unknown = new Set(unicode.rows.map((row) => row.doc_id));
        for (const row of before.rows) {
          if (row.mirror_epoch !== row.epoch || row.mirror_seq !== row.seq) unknown.add(row.doc_id);
        }
        ids = ids.filter((id) => {
          const name = admitted.get(id);
          return unknown.has(id) || name === undefined || hits.get(name) !== false;
        });
      }
      const after = await snapshot();
      if (after.revision !== input.revision) {
        return { ok: false, reason: 'revision-changed', revision: after.revision } as const;
      }
      return { ok: true, revision: after.revision, documentIds: ids } as const;
    },
  };
}

export type SqliteBrainReadBackend = ReturnType<typeof createSqliteBrainReadBackend>;

export class BrainReadBackendUnavailableError extends BrainReadStoreError {
  readonly reason: string;

  constructor(reason: string) {
    super('SERVICE_UNAVAILABLE', `Stored brain content is unavailable: ${reason}`);
    this.name = 'ProjectReadBackendUnavailableError';
    this.reason = reason;
  }
}

export function brainEntriesOf(
  documents: readonly CatalogSnapshotEntry[],
  folders: readonly FolderNode[],
  folderIds: ReadonlyMap<string, string>,
): BrainEntry[] {
  const entries: BrainEntry[] = documents.map((document) => ({
    kind: 'document',
    documentId: document.id,
    path: document.canonicalPath,
  }));
  for (const folder of folders) {
    const id = folderIds.get(folder.path);
    if (folder.path !== '' && id !== undefined) {
      entries.push({ kind: 'folder', folderId: id, path: folder.path });
    }
    for (const asset of folder.assets ?? []) {
      if (asset.assetId !== undefined) {
        entries.push({
          kind: 'asset',
          assetId: asset.assetId,
          path: asset.path,
          sizeBytes: asset.byteLength,
        });
      }
    }
  }
  return entries.sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
}

export function createSqliteBrainReadStore(
  options: Parameters<typeof createSqliteBrainReadBackend>[0],
): BrainReadStore {
  const backend = createSqliteBrainReadBackend(options);
  return {
    async catalog() {
      const catalog = await backend.catalog();
      return {
        revision: catalog.revision,
        entries: brainEntriesOf(
          catalog.documents,
          catalog.folders,
          new Map(catalog.folderIds.map((folder) => [folder.path, folder.folder_id])),
        ),
      };
    },
    async read(request) {
      const documentId = parseDocId(request.documentId);
      const read = await backend.read({ ...request, documentId });
      if (read.ok) return { status: 'ok', text: read.content, version: read.version };
      if (read.reason === 'not-found') return { status: 'not-found' };
      if (read.reason === 'not-mirrored') return { status: 'mirror-unavailable' };
      if (read.reason === 'unavailable') {
        throw new BrainReadBackendUnavailableError(read.cause);
      }
      if (request.version !== undefined) {
        const metadata = (await backend.metadata([documentId])).get(documentId);
        return {
          status: 'version-unavailable',
          requestedVersion: request.version,
          currentVersion:
            (request.source === 'mirror'
              ? metadata?.mirrored?.version
              : metadata?.persistedVersion) ?? null,
        };
      }
      throw new BrainReadBackendUnavailableError(read.reason);
    },
    async metadata(documentIds) {
      const metadata = await backend.metadata(documentIds.map(parseDocId));
      return documentIds.map((documentId): DocumentMetadataResult => {
        const id = parseDocId(documentId);
        const path = options.registry.pathForId(id);
        const value = metadata.get(id);
        if (path === undefined || value === undefined) return { status: 'not-found', documentId };
        return {
          status: 'ok',
          documentId,
          path,
          persistedVersion: value.persistedVersion,
          mirror:
            value.mirrored === undefined
              ? null
              : {
                  version: value.mirrored.version,
                  sizeBytes: value.mirrored.byteLength,
                },
        };
      });
    },
    async candidates(input) {
      const result = await backend.candidates({
        revision: input.revision,
        documentIds: input.documentIds.map(parseDocId),
        needles: input.texts,
      });
      if (!result.ok) {
        throw new BrainReadStoreError(
          'PRECONDITION_FAILED',
          'The brain changed during the candidate scan.',
        );
      }
      return { revision: result.revision, documentIds: [...result.documentIds] };
    },
  };
}

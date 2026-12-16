import { epochMillisToIso, parseBrainSkillBundleDoc } from '@inkeep/openknowledge-core';
import {
  type BrainSpaceAsset,
  type BrainSpaceCountedBreakdown,
  type BrainSpaceDocument,
  type BrainSpaceListRequest,
  type BrainSpaceReader,
  isSystemDoc,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainDb, BrainTransaction } from './db/contract.ts';
import { EFFECTIVE_KEY } from './doclog/erase-assets.ts';
import { docFileSuffix } from './registry/catalog/names.ts';

export function textDocumentCounts(path: string): boolean {
  return !isSystemDoc(path) && parseBrainSkillBundleDoc(path)?.kind !== 'skill';
}

export function documentStorageCounts(path: string): boolean {
  return docFileSuffix(path) !== '' || textDocumentCounts(path);
}

export const LIVE_FOLDER_PATHS = `folder_paths(folder_id, path) AS (
    SELECT folder_id, name FROM folders
      WHERE brain_id = $1 AND parent_folder_id IS NULL AND deleted_at IS NULL
    UNION ALL
    SELECT f.folder_id, p.path || '/' || f.name
      FROM folders f JOIN folder_paths p ON f.parent_folder_id = p.folder_id
      WHERE f.brain_id = $1 AND f.deleted_at IS NULL
  )`;

const docStorage = (
  oneDocument: string,
) => `doc_storage(doc_id, parent_folder_id, name, trashed, bytes, history_bytes, created_at) AS (
    SELECT d.doc_id, d.parent_folder_id, d.name, d.deleted_at IS NOT NULL,
      COALESCE(h.total_bytes, 0),
      COALESCE(s.live_bytes, 0) + COALESCE(
        (SELECT SUM(k.total_bytes) FROM doc_keyframes k
          WHERE k.doc_id = d.doc_id AND k.epoch = d.current_epoch), 0),
      d.created_at
      FROM docs d
      LEFT JOIN doc_md_heads h ON h.doc_id = d.doc_id
      LEFT JOIN doc_log_state s ON s.doc_id = d.doc_id AND s.epoch = d.current_epoch
      WHERE d.brain_id = $1${oneDocument}
  )`;

const DOC_STORAGE = docStorage('');

const liveChainOf = (source: string) => `live_chain(folder_id, path) AS (
    SELECT parent_folder_id, name FROM ${source}
    UNION ALL
    SELECT f.parent_folder_id, f.name || '/' || c.path
      FROM folders f JOIN live_chain c ON f.folder_id = c.folder_id
      WHERE f.brain_id = $1 AND f.deleted_at IS NULL
  )`;

const COUNTED_BREAKDOWN_SQL = `WITH ${DOC_STORAGE}
  SELECT
    COALESCE(SUM(CASE WHEN NOT trashed THEN bytes END), 0) AS text_bytes,
    COALESCE(SUM(CASE WHEN NOT trashed THEN history_bytes END), 0) AS history_bytes,
    COALESCE(SUM(CASE WHEN trashed THEN bytes + history_bytes END), 0) AS trash_bytes
  FROM doc_storage`;

const LIVE_DOCUMENTS = `WITH RECURSIVE ${LIVE_FOLDER_PATHS}, ${DOC_STORAGE},
  live_documents(doc_id, name, bytes, history_bytes, created_at) AS (
    SELECT s.doc_id,
      CASE WHEN s.parent_folder_id IS NULL THEN s.name ELSE p.path || '/' || s.name END,
      s.bytes, s.history_bytes, s.created_at
    FROM doc_storage s LEFT JOIN folder_paths p ON p.folder_id = s.parent_folder_id
    WHERE NOT s.trashed AND (s.parent_folder_id IS NULL OR p.path IS NOT NULL)
  )`;

const LARGEST_DOCUMENTS_SQL = `${LIVE_DOCUMENTS}
  SELECT doc_id, name, bytes, history_bytes, created_at FROM live_documents
  WHERE $2 IS NULL OR bytes + history_bytes < $2
    OR (bytes + history_bytes = $2 AND doc_id > $3)
  ORDER BY bytes + history_bytes DESC, doc_id
  LIMIT $4`;

const LIVE_DOCUMENT_NAMES_SQL = `${LIVE_DOCUMENTS} SELECT name FROM live_documents`;

const ONE_DOCUMENT_SQL = `WITH RECURSIVE ${docStorage(' AND d.doc_id = $2')},
  ${liveChainOf('doc_storage WHERE NOT trashed')}
  SELECT s.doc_id, c.path AS name, s.bytes, s.history_bytes, s.created_at
  FROM doc_storage s JOIN live_chain c ON c.folder_id IS NULL`;

const assetSizes = (
  oneAsset: string,
) => `live_assets(asset_id, parent_folder_id, name, stored_key, created_at) AS (
    SELECT a.asset_id, a.parent_folder_id, a.name, ${EFFECTIVE_KEY('a')}, a.created_at
      FROM assets a WHERE a.brain_id = $1 AND a.deleted_at IS NULL${oneAsset}
  ),
  earlier_keys(asset_id, stored_key) AS (
    SELECT DISTINCT l.asset_id, v.stored_key
      FROM live_assets l JOIN asset_versions v ON v.asset_id = l.asset_id
      WHERE v.stored_key <> l.stored_key
  ),
  earlier_bytes(asset_id, bytes) AS (
    SELECT e.asset_id, SUM(eo.byte_length) FROM earlier_keys e
      JOIN stored_objects eo ON eo.brain_id = $1 AND eo.stored_key = e.stored_key
      GROUP BY e.asset_id
  )`;

const ASSET_BYTES = `COALESCE(o.byte_length, 0) AS bytes, COALESCE(h.bytes, 0) AS history_bytes`;

const ASSET_BYTE_SOURCES = `LEFT JOIN stored_objects o ON o.brain_id = $1 AND o.stored_key = l.stored_key
      LEFT JOIN earlier_bytes h ON h.asset_id = l.asset_id`;

const ASSET_STORAGE = `WITH RECURSIVE ${LIVE_FOLDER_PATHS}, ${assetSizes('')},
  asset_storage(asset_id, path, bytes, history_bytes, created_at) AS (
    SELECT l.asset_id,
      CASE WHEN l.parent_folder_id IS NULL THEN l.name ELSE p.path || '/' || l.name END,
      ${ASSET_BYTES}, l.created_at
      FROM live_assets l
      LEFT JOIN folder_paths p ON p.folder_id = l.parent_folder_id
      ${ASSET_BYTE_SOURCES}
      WHERE l.parent_folder_id IS NULL OR p.path IS NOT NULL
  )`;

const LARGEST_ASSETS_SQL = `${ASSET_STORAGE}
  SELECT asset_id, path, bytes, history_bytes, created_at FROM asset_storage
  WHERE $2 IS NULL OR bytes + history_bytes < $2
    OR (bytes + history_bytes = $2 AND asset_id > $3)
  ORDER BY bytes + history_bytes DESC, asset_id
  LIMIT $4`;

const ASSET_COUNT_SQL = `${ASSET_STORAGE} SELECT count(*) AS count FROM asset_storage`;

const ONE_ASSET_SQL = `WITH RECURSIVE ${assetSizes(' AND a.asset_id = $2')},
  ${liveChainOf('live_assets')}
  SELECT l.asset_id, c.path, ${ASSET_BYTES}, l.created_at
  FROM live_assets l JOIN live_chain c ON c.folder_id IS NULL
  ${ASSET_BYTE_SOURCES}`;

interface BreakdownRow {
  readonly text_bytes: number;
  readonly history_bytes: number;
  readonly trash_bytes: number;
}

interface LiveDocumentRow {
  readonly doc_id: string;
  readonly name: string;
  readonly bytes: number;
  readonly history_bytes: number;
  readonly created_at: number;
}

interface AssetRow {
  readonly asset_id: string;
  readonly path: string;
  readonly bytes: number;
  readonly history_bytes: number;
  readonly created_at: number;
}

export function readCountedBreakdown(
  tx: BrainTransaction,
  brainId: string,
): BrainSpaceCountedBreakdown {
  const [row] = tx.query<BreakdownRow>(COUNTED_BREAKDOWN_SQL, [brainId]).rows;
  return {
    textBytes: Number(row.text_bytes),
    historyBytes: Number(row.history_bytes),
    trashBytes: Number(row.trash_bytes),
  };
}

function documentCounts(fileName: string): boolean {
  return textDocumentCounts(fileName);
}

function documentItem(row: LiveDocumentRow): BrainSpaceDocument {
  return {
    id: row.doc_id,
    path: row.name,
    bytes: Number(row.bytes),
    historyBytes: Number(row.history_bytes),
    createdAt: epochMillisToIso(Number(row.created_at)),
  };
}

function assetItem(row: AssetRow): BrainSpaceAsset {
  return {
    id: row.asset_id,
    path: row.path,
    bytes: Number(row.bytes),
    historyBytes: Number(row.history_bytes),
    createdAt: epochMillisToIso(Number(row.created_at)),
  };
}

const LEFT_OUT_DOCUMENT_ALLOWANCE = 200;

function largestDocuments(
  tx: BrainTransaction,
  brainId: string,
  { limit, after }: BrainSpaceListRequest,
): BrainSpaceDocument[] {
  const batch = limit + LEFT_OUT_DOCUMENT_ALLOWANCE;
  const items: BrainSpaceDocument[] = [];
  let position = after;
  for (;;) {
    const rows = tx.query<LiveDocumentRow>(LARGEST_DOCUMENTS_SQL, [
      brainId,
      position?.keptBytes ?? null,
      position?.id ?? null,
      batch,
    ]).rows;
    for (const row of rows) if (documentCounts(row.name)) items.push(documentItem(row));
    const last = rows.at(-1);
    if (items.length >= limit || rows.length < batch || last === undefined)
      return items.slice(0, limit);
    position = { keptBytes: Number(last.bytes) + Number(last.history_bytes), id: last.doc_id };
  }
}

function largestAssets(
  tx: BrainTransaction,
  brainId: string,
  { limit, after }: BrainSpaceListRequest,
): BrainSpaceAsset[] {
  return tx
    .query<AssetRow>(LARGEST_ASSETS_SQL, [
      brainId,
      after?.keptBytes ?? null,
      after?.id ?? null,
      limit,
    ])
    .rows.map(assetItem);
}

function documentCount(tx: BrainTransaction, brainId: string): number {
  return tx
    .query<{ name: string }>(LIVE_DOCUMENT_NAMES_SQL, [brainId])
    .rows.filter((row) => documentCounts(row.name)).length;
}

function assetCount(tx: BrainTransaction, brainId: string): number {
  const [row] = tx.query<{ count: number }>(ASSET_COUNT_SQL, [brainId]).rows;
  return Number(row?.count ?? 0);
}

function oneDocument(
  tx: BrainTransaction,
  brainId: string,
  documentId: string,
): BrainSpaceDocument | undefined {
  const [row] = tx.query<LiveDocumentRow>(ONE_DOCUMENT_SQL, [brainId, documentId]).rows;
  return row !== undefined && documentCounts(row.name) ? documentItem(row) : undefined;
}

function oneAsset(
  tx: BrainTransaction,
  brainId: string,
  assetId: string,
): BrainSpaceAsset | undefined {
  const [row] = tx.query<AssetRow>(ONE_ASSET_SQL, [brainId, assetId]).rows;
  return row === undefined ? undefined : assetItem(row);
}

export function createBrainSpaceReader(db: BrainDb, brainId: string): BrainSpaceReader {
  return {
    async measure() {
      const breakdown = await db.transaction((tx) => readCountedBreakdown(tx, brainId), {
        mode: 'deferred',
      });
      return { breakdown, capacity: db.capacity.snapshot() };
    },
    largestDocuments: (request) =>
      db.transaction((tx) => largestDocuments(tx, brainId, request), { mode: 'deferred' }),
    largestAssets: (request) =>
      db.transaction((tx) => largestAssets(tx, brainId, request), { mode: 'deferred' }),
    documentCount: () => db.transaction((tx) => documentCount(tx, brainId), { mode: 'deferred' }),
    assetCount: () => db.transaction((tx) => assetCount(tx, brainId), { mode: 'deferred' }),
    document: (documentId) =>
      db.transaction((tx) => oneDocument(tx, brainId, documentId), { mode: 'deferred' }),
    asset: (assetId) =>
      db.transaction((tx) => oneAsset(tx, brainId, assetId), { mode: 'deferred' }),
  };
}

import { createHash } from 'node:crypto';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import {
  BRAIN_IMPORT_HEAD_QUERIES,
  BRAIN_IMPORT_TRAILING_QUERIES,
  type BrainImportEntry,
  type BrainImportTableQuery,
  DOCUMENT_UPDATE_COLUMNS,
  encodeImportRow,
  readSourceMigrationTag,
} from '../brain-import/export.ts';
import {
  type BrainImportRow,
  type BrainImportTable,
  currentMigrationTag,
  encodeImportValue,
} from '../brain-import/format.ts';
import type { BrainQueryable } from '../db/contract.ts';
import { writerAttributionRow } from '../db/writer-attribution.ts';
import {
  type ArchivedObjectRef,
  type ArchivedRowsObject,
  type ArchiveReader,
  archivedReadDeadline,
  assemblePayload,
  readArchivedRows,
} from '../doclog/archive-read.ts';
import { storedLogHeadSql } from '../doclog/log-state.ts';
import type { BrainCopyFileEntry, BrainCopyFileTable } from './files.ts';
import { BrainCopyRefusedError } from './ids.ts';

export const BRAIN_COPY_FORMAT_VERSION = 1;

export interface BrainCopyLogRef {
  readonly docId: string;
  readonly epoch: string;
  readonly headSeq: number;
  readonly truncatedThrough: number;
  readonly liveRows: number;
  readonly liveBytes: number;
}

export interface BrainCopySetting {
  readonly name: string;
  readonly value: string;
}

export interface BrainCopyCatalogHeader {
  readonly formatVersion: typeof BRAIN_COPY_FORMAT_VERSION;
  readonly sourceBrainId: string;
  readonly migrationTag: string;
  readonly migrationCount: number;
  readonly digest: string;
}

export interface BrainCopyCatalogParts {
  readonly head: readonly BrainImportEntry[];
  readonly trailing: readonly BrainImportEntry[];
  readonly logs: readonly BrainCopyLogRef[];
  readonly files: readonly BrainCopyFileEntry[];
  readonly settings: readonly BrainCopySetting[];
}

export interface BrainCopyCatalog extends BrainCopyCatalogHeader, BrainCopyCatalogParts {}

export interface BrainCopyCatalogCursor {
  readonly segment: number;
  readonly offset: number;
}

export interface BrainCopyCatalogPage extends BrainCopyCatalogParts {
  readonly header: BrainCopyCatalogHeader | null;
  readonly next: BrainCopyCatalogCursor | null;
}

export interface BrainCopyLogPageRequest {
  readonly docId: string;
  readonly epoch: string;
  readonly fromSeq: number;
  readonly maxBytes: number;
  readonly maxRows?: number;
}

export const BRAIN_COPY_LOG_PAGE_MAX_ROWS = 2000;

function pageFull(request: BrainCopyLogPageRequest, rows: number, bytes: number): boolean {
  return (
    rows > 0 &&
    (bytes >= request.maxBytes || rows >= (request.maxRows ?? BRAIN_COPY_LOG_PAGE_MAX_ROWS))
  );
}

export interface BrainCopyLogPage {
  readonly rows: readonly BrainImportRow[];
  readonly nextSeq: number | null;
}

export type BrainCopySchemaState = 'current' | 'behind' | 'ahead';

const LIVE_DOCS = 'SELECT doc_id FROM docs WHERE deleted_at IS NULL';

type Row = Record<string, unknown>;

function bytesOf(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new BrainCopyRefusedError('archive-unreadable', 'A stored payload is not binary');
}

function digestCell(value: unknown): string {
  if (value instanceof Uint8Array || value instanceof ArrayBuffer)
    return `b:${createHash('sha256').update(bytesOf(value)).digest('hex')}`;
  if (typeof value === 'bigint') return String(value);
  return JSON.stringify(value ?? null);
}

export async function readBrainId(db: BrainQueryable): Promise<string> {
  const rows = (await db.query<{ brain_id: string }>('SELECT brain_id FROM brains')).rows;
  const only = rows[0];
  if (rows.length !== 1 || only === undefined)
    throw new BrainCopyRefusedError(
      'not-initialized',
      `The brain's storage holds ${rows.length} brain rows, not one`,
    );
  return only.brain_id;
}

export async function brainCopySchemaState(db: BrainQueryable): Promise<{
  readonly state: BrainCopySchemaState;
  readonly sourceTag: string;
  readonly sourceCount: number;
  readonly codeTag: string;
  readonly codeCount: number;
}> {
  const source = await readSourceMigrationTag(db);
  const code = currentMigrationTag();
  const state: BrainCopySchemaState =
    source.tag === code.tag ? 'current' : source.count > code.count ? 'ahead' : 'behind';
  return {
    state,
    sourceTag: source.tag,
    sourceCount: source.count,
    codeTag: code.tag,
    codeCount: code.count,
  };
}

async function requireCurrentSchema(db: BrainQueryable) {
  const schema = await brainCopySchemaState(db);
  if (schema.state === 'behind')
    throw new BrainCopyRefusedError(
      'source-schema-older',
      `The brain's storage is on schema ${schema.sourceCount} and this code is on ${schema.codeCount}. Open the brain normally so it migrates, then copy it; the copy never migrates a source`,
      { sourceCount: String(schema.sourceCount), codeCount: String(schema.codeCount) },
    );
  if (schema.state === 'ahead')
    throw new BrainCopyRefusedError(
      'source-schema-newer',
      `The brain's storage is on schema ${schema.sourceCount}, newer than this code (${schema.codeCount})`,
      { sourceCount: String(schema.sourceCount), codeCount: String(schema.codeCount) },
    );
  return schema;
}

interface DigestedTable {
  readonly table: string;
  readonly columns?: string;
  readonly where?: string;
  readonly rowsPerPage: number;
}

const DIGEST_METADATA_ROWS = 512;
const DIGEST_PAYLOAD_ROWS = 16;

const DIGESTED_TABLES: readonly DigestedTable[] = [
  { table: '__drizzle_migrations', columns: 'hash', rowsPerPage: DIGEST_METADATA_ROWS },
  { table: 'brains', rowsPerPage: DIGEST_METADATA_ROWS },
  { table: 'brain_settings', rowsPerPage: DIGEST_METADATA_ROWS },
  { table: 'principals', rowsPerPage: DIGEST_METADATA_ROWS },
  { table: 'folders', rowsPerPage: DIGEST_METADATA_ROWS },
  { table: 'directory_revisions', rowsPerPage: DIGEST_METADATA_ROWS },
  { table: 'docs', rowsPerPage: DIGEST_METADATA_ROWS },
  { table: 'symlinks', rowsPerPage: DIGEST_METADATA_ROWS },
  { table: 'catalog_events', rowsPerPage: DIGEST_METADATA_ROWS },
  { table: 'doc_updates', rowsPerPage: DIGEST_PAYLOAD_ROWS },
  { table: 'doc_update_chunks', rowsPerPage: DIGEST_PAYLOAD_ROWS },
  {
    table: 'doc_log_state',
    columns: 'doc_id, epoch, head_seq, truncated_through',
    rowsPerPage: DIGEST_METADATA_ROWS,
  },
  {
    table: 'doc_archive_objects',
    columns:
      'object_key, doc_id, epoch, kind, from_seq, through_seq, payload_type, fragment_index, fragment_offset, payload_total, sha256',
    where: `committed_at IS NOT NULL
      AND (kind = 'rows' OR (kind = 'fragment' AND payload_type = 'row'))
      AND EXISTS (
        SELECT 1 FROM doc_log_state
        WHERE doc_log_state.doc_id = doc_archive_objects.doc_id
          AND doc_log_state.epoch = doc_archive_objects.epoch
          AND doc_archive_objects.from_seq <= doc_log_state.truncated_through
      )`,
    rowsPerPage: DIGEST_METADATA_ROWS,
  },
  { table: 'comment_threads', rowsPerPage: DIGEST_METADATA_ROWS },
  { table: 'comment_messages', rowsPerPage: DIGEST_METADATA_ROWS },
  { table: 'skill_imports', rowsPerPage: DIGEST_METADATA_ROWS },
  { table: 'skill_baselines', rowsPerPage: DIGEST_METADATA_ROWS },
  { table: 'skill_baseline_chunks', rowsPerPage: DIGEST_PAYLOAD_ROWS },
  { table: 'assets', rowsPerPage: DIGEST_METADATA_ROWS },
  { table: 'asset_versions', rowsPerPage: DIGEST_METADATA_ROWS },
];

export interface BrainCopyPaging {
  readonly rowsPerPage?: number;
}

function digestLine(row: Row): string {
  return Object.keys(row)
    .filter((column) => column !== 'digest_rowid')
    .sort()
    .map((column) => `${column}=${digestCell(row[column])}`)
    .join('|');
}

export async function brainCopyDigest(
  db: BrainQueryable,
  paging: BrainCopyPaging = {},
): Promise<string> {
  const overall = createHash('sha256');
  for (const digested of DIGESTED_TABLES) {
    const limit = paging.rowsPerPage ?? digested.rowsPerPage;
    const where = digested.where === undefined ? '' : ` AND ${digested.where}`;
    const sql = `SELECT rowid AS digest_rowid, ${digested.columns ?? '*'} FROM ${digested.table}
      WHERE rowid > ?${where} ORDER BY rowid LIMIT ?`;
    const table = createHash('sha256');
    for (let after = 0; ; ) {
      const rows = (await db.query<Row>(sql, [after, limit])).rows;
      for (const row of rows) table.update(`${digestLine(row)}\n`);
      const last = rows.at(-1);
      if (last === undefined || rows.length < limit) break;
      after = Number(last.digest_rowid);
    }
    overall.update(`${digested.table}\n${table.digest('hex')}\n`);
  }
  return overall.digest('hex');
}

const CATALOG_METADATA_ROWS = 500;
const CATALOG_PAYLOAD_ROWS = 8;

type CatalogPart = keyof BrainCopyCatalogParts;

interface CatalogSegment {
  readonly part: CatalogPart;
  readonly rowsPerPage: number;
  read(db: BrainQueryable, limit: number, offset: number): Promise<unknown[]>;
}

function paged(sql: string): string {
  return `${sql} LIMIT ? OFFSET ?`;
}

function rowSegment(
  part: 'head' | 'trailing',
  query: BrainImportTableQuery,
  rowsPerPage = CATALOG_METADATA_ROWS,
): CatalogSegment {
  return {
    part,
    rowsPerPage,
    read: async (db, limit, offset) =>
      (await db.query<Row>(paged(query.sql), [limit, offset])).rows.map(
        (row): BrainImportEntry => ({ table: query.table, row: encodeImportRow(row) }),
      ),
  };
}

const LIVE_FOLDER_TREE = `WITH RECURSIVE tree(folder_id, depth) AS (
    SELECT folder_id, 0 FROM folders WHERE deleted_at IS NULL AND parent_folder_id IS NULL
    UNION ALL
    SELECT f.folder_id, tree.depth + 1 FROM folders f JOIN tree ON f.parent_folder_id = tree.folder_id
     WHERE f.deleted_at IS NULL
  )`;

const foldersParentFirst: CatalogSegment = {
  part: 'head',
  rowsPerPage: CATALOG_METADATA_ROWS,
  async read(db, limit, offset) {
    if (offset === 0) {
      const counts = (
        await db.query<{ reachable: number; live: number }>(
          `${LIVE_FOLDER_TREE} SELECT (SELECT COUNT(*) FROM tree) AS reachable,
             (SELECT COUNT(*) FROM folders WHERE deleted_at IS NULL) AS live`,
        )
      ).rows[0];
      if (Number(counts?.reachable ?? 0) !== Number(counts?.live ?? 0))
        throw new BrainCopyRefusedError(
          'orphaned-folder',
          'A live folder has no live parent, so the brain has no folder tree to copy',
        );
    }
    return (
      await db.query<Row>(
        `${LIVE_FOLDER_TREE} SELECT f.* FROM folders f JOIN tree ON tree.folder_id = f.folder_id
          ORDER BY tree.depth, f.folder_id LIMIT ? OFFSET ?`,
        [limit, offset],
      )
    ).rows.map((row): BrainImportEntry => ({ table: 'folders', row: encodeImportRow(row) }));
  },
};

function headQuery(table: BrainImportTable): BrainImportTableQuery {
  const query = BRAIN_IMPORT_HEAD_QUERIES.find((candidate) => candidate.table === table);
  if (query === undefined) throw new Error(`The import export has no query for ${table}`);
  return query;
}

const logRefs: CatalogSegment = {
  part: 'logs',
  rowsPerPage: CATALOG_METADATA_ROWS,
  async read(db, limit, offset) {
    const rows = (
      await db.query<{
        doc_id: string;
        epoch: string;
        head_seq: number | null;
        truncated_through: number;
        rows: number;
        bytes: number;
      }>(
        `SELECT k.doc_id, k.epoch,
                ${storedLogHeadSql('k.doc_id', 'k.epoch')} AS head_seq,
                COALESCE((SELECT truncated_through FROM doc_log_state s
                           WHERE s.doc_id = k.doc_id AND s.epoch = k.epoch), 0) AS truncated_through,
                (SELECT COUNT(*) FROM doc_updates u WHERE u.doc_id = k.doc_id AND u.epoch = k.epoch) AS rows,
                (SELECT COALESCE(SUM(total_bytes), 0) FROM doc_updates u
                  WHERE u.doc_id = k.doc_id AND u.epoch = k.epoch) AS bytes
           FROM (SELECT doc_id, epoch FROM doc_updates WHERE doc_id IN (${LIVE_DOCS})
                 UNION
                 SELECT doc_id, epoch FROM doc_log_state
                  WHERE doc_id IN (${LIVE_DOCS}) AND COALESCE(truncated_through, 0) > 0) k
          ORDER BY k.doc_id, k.epoch LIMIT ? OFFSET ?`,
        [limit, offset],
      )
    ).rows;
    return rows.map((row): BrainCopyLogRef => {
      const truncatedThrough = Number(row.truncated_through);
      const liveRows = Number(row.rows);
      return {
        docId: row.doc_id,
        epoch: row.epoch,
        headSeq: Math.max(liveRows > 0 ? Number(row.head_seq) : 0, truncatedThrough),
        truncatedThrough,
        liveRows,
        liveBytes: Number(row.bytes),
      };
    });
  },
};

export const BRAIN_COPY_LIVE_FILES = 'SELECT asset_id FROM assets WHERE deleted_at IS NULL';
const LIVE_SYMLINKS = 'SELECT symlink_id FROM symlinks WHERE deleted_at IS NULL';
const LIVE_FOLDERS = 'SELECT folder_id FROM folders WHERE deleted_at IS NULL';

export const BRAIN_COPY_FILE_EVENTS = `asset_id IN (${BRAIN_COPY_LIVE_FILES})
    AND (doc_id IS NULL OR doc_id IN (${LIVE_DOCS}))
    AND (folder_id IS NULL OR folder_id IN (${LIVE_FOLDERS}))
    AND (symlink_id IS NULL OR symlink_id IN (${LIVE_SYMLINKS}))`;

function fileSegment(table: BrainCopyFileTable, sql: string): CatalogSegment {
  return {
    part: 'files',
    rowsPerPage: CATALOG_METADATA_ROWS,
    read: async (db, limit, offset) =>
      (await db.query<Row>(paged(sql), [limit, offset])).rows.map(
        (row): BrainCopyFileEntry => ({ table, row: encodeImportRow(row) }),
      ),
  };
}

const fileSegments: readonly CatalogSegment[] = [
  fileSegment('assets', `SELECT * FROM assets WHERE deleted_at IS NULL ORDER BY asset_id`),
  fileSegment(
    'asset_versions',
    `SELECT * FROM asset_versions WHERE asset_id IN (${BRAIN_COPY_LIVE_FILES}) ORDER BY asset_id, seq`,
  ),
  fileSegment(
    'catalog_events',
    `SELECT * FROM catalog_events WHERE ${BRAIN_COPY_FILE_EVENTS} ORDER BY rowid`,
  ),
];

const brainSettings: CatalogSegment = {
  part: 'settings',
  rowsPerPage: CATALOG_METADATA_ROWS,
  read: async (db, limit, offset) =>
    (
      await db.query<{ name: string; value: string }>(
        'SELECT name, value FROM brain_settings ORDER BY name LIMIT ? OFFSET ?',
        [limit, offset],
      )
    ).rows.map((row): BrainCopySetting => ({ name: row.name, value: row.value })),
};

const CATALOG_SEGMENTS: readonly CatalogSegment[] = [
  rowSegment('head', headQuery('principals')),
  foldersParentFirst,
  rowSegment('head', headQuery('directory_revisions')),
  rowSegment('head', headQuery('docs')),
  rowSegment('head', headQuery('symlinks')),
  rowSegment('head', headQuery('catalog_events')),
  ...BRAIN_IMPORT_TRAILING_QUERIES.map((query) =>
    rowSegment(
      'trailing',
      query,
      query.table === 'skill_baseline_chunks' ? CATALOG_PAYLOAD_ROWS : CATALOG_METADATA_ROWS,
    ),
  ),
  logRefs,
  ...fileSegments,
  brainSettings,
];

function emptyParts(): {
  head: BrainImportEntry[];
  trailing: BrainImportEntry[];
  logs: BrainCopyLogRef[];
  files: BrainCopyFileEntry[];
  settings: BrainCopySetting[];
} {
  return { head: [], trailing: [], logs: [], files: [], settings: [] };
}

export async function readBrainCopyCatalogPage(
  db: BrainQueryable,
  cursor: BrainCopyCatalogCursor | null,
  paging: BrainCopyPaging = {},
): Promise<BrainCopyCatalogPage> {
  const schema = await requireCurrentSchema(db);
  const header: BrainCopyCatalogHeader | null =
    cursor === null
      ? {
          formatVersion: BRAIN_COPY_FORMAT_VERSION,
          sourceBrainId: await readBrainId(db),
          migrationTag: schema.sourceTag,
          migrationCount: schema.sourceCount,
          digest: await brainCopyDigest(db, paging),
        }
      : null;
  const at = cursor ?? { segment: 0, offset: 0 };
  const segment = CATALOG_SEGMENTS[at.segment];
  if (segment === undefined)
    throw new BrainCopyRefusedError('source-changed', 'The catalog cursor is past its end');
  const limit = paging.rowsPerPage ?? segment.rowsPerPage;
  const items = await segment.read(db, limit, at.offset);
  const parts = emptyParts();
  (parts[segment.part] as unknown[]).push(...items);
  const next =
    items.length === limit
      ? { segment: at.segment, offset: at.offset + items.length }
      : at.segment + 1 < CATALOG_SEGMENTS.length
        ? { segment: at.segment + 1, offset: 0 }
        : null;
  return { header, ...parts, next };
}

export async function readPagedBrainCopyCatalog(
  readPage: (cursor: BrainCopyCatalogCursor | null) => Promise<BrainCopyCatalogPage>,
): Promise<BrainCopyCatalog> {
  const first = await readPage(null);
  const header = first.header;
  if (header === null)
    throw new BrainCopyRefusedError('source-changed', 'The first catalog page has no header');
  const parts = emptyParts();
  for (let page: BrainCopyCatalogPage | null = first; page !== null; ) {
    parts.head.push(...page.head);
    parts.trailing.push(...page.trailing);
    parts.logs.push(...page.logs);
    parts.files.push(...page.files);
    parts.settings.push(...page.settings);
    page = page.next === null ? null : await readPage(page.next);
  }
  return { ...header, ...parts };
}

export async function readBrainCopyCatalog(
  db: BrainQueryable,
  paging: BrainCopyPaging = {},
): Promise<BrainCopyCatalog> {
  const catalog = await readPagedBrainCopyCatalog((cursor) =>
    readBrainCopyCatalogPage(db, cursor, paging),
  );
  if ((await brainCopyDigest(db, paging)) !== catalog.digest)
    throw new BrainCopyRefusedError(
      'source-changed',
      'The brain changed while its catalog was being read; try again when it is quiet',
    );
  return catalog;
}

interface ReceiptRow {
  readonly object_key: string;
  readonly kind: 'rows' | 'fragment';
  readonly from_seq: number;
  readonly through_seq: number;
  readonly payload_type: 'keyframe' | 'row' | null;
  readonly fragment_index: number | null;
  readonly fragment_offset: number | null;
  readonly payload_total: number | null;
  readonly sha256: string;
}

const RECEIPT_COLUMNS =
  'object_key, kind, from_seq, through_seq, payload_type, fragment_index, fragment_offset, payload_total, sha256';

function refOf(row: ReceiptRow): ArchivedObjectRef {
  return {
    key: row.object_key,
    kind: row.kind,
    from: Number(row.from_seq),
    through: Number(row.through_seq),
    payloadType: row.payload_type,
    fragmentIndex: row.fragment_index === null ? null : Number(row.fragment_index),
    fragmentOffset: row.fragment_offset === null ? null : Number(row.fragment_offset),
    payloadTotal: row.payload_total === null ? null : Number(row.payload_total),
    sha256: row.sha256,
  };
}

function archiveRefusal(docId: string, problem: string): BrainCopyRefusedError {
  return new BrainCopyRefusedError(
    'archive-unreadable',
    `Archived history of document ${docId} could not be read back: ${problem}`,
    { docId },
  );
}

async function rowFragments(
  db: BrainQueryable,
  docId: string,
  epoch: string,
  seq: number,
): Promise<ArchivedObjectRef[]> {
  const refs = (
    await db.query<ReceiptRow>(
      `SELECT ${RECEIPT_COLUMNS} FROM doc_archive_objects
        WHERE doc_id = ? AND epoch = ? AND kind = 'fragment' AND payload_type = 'row'
          AND committed_at IS NOT NULL AND from_seq = ?
        ORDER BY fragment_index`,
      [docId, epoch, seq],
    )
  ).rows.map(refOf);
  if (!refs.every((ref, index) => ref.fragmentIndex === index && ref.payloadTotal !== null))
    throw archiveRefusal(docId, `the fragments of row ${seq} are incomplete`);
  return refs;
}

const ARCHIVE_OBJECTS_PER_PAGE = 64;

async function archivedRows(
  db: BrainQueryable,
  archive: ArchiveReader,
  sourceBrainId: string,
  request: BrainCopyLogPageRequest & { readonly through: number },
): Promise<{ readonly rows: BrainImportRow[]; readonly nextSeq: number }> {
  const lineage = { docId: parseDocId(request.docId), epoch: request.epoch };
  const objects = (
    await db.query<ReceiptRow>(
      `SELECT ${RECEIPT_COLUMNS} FROM doc_archive_objects
        WHERE doc_id = ? AND epoch = ? AND kind = 'rows' AND committed_at IS NOT NULL
          AND through_seq >= ? AND from_seq <= ?
        ORDER BY from_seq, through_seq LIMIT ?`,
      [request.docId, request.epoch, request.fromSeq, request.through, ARCHIVE_OBJECTS_PER_PAGE],
    )
  ).rows.map(refOf) as ArchivedRowsObject[];
  const rows: BrainImportRow[] = [];
  let next = request.fromSeq;
  let bytes = 0;
  const deadline = archivedReadDeadline();
  for (const object of objects) {
    if (next > request.through || pageFull(request, rows.length, bytes)) break;
    if (object.through < next) continue;
    if (object.from > next)
      throw new BrainCopyRefusedError(
        'archive-gap',
        `Archived history of document ${request.docId} has no rows from seq ${next}`,
        { docId: request.docId, seq: String(next) },
      );
    const read = await readArchivedRows(archive, lineage, object, deadline);
    if (!read.ok) throw archiveRefusal(request.docId, JSON.stringify(read));
    for (const { record, payload } of read.rows) {
      if (record.seq < next) continue;
      if (record.seq > request.through) break;
      if (pageFull(request, rows.length, bytes)) break;
      if (record.seq !== next)
        throw new BrainCopyRefusedError(
          'archive-gap',
          `Archived history of document ${request.docId} skips from seq ${next} to ${record.seq}`,
          { docId: request.docId, seq: String(next) },
        );
      let full = payload;
      if (full === null) {
        const assembled = await assemblePayload(
          archive,
          lineage,
          await rowFragments(db, request.docId, request.epoch, record.seq),
          deadline,
        );
        if (!assembled.ok) throw archiveRefusal(request.docId, JSON.stringify(assembled));
        full = assembled.bytes;
      }
      if (full.byteLength !== record.payloadLength)
        throw archiveRefusal(request.docId, `row ${record.seq} has the wrong length`);
      rows.push({
        doc_id: request.docId,
        epoch: request.epoch,
        seq: record.seq,
        bytes0: encodeImportValue(full),
        total_bytes: full.byteLength,
        chunk_count: 1,
        session: record.session,
        brain_id: sourceBrainId,
        actor_timestamp: record.actorTimestamp,
        summary: record.summary,
        ...writerAttributionRow(record.attribution),
      });
      bytes += full.byteLength;
      next += 1;
    }
  }
  if (rows.length === 0 && next <= request.through)
    throw new BrainCopyRefusedError(
      'archive-gap',
      `Archived history of document ${request.docId} has no rows from seq ${next}`,
      { docId: request.docId, seq: String(next) },
    );
  return { rows, nextSeq: next };
}

export const BRAIN_COPY_LIVE_ROWS_PER_QUERY = 16;

async function joinedPayload(
  db: BrainQueryable,
  request: BrainCopyLogPageRequest,
  raw: Row,
): Promise<Uint8Array> {
  const seq = Number(raw.seq);
  const first = bytesOf(raw.bytes0);
  if (Number(raw.chunk_count) <= 1) return first;
  const joined = new Uint8Array(Number(raw.total_bytes));
  joined.set(first, 0);
  let offset = first.byteLength;
  for (let index = 1; index < Number(raw.chunk_count); index++) {
    const chunk = (
      await db.query<{ bytes: unknown }>(
        'SELECT bytes FROM doc_update_chunks WHERE doc_id = ? AND epoch = ? AND seq = ? AND chunk_index = ?',
        [request.docId, request.epoch, seq, index],
      )
    ).rows[0];
    if (chunk === undefined) throw archiveRefusal(request.docId, `row ${seq} is missing chunks`);
    const part = bytesOf(chunk.bytes);
    if (offset + part.byteLength > joined.byteLength)
      throw archiveRefusal(request.docId, `row ${seq} has the wrong length`);
    joined.set(part, offset);
    offset += part.byteLength;
  }
  if (offset !== joined.byteLength)
    throw archiveRefusal(request.docId, `row ${seq} has the wrong length`);
  return joined;
}

async function liveRows(
  db: BrainQueryable,
  request: BrainCopyLogPageRequest,
): Promise<{ readonly rows: BrainImportRow[]; readonly nextSeq: number | null }> {
  const rows: BrainImportRow[] = [];
  let bytes = 0;
  let from = request.fromSeq;
  for (;;) {
    const found = (
      await db.query<Row>(
        `SELECT ${DOCUMENT_UPDATE_COLUMNS} FROM doc_updates WHERE doc_id = ? AND epoch = ? AND seq >= ? ORDER BY seq LIMIT ?`,
        [request.docId, request.epoch, from, BRAIN_COPY_LIVE_ROWS_PER_QUERY],
      )
    ).rows;
    for (const raw of found) {
      const seq = Number(raw.seq);
      if (pageFull(request, rows.length, bytes)) return { rows, nextSeq: seq };
      const payload = await joinedPayload(db, request, raw);
      rows.push({
        ...encodeImportRow(raw),
        bytes0: encodeImportValue(payload),
        total_bytes: payload.byteLength,
        chunk_count: 1,
      });
      bytes += payload.byteLength;
      from = seq + 1;
    }
    if (found.length < BRAIN_COPY_LIVE_ROWS_PER_QUERY) return { rows, nextSeq: null };
  }
}

export async function readBrainCopyLogPage(
  db: BrainQueryable,
  archive: ArchiveReader,
  request: BrainCopyLogPageRequest,
): Promise<BrainCopyLogPage> {
  const sourceBrainId = await readBrainId(db);
  const truncated = Number(
    (
      await db.query<{ truncated_through: number | null }>(
        'SELECT truncated_through FROM doc_log_state WHERE doc_id = ? AND epoch = ?',
        [request.docId, request.epoch],
      )
    ).rows[0]?.truncated_through ?? 0,
  );
  if (request.fromSeq <= truncated) {
    const archived = await archivedRows(db, archive, sourceBrainId, {
      ...request,
      through: truncated,
    });
    return {
      rows: archived.rows,
      nextSeq: archived.nextSeq <= truncated ? archived.nextSeq : truncated + 1,
    };
  }
  return liveRows(db, request);
}

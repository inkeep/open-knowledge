import {
  type CATALOG_EVENT_OPERATIONS,
  IMPORT_FORMAT_VERSION,
  IMPORT_RECORD_KINDS,
  ImportBatchSchema,
  type ImportManifest,
  ImportManifestSchema,
  type ImportRecordKind,
  type ImportRecordOf,
} from '@inkeep/openknowledge-core/public-api/import-records';
import type { SYMLINK_TARGET_KINDS } from '@inkeep/openknowledge-core/schemas/api';
import { getTableColumns, getTableName } from 'drizzle-orm';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { z } from 'zod';
import {
  type CatalogEventOp,
  catalogEvents,
  commentMessages,
  commentThreads,
  directoryRevisions,
  docs,
  docUpdateChunks,
  docUpdates,
  folders,
  principals,
  ROOT_PARENT_SENTINEL,
  type SymlinkTargetKind,
  skillBaselineChunks,
  skillBaselines,
  skillImports,
  symlinks,
} from '../db/schema.ts';
import {
  BRAIN_IMPORT_FORMAT_VERSION,
  BRAIN_IMPORT_TABLES,
  type BrainImportBatch,
  BrainImportBatchSchema,
  type BrainImportCounts,
  type BrainImportManifest,
  BrainImportManifestSchema,
  type BrainImportRow,
  type BrainImportTable,
  type BrainImportValue,
} from './format.ts';

export type ImportWireValue = string | number | boolean | null;

const UNREPRESENTABLE = Symbol('unrepresentable');

export interface ValueCodec {
  readonly expects: string;
  readonly decode: (wire: ImportWireValue) => BrainImportValue;
  readonly encode: (stored: BrainImportValue) => ImportWireValue | typeof UNREPRESENTABLE;
}

const EARLIEST_TIME = Date.parse('0000-01-01T00:00:00.000Z');
const LATEST_TIME = Date.parse('9999-12-31T23:59:59.999Z');

function plain(wire: ImportWireValue): BrainImportValue {
  return typeof wire === 'boolean' ? Number(wire) : wire;
}

const sameValue: ValueCodec = {
  expects: 'text, a number or null',
  decode: plain,
  encode: (stored) => (typeof stored === 'object' && stored !== null ? UNREPRESENTABLE : stored),
};

export const timeValue: ValueCodec = {
  expects: 'whole milliseconds from the year 0000 through 9999',
  decode: (wire) => (typeof wire === 'string' ? Date.parse(wire) : plain(wire)),
  encode: (stored) => {
    if (stored === null) return null;
    if (
      typeof stored !== 'number' ||
      !Number.isSafeInteger(stored) ||
      stored < EARLIEST_TIME ||
      stored > LATEST_TIME
    )
      return UNREPRESENTABLE;
    return new Date(stored).toISOString();
  },
};

export const bytesValue: ValueCodec = {
  expects: 'bytes',
  decode: (wire) => (typeof wire === 'string' ? { b64: wire } : plain(wire)),
  encode: (stored) => {
    if (stored === null) return null;
    return typeof stored === 'object' ? stored.b64 : UNREPRESENTABLE;
  },
};

export const flagValue: ValueCodec = {
  expects: '0 or 1',
  decode: plain,
  encode: (stored) => (stored === 1 ? true : stored === 0 ? false : UNREPRESENTABLE),
};

const rootFolderKeyValue: ValueCodec = {
  expects: 'a folder ID or the brain root',
  decode: (wire) => (wire === null ? ROOT_PARENT_SENTINEL : plain(wire)),
  encode: (stored) =>
    stored === ROOT_PARENT_SENTINEL ? null : typeof stored === 'string' ? stored : UNREPRESENTABLE,
};

export const LINK_TARGET_KIND_OF_STORED = {
  page: 'document',
  file: 'asset',
  folder: 'folder',
  unknown: 'unknown',
} as const satisfies Record<SymlinkTargetKind, (typeof SYMLINK_TARGET_KINDS)[number]>;

export const CATALOG_EVENT_OPERATION_OF_STORED = {
  create: 'create',
  rename: 'rename',
  delete: 'delete',
  replace: 'replace',
  restore: 'restore',
} as const satisfies Record<CatalogEventOp, (typeof CATALOG_EVENT_OPERATIONS)[number]>;

function enumValue(wireOfStored: Readonly<Record<string, string>>): ValueCodec {
  const pairs = Object.entries(wireOfStored);
  const wireOf = new Map<BrainImportValue, string>(pairs);
  const storedOf = new Map<ImportWireValue, string>(pairs.map(([stored, wire]) => [wire, stored]));
  return {
    expects: `one of ${[...wireOf.keys()].join(', ')}`,
    decode: (wire) => storedOf.get(wire) ?? plain(wire),
    encode: (stored) => wireOf.get(stored) ?? UNREPRESENTABLE,
  };
}

export type ColumnRole<Field extends string = string> =
  | { readonly role: 'field'; readonly field: Field; readonly value: ValueCodec }
  | { readonly role: 'server-owned' }
  | { readonly role: 'not-imported' }
  | { readonly role: 'must-be-null' };

function field<const Field extends string>(name: Field, value: ValueCodec = sameValue) {
  return { role: 'field', field: name, value } as const satisfies ColumnRole<Field>;
}
const serverOwned = { role: 'server-owned' } as const satisfies ColumnRole<never>;
const notImported = { role: 'not-imported' } as const satisfies ColumnRole<never>;
const mustBeNull = { role: 'must-be-null' } as const satisfies ColumnRole<never>;

const WRITER_ATTRIBUTION = {
  principalId: field('principalId'),
  actorClientId: field('actorClientId'),
  actorConnectionType: field('actorConnectionType'),
  actorSessionId: field('actorSessionId'),
  actorSessionName: field('actorSessionName'),
} as const;

export interface ColumnMapping {
  readonly column: string;
  readonly role: ColumnRole;
}

export interface RecordStorage<K extends ImportRecordKind = ImportRecordKind> {
  readonly kind: K;
  readonly table: BrainImportTable;
  readonly columns: readonly ColumnMapping[];
}

type RolesOf<K extends ImportRecordKind, T extends SQLiteTable> = {
  readonly [Property in keyof T['_']['columns']]: ColumnRole<keyof ImportRecordOf<K> & string>;
};

function importTableOf(table: SQLiteTable): BrainImportTable {
  const name = getTableName(table);
  const found = BRAIN_IMPORT_TABLES.find((candidate) => candidate === name);
  if (found === undefined) throw new Error(`${name} is not a brain import table`);
  return found;
}

function recordStorage<K extends ImportRecordKind, T extends SQLiteTable>(
  kind: K,
  table: T,
  roles: RolesOf<K, T>,
): RecordStorage<K> {
  const columns: Readonly<Record<string, { readonly name: string }>> = getTableColumns(table);
  const roleOf: Readonly<Partial<Record<string, ColumnRole>>> = roles;
  for (const property of Object.keys(roleOf))
    if (!Object.hasOwn(columns, property))
      throw new Error(`${kind} gives ${property}, which is not a column, a role`);
  return {
    kind,
    table: importTableOf(table),
    columns: Object.entries(columns).map(([property, column]) => {
      const role = roleOf[property];
      if (role === undefined) throw new Error(`${kind} gives column ${column.name} no role`);
      return { column: column.name, role };
    }),
  };
}

const LIVE_ENTRY = {
  name: field('name'),
  nameFold: field('nameFold'),
  sortKey: field('sortKey', bytesValue),
  sortUnicodeKey: field('sortUnicodeKey', bytesValue),
  sortUpperRank: field('sortUpperRank'),
  sortLowerRank: field('sortLowerRank'),
  contentModifiedAt: field('contentModifiedAt', timeValue),
  deletedAt: mustBeNull,
  restorableUntil: notImported,
  createdAt: field('createdAt', timeValue),
  updatedAt: field('updatedAt', timeValue),
} as const;

export const IMPORT_RECORD_STORAGE = {
  principal: recordStorage('principal', principals, {
    principalId: field('id'),
    displayName: field('displayName'),
    displayEmail: notImported,
    source: notImported,
    createdAt: notImported,
  }),
  folder: recordStorage('folder', folders, {
    ...LIVE_ENTRY,
    folderId: field('id'),
    projectId: serverOwned,
    parentFolderId: field('parentFolderId'),
  }),
  directory_revision: recordStorage('directory_revision', directoryRevisions, {
    parentFolderKey: field('folderId', rootFolderKeyValue),
    revision: field('revision'),
    childCount: field('childCount'),
    updatedAt: field('updatedAt', timeValue),
  }),
  document: recordStorage('document', docs, {
    ...LIVE_ENTRY,
    docId: field('id'),
    projectId: serverOwned,
    parentFolderId: field('parentFolderId'),
    sortExtension: field('sortExtension'),
    currentEpoch: field('currentEpoch'),
    pathRevision: field('pathRevision'),
    executable: field('executable', flagValue),
  }),
  symlink: recordStorage('symlink', symlinks, {
    symlinkId: field('id'),
    projectId: serverOwned,
    parentFolderId: field('parentFolderId'),
    name: field('name'),
    nameFold: field('nameFold'),
    target: field('target'),
    targetKind: field('targetKind', enumValue(LINK_TARGET_KIND_OF_STORED)),
    deletedAt: mustBeNull,
    createdAt: field('createdAt', timeValue),
    updatedAt: field('updatedAt', timeValue),
  }),
  catalog_event: recordStorage('catalog_event', catalogEvents, {
    eventId: field('id'),
    projectId: serverOwned,
    docId: field('documentId'),
    folderId: field('folderId'),
    assetId: mustBeNull,
    symlinkId: field('symlinkId'),
    op: field('operation', enumValue(CATALOG_EVENT_OPERATION_OF_STORED)),
    fromName: field('fromName'),
    toName: field('toName'),
    session: field('session'),
    actorTimestamp: field('actedAt', timeValue),
    docLogSeq: field('documentSequence'),
    summary: field('summary'),
    createdAt: field('createdAt', timeValue),
    ...WRITER_ATTRIBUTION,
  }),
  document_update: recordStorage('document_update', docUpdates, {
    docId: field('documentId'),
    epoch: field('epoch'),
    seq: field('sequence'),
    bytes0: field('bytes', bytesValue),
    totalBytes: field('byteLength'),
    chunkCount: field('chunkCount'),
    session: field('session'),
    projectId: serverOwned,
    actorTimestamp: field('actedAt', timeValue),
    summary: field('summary'),
    ...WRITER_ATTRIBUTION,
  }),
  document_update_chunk: recordStorage('document_update_chunk', docUpdateChunks, {
    docId: field('documentId'),
    epoch: field('epoch'),
    seq: field('sequence'),
    chunkIndex: field('chunkIndex'),
    bytes: field('bytes', bytesValue),
  }),
  comment_thread: recordStorage('comment_thread', commentThreads, {
    threadId: field('id'),
    docId: field('documentId'),
    target: field('target'),
    visibility: field('visibility'),
    createdBy: field('createdBy'),
    status: field('status'),
    createdAt: field('createdAt', timeValue),
    updatedAt: field('updatedAt', timeValue),
    deletedAt: mustBeNull,
    deletedBy: mustBeNull,
    ...WRITER_ATTRIBUTION,
  }),
  comment_message: recordStorage('comment_message', commentMessages, {
    messageId: field('id'),
    threadId: field('threadId'),
    createdBy: field('createdBy'),
    body: field('body'),
    originalBodyHash: notImported,
    createdAt: field('createdAt', timeValue),
    updatedAt: field('updatedAt', timeValue),
    deletedAt: mustBeNull,
    deletedBy: mustBeNull,
    ...WRITER_ATTRIBUTION,
  }),
  skill_import: recordStorage('skill_import', skillImports, {
    projectId: serverOwned,
    skillName: field('name'),
    entryJson: field('lockEntry'),
    updatedAt: field('updatedAt', timeValue),
  }),
  skill_baseline: recordStorage('skill_baseline', skillBaselines, {
    captureId: field('id'),
    projectId: serverOwned,
    subjectKey: field('subjectKey'),
    path: field('path'),
    metadata: field('metadata'),
    bytes0: field('bytes', bytesValue),
    totalBytes: field('byteLength'),
    chunkCount: field('chunkCount'),
    createdBy: field('createdBy'),
    createdAt: field('createdAt', timeValue),
  }),
  skill_baseline_chunk: recordStorage('skill_baseline_chunk', skillBaselineChunks, {
    captureId: field('skillBaselineId'),
    chunkIndex: field('chunkIndex'),
    bytes: field('bytes', bytesValue),
  }),
} as const satisfies { readonly [K in ImportRecordKind]: RecordStorage<K> };

const STORAGE_BY_TABLE = new Map<BrainImportTable, RecordStorage>(
  IMPORT_RECORD_KINDS.map((kind) => [
    IMPORT_RECORD_STORAGE[kind].table,
    IMPORT_RECORD_STORAGE[kind],
  ]),
);

function storageOfTable(table: BrainImportTable): RecordStorage {
  const storage = STORAGE_BY_TABLE.get(table);
  if (storage === undefined) throw new Error(`No import record kind is stored in ${table}`);
  return storage;
}

export function recordKindOf(table: BrainImportTable): ImportRecordKind {
  return storageOfTable(table).kind;
}

export function recordFieldOf(table: BrainImportTable, column: string): string | undefined {
  const mapping = storageOfTable(table).columns.find((candidate) => candidate.column === column);
  return mapping?.role.role === 'field' ? mapping.role.field : undefined;
}

type WireRecord = Readonly<Record<string, ImportWireValue>>;

function decodeRecord(storage: RecordStorage, record: WireRecord): BrainImportRow {
  const row: BrainImportRow = {};
  for (const { column, role } of storage.columns) {
    if (role.role === 'field') row[column] = role.value.decode(record[role.field] ?? null);
  }
  return row;
}

interface EncodeIssues {
  readonly add: (path: readonly (string | number)[], message: string, input: unknown) => void;
}

function encodeRow(
  storage: RecordStorage,
  row: BrainImportRow,
  index: number,
  issues: EncodeIssues,
): Record<string, ImportWireValue> {
  const record: Record<string, ImportWireValue> = {};
  const columns = new Set(storage.columns.map((mapping) => mapping.column));
  for (const column of Object.keys(row))
    if (!columns.has(column))
      issues.add(['records', index], `A ${storage.kind} record has no field for ${column}`, row);
  for (const { column, role } of storage.columns) {
    const stored = row[column] ?? null;
    if (role.role === 'field') {
      const wire = role.value.encode(stored);
      if (wire === UNREPRESENTABLE)
        issues.add(
          ['records', index, role.field],
          `${role.field} holds ${JSON.stringify(stored)}, not ${role.value.expects}`,
          stored,
        );
      else record[role.field] = wire;
    } else if (role.role === 'must-be-null' && stored !== null)
      issues.add(
        ['records', index],
        `A ${storage.kind} record carries only live content, so ${column} must be empty`,
        stored,
      );
  }
  return record;
}

export const ImportBatchCodec = z.codec(ImportBatchSchema, BrainImportBatchSchema, {
  decode: (batch): BrainImportBatch => {
    const storage = IMPORT_RECORD_STORAGE[batch.kind];
    return {
      formatVersion: BRAIN_IMPORT_FORMAT_VERSION,
      table: storage.table,
      rows: batch.records.map((record: WireRecord) => decodeRecord(storage, record)),
    };
  },
  encode: (batch, context) => {
    const storage = storageOfTable(batch.table);
    let failed = false;
    const issues: EncodeIssues = {
      add: (path, message, input) => {
        failed = true;
        context.issues.push({ code: 'custom', path: [...path], message, input });
      },
    };
    const records = batch.rows.map((row, index) => encodeRow(storage, row, index, issues));
    if (failed) return z.NEVER;
    return { kind: storage.kind, records } as z.input<typeof ImportBatchSchema>;
  },
});

function countsByTable(counts: ImportManifest['counts']): BrainImportCounts {
  return Object.fromEntries(
    IMPORT_RECORD_KINDS.flatMap((kind) => {
      const count = counts[kind];
      return count === undefined ? [] : [[IMPORT_RECORD_STORAGE[kind].table, count]];
    }),
  );
}

function countsByKind(counts: BrainImportCounts): ImportManifest['counts'] {
  return Object.fromEntries(
    BRAIN_IMPORT_TABLES.flatMap((table) => {
      const count = counts[table];
      return count === undefined ? [] : [[recordKindOf(table), count]];
    }),
  );
}

export const ImportManifestCodec = z.codec(ImportManifestSchema, BrainImportManifestSchema, {
  decode: (manifest): BrainImportManifest => ({
    ...manifest,
    formatVersion: BRAIN_IMPORT_FORMAT_VERSION,
    counts: countsByTable(manifest.counts),
  }),
  encode: (manifest): ImportManifest => ({
    ...manifest,
    formatVersion: IMPORT_FORMAT_VERSION,
    counts: countsByKind(manifest.counts),
  }),
});

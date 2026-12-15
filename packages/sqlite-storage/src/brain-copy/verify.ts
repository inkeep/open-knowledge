import { createHash } from 'node:crypto';
import { LIFECYCLE_ROOT, LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core';
import * as Y from 'yjs';
import type { BrainImportEntry } from '../brain-import/export.ts';
import {
  type BrainImportRow,
  type BrainImportTable,
  decodeImportValue,
  encodeImportValue,
} from '../brain-import/format.ts';
import {
  BRAIN_COPY_FILE_KEYS,
  type BrainCopyFileContent,
  type BrainCopyFileTable,
} from './files.ts';
import type { BrainCopyCatalog } from './source.ts';
import type { BrainCopyPlan, BrainCopySourceLog } from './transform.ts';

export interface BrainCopyDestinationRead {
  readonly catalog: BrainCopyCatalog;
  readonly logs: readonly BrainCopySourceLog[];
}

export interface BrainCopyStoredFile {
  readonly sha256: string;
  readonly byteLength: number;
  readonly partsSha256: string | null;
}

export function storedFileMatches(
  stored: BrainCopyStoredFile,
  record: Pick<BrainCopyFileContent, 'byteLength' | 'digestKind' | 'sha256'>,
): boolean {
  const digest = record.digestKind === 'sha256' ? stored.sha256 : stored.partsSha256;
  return stored.byteLength === record.byteLength && digest === record.sha256;
}

export interface BrainCopyVerifyInput {
  readonly plan: BrainCopyPlan;
  readonly sourceLogs: readonly BrainCopySourceLog[];
  readonly sourceDigestNow: string;
  readonly destination: BrainCopyDestinationRead;
  readonly storedFiles: ReadonlyMap<string, BrainCopyStoredFile | null>;
  readonly threadIdsIn: (updates: readonly Uint8Array[]) => readonly string[];
}

export interface BrainCopyVerification {
  readonly ok: boolean;
  readonly differences: readonly string[];
  readonly checked: Readonly<Record<string, number>>;
}

type VerifiedTable = BrainImportTable | BrainCopyFileTable;

interface VerifiedEntry {
  readonly table: VerifiedTable;
  readonly row: BrainImportRow;
}

const KEYS: Readonly<Record<VerifiedTable, readonly string[]>> = {
  ...BRAIN_COPY_FILE_KEYS,
  principals: ['principal_id'],
  folders: ['folder_id'],
  directory_revisions: ['parent_folder_key'],
  docs: ['doc_id'],
  symlinks: ['symlink_id'],
  doc_updates: ['doc_id', 'epoch', 'seq'],
  doc_update_chunks: ['doc_id', 'epoch', 'seq', 'chunk_index'],
  comment_threads: ['thread_id'],
  comment_messages: ['message_id'],
  skill_imports: ['skill_name'],
  skill_baselines: ['capture_id'],
  skill_baseline_chunks: ['capture_id', 'chunk_index'],
};

const IGNORED: Readonly<Partial<Record<VerifiedTable, ReadonlySet<string>>>> = {
  directory_revisions: new Set(['revision', 'updated_at']),
};

function ignoredColumns(table: VerifiedTable): ReadonlySet<string> {
  return IGNORED[table] ?? new Set<string>();
}

const MAX_DIFFERENCES = 200;

const NAMED_KEY_TABLES: ReadonlySet<VerifiedTable> = new Set(['skill_imports']);

function keyOf(table: VerifiedTable, row: BrainImportRow): string {
  return KEYS[table].map((column) => JSON.stringify(row[column] ?? null)).join('|');
}

function shownKey(table: VerifiedTable, key: string): string {
  if (!NAMED_KEY_TABLES.has(table)) return key;
  return `#${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
}

function cell(value: BrainImportRow[string] | undefined): string {
  if (value !== null && typeof value === 'object')
    return `b:${createHash('sha256')
      .update(decodeImportValue(value) as Uint8Array)
      .digest('hex')}`;
  return JSON.stringify(value ?? null);
}

function logicalEntries(entries: readonly BrainImportEntry[]): VerifiedEntry[] {
  const out: VerifiedEntry[] = [];
  const updates = new Map<string, { row: BrainImportRow; parts: Uint8Array[] }>();
  for (const entry of entries) {
    if (entry.table === 'doc_updates') {
      const parts = [decodeImportValue(entry.row.bytes0 ?? null) as Uint8Array];
      const row = { ...entry.row };
      updates.set(keyOf('doc_updates', row), { row, parts });
      out.push({ table: 'doc_updates', row });
      continue;
    }
    if (entry.table === 'doc_update_chunks') {
      const parent = updates.get(keyOf('doc_updates', entry.row));
      if (parent === undefined) {
        out.push(entry);
        continue;
      }
      parent.parts.push(decodeImportValue(entry.row.bytes ?? null) as Uint8Array);
      continue;
    }
    out.push(entry);
  }
  for (const { row, parts } of updates.values()) {
    const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
    let offset = 0;
    for (const part of parts) {
      joined.set(part, offset);
      offset += part.byteLength;
    }
    row.bytes0 = encodeImportValue(joined);
    row.total_bytes = joined.byteLength;
    row.chunk_count = 1;
  }
  return out;
}

function indexed(entries: readonly VerifiedEntry[]) {
  const tables = new Map<VerifiedTable, Map<string, BrainImportRow>>();
  for (const { table, row } of entries) {
    let rows = tables.get(table);
    if (rows === undefined) {
      rows = new Map();
      tables.set(table, rows);
    }
    rows.set(keyOf(table, row), row);
  }
  return tables;
}

function replayed(payloads: readonly Uint8Array[]): {
  readonly text: string;
  readonly lineageDocId: unknown;
} {
  const doc = new Y.Doc();
  try {
    for (const payload of payloads) Y.applyUpdate(doc, payload);
    return {
      text: doc.getText('source').toString(),
      lineageDocId: doc.getMap(LIFECYCLE_ROOT).get(LINEAGE_DOC_ID_KEY),
    };
  } finally {
    doc.destroy();
  }
}

function payloadsOf(log: BrainCopySourceLog): Uint8Array[] {
  return log.rows.map((row) => decodeImportValue(row.bytes0 ?? null) as Uint8Array);
}

export function verifyBrainCopy(input: BrainCopyVerifyInput): BrainCopyVerification {
  const { plan, destination } = input;
  const differences: string[] = [];
  const differ = (message: string) => {
    if (differences.length < MAX_DIFFERENCES) differences.push(message);
  };
  const checked: Record<string, number> = {};
  const tally = (name: string) => {
    checked[name] = (checked[name] ?? 0) + 1;
  };
  if (destination.catalog.sourceBrainId !== plan.destinationBrainId)
    differ(
      `the destination holds brain ${destination.catalog.sourceBrainId}, not ${plan.destinationBrainId}`,
    );
  if (input.sourceDigestNow !== plan.sourceDigest)
    differ(
      'the source brain changed after this copy was planned, so the sealed copy holds an earlier state of the source, not its current one',
    );

  const expected = indexed([
    ...logicalEntries(
      plan.batches.flatMap((batch) => batch.rows.map((row) => ({ table: batch.table, row }))),
    ),
    ...plan.files,
  ]);
  const actual = indexed([
    ...destination.catalog.head,
    ...destination.logs.flatMap((log) =>
      log.rows.map((row) => ({ table: 'doc_updates' as const, row })),
    ),
    ...destination.catalog.trailing,
    ...destination.catalog.files,
  ]);
  for (const [table, rows] of expected) {
    const found = actual.get(table) ?? new Map<string, BrainImportRow>();
    for (const [key, row] of rows) {
      const ignored = ignoredColumns(table);
      const copy = found.get(key);
      if (copy === undefined) {
        differ(`${table} ${shownKey(table, key)} is missing from the copy`);
        continue;
      }
      tally(table);
      if (table === 'principals') continue;
      for (const column of new Set([...Object.keys(row), ...Object.keys(copy)])) {
        if (ignored.has(column)) continue;
        if (cell(row[column]) !== cell(copy[column]))
          differ(`${table} ${shownKey(table, key)} differs in ${column}`);
      }
    }
    if (table === 'principals') continue;
    for (const key of found.keys())
      if (!rows.has(key))
        differ(`${table} ${shownKey(table, key)} is in the copy but not in the source`);
  }
  for (const [table, rows] of actual)
    if (!expected.has(table) && table !== 'principals')
      for (const key of rows.keys())
        differ(`${table} ${shownKey(table, key)} is in the copy but not in the source`);

  const destinationLogs = new Map(
    destination.logs.map((log) => [`${log.ref.docId}\u0000${log.ref.epoch}`, log]),
  );
  const oldThreads = new Set(plan.threadIds.keys());
  const copiedThreads = new Set<string>();
  for (const { table, row } of destination.catalog.trailing)
    if (table === 'comment_threads' && typeof row.thread_id === 'string')
      copiedThreads.add(row.thread_id);
  for (const source of input.sourceLogs) {
    const docId = plan.ids.get(`document:${source.ref.docId}`) ?? source.ref.docId;
    const key = `${docId}\u0000${source.ref.epoch}`;
    const copy = destinationLogs.get(key);
    if (copy === undefined) {
      differ(`the history of document ${docId} is missing from the copy`);
      continue;
    }
    copy.rows.forEach((row, index) => {
      if (row.seq !== index + 1)
        differ(`the history of document ${docId} does not run from seq 1 without gaps`);
    });
    const copyPayloads = payloadsOf(copy);
    tally('texts');
    const copied = replayed(copyPayloads);
    if (copied.text !== replayed(payloadsOf(source)).text)
      differ(`document ${docId} reads differently at seq ${copy.rows.length}`);
    if (typeof copied.lineageDocId === 'string' && copied.lineageDocId !== docId)
      differ(`document ${docId} still carries the lineage of document ${copied.lineageDocId}`);
    for (const threadId of input.threadIdsIn(copyPayloads)) {
      tally('marks');
      if (oldThreads.has(threadId))
        differ(`document ${docId} still anchors the old thread id ${threadId}`);
      else if (plan.deletedThreadIds.has(threadId)) tally('deletedThreadMarks');
      else if (!copiedThreads.has(threadId))
        differ(`document ${docId} anchors ${threadId}, which is not a thread in the copy`);
    }
  }

  for (const object of plan.objects) {
    const stored = input.storedFiles.get(object.leaf) ?? null;
    if (stored === null) {
      differ(`the bytes stored as ${object.leaf} are not in the copy's storage`);
      continue;
    }
    tally('storedObjects');
    if (!storedFileMatches(stored, object))
      differ(
        `the bytes stored as ${object.leaf} differ in the copy's storage from what the source records`,
      );
  }

  const copiedSettings = new Map(
    destination.catalog.settings.map((setting) => [setting.name, setting.value]),
  );
  for (const setting of plan.settings) {
    const copy = copiedSettings.get(setting.name);
    if (copy === undefined) differ(`the brain setting ${setting.name} is missing from the copy`);
    else {
      tally('settings');
      if (copy !== setting.value) differ(`the brain setting ${setting.name} differs in the copy`);
    }
  }
  for (const name of copiedSettings.keys())
    if (!plan.settings.some((setting) => setting.name === name))
      differ(`the brain setting ${name} is in the copy but not in the source`);

  return { ok: differences.length === 0, differences, checked };
}

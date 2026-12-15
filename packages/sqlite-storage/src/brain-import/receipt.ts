import { createHash } from 'node:crypto';
import { documentSourceBytes } from '@inkeep/openknowledge-core/cloud-constants';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import * as Y from 'yjs';
import type { BrainTransaction } from '../db/contract.ts';
import {
  WRITER_ATTRIBUTION_COLUMNS,
  WRITER_ATTRIBUTION_SQL_COLUMNS,
  type WriterAttributionRow,
} from '../db/writer-attribution.ts';
import { readBinaryPayload } from '../persistence/payloads.ts';
import { replayDocStateInTransaction } from '../persistence/replay.ts';
import { writeImportedHeadKeyframes } from './apply.ts';
import { refuseImportedPageOverLimits } from './document-plan.ts';
import { BRAIN_IMPORT_FORMAT_VERSION } from './format.ts';

export interface BrainImportReceipt {
  readonly formatVersion: typeof BRAIN_IMPORT_FORMAT_VERSION;
  readonly digest: string;
  readonly counts: {
    readonly folders: number;
    readonly docs: number;
    readonly symlinks: number;
    readonly updates: number;
    readonly events: number;
    readonly threads: number;
    readonly messages: number;
  };
  readonly documents: readonly { readonly documentId: string; readonly digest: string }[];
}

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function field(value: unknown): string {
  if (value === null || value === undefined) return '∅';
  if (value instanceof Uint8Array) return `b:${sha256(value)}`;
  return JSON.stringify(value);
}

function attributionCells(
  row: Readonly<Partial<Record<(typeof WRITER_ATTRIBUTION_COLUMNS)[number], unknown>>>,
): unknown[] {
  return WRITER_ATTRIBUTION_COLUMNS.map((column) => row[column] ?? null);
}

function line(tag: string, values: readonly unknown[]): string {
  return [tag, ...values.map(field)].join('|');
}

export type OversizedPages = 'refuse' | 'carry';

export interface PreparedDocumentReceipt {
  readonly documentId: string;
  readonly digest: string;
  readonly updates: number;
  readonly sourceBytes: number;
}

export interface BrainImportReceiptOptions {
  readonly onPageBytes?: (bytes: number) => void;
  readonly oversizedPages?: OversizedPages;
  readonly prepared?: ReadonlyMap<string, PreparedDocumentReceipt>;
}

interface ReceiptDocumentRow {
  readonly doc_id: string;
  readonly parent_folder_id: string | null;
  readonly name: string;
  readonly current_epoch: string;
}

const DOCUMENT_COLUMNS = 'doc_id, parent_folder_id, name, current_epoch';

function folderPaths(tx: BrainTransaction) {
  const folderRows = tx.query<{ folder_id: string; parent_folder_id: string | null; name: string }>(
    'SELECT folder_id, parent_folder_id, name FROM folders WHERE deleted_at IS NULL ORDER BY folder_id',
  ).rows;
  const folders = new Map(folderRows.map((row) => [row.folder_id, row]));
  const folderPath = (folderId: string | null): string => {
    const names: string[] = [];
    for (
      let folder = folderId === null ? undefined : folders.get(folderId);
      folder !== undefined && names.length <= folders.size;
      folder = folder.parent_folder_id === null ? undefined : folders.get(folder.parent_folder_id)
    )
      names.unshift(folder.name);
    return names.map((name) => `${name}/`).join('');
  };
  return { folderRows, folderPath };
}

function documentReceipt(
  tx: BrainTransaction,
  doc: ReceiptDocumentRow,
  refuseOversizedAt?: (doc: ReceiptDocumentRow) => string,
): PreparedDocumentReceipt {
  const perDoc = createHash('sha256');
  perDoc.update(`${line('D', [doc.doc_id, doc.parent_folder_id, doc.name, doc.current_epoch])}\n`);
  const updateRows = tx.query<
    WriterAttributionRow & {
      epoch: string;
      seq: number;
      session: string;
      actor_timestamp: number;
      summary: string | null;
    }
  >(
    `SELECT epoch, seq, session, actor_timestamp, summary, ${WRITER_ATTRIBUTION_SQL_COLUMNS}
       FROM doc_updates WHERE doc_id = ? ORDER BY epoch, seq`,
    [doc.doc_id],
  ).rows;
  for (const update of updateRows) {
    const bytes = readBinaryPayload(tx, 'update', {
      docId: doc.doc_id,
      epoch: update.epoch,
      seq: update.seq,
    });
    perDoc.update(
      `${line('U', [update.epoch, update.seq, sha256(bytes), update.session, update.actor_timestamp, update.summary, ...attributionCells(update)])}\n`,
    );
  }
  const ydoc = new Y.Doc();
  try {
    replayDocStateInTransaction(tx, ydoc, parseDocId(doc.doc_id), doc.current_epoch);
    const source = ydoc.getText('source').toString();
    if (refuseOversizedAt !== undefined)
      refuseImportedPageOverLimits(refuseOversizedAt(doc), ydoc, source);
    perDoc.update(`${line('X', [sha256(source)])}\n`);
    return {
      documentId: doc.doc_id,
      digest: perDoc.digest('hex'),
      updates: updateRows.length,
      sourceBytes: documentSourceBytes(source),
    };
  } finally {
    ydoc.destroy();
  }
}

export interface DocumentReceiptPreparation {
  readonly documents: readonly PreparedDocumentReceipt[];
  readonly through: string | null;
  readonly done: boolean;
}

export function prepareDocumentReceipts(
  tx: BrainTransaction,
  options: {
    readonly after: string;
    readonly maxBytes: number;
    readonly maxDocuments: number;
    readonly chargeGrowth?: (bytes: number) => void;
  },
): DocumentReceiptPreparation {
  const candidates = tx.query<ReceiptDocumentRow>(
    `SELECT ${DOCUMENT_COLUMNS} FROM docs WHERE deleted_at IS NULL AND doc_id > ? ORDER BY doc_id LIMIT ?`,
    [options.after, options.maxDocuments],
  ).rows;
  const docs: ReceiptDocumentRow[] = [];
  let bytes = 0;
  for (const candidate of candidates) {
    const history = Number(
      tx.query<{ bytes: number }>(
        'SELECT COALESCE(SUM(total_bytes), 0) AS bytes FROM doc_updates WHERE doc_id = ?',
        [candidate.doc_id],
      ).rows[0].bytes,
    );
    if (docs.length > 0 && bytes + history > options.maxBytes) break;
    bytes += history;
    docs.push(candidate);
  }
  const last = docs.at(-1);
  if (last === undefined) return { documents: [], through: null, done: true };
  const through = last.doc_id;
  writeImportedHeadKeyframes(tx, options.chargeGrowth, { after: options.after, through });
  const documents = docs.map((doc) => documentReceipt(tx, doc));
  const remaining = tx.query<{ doc_id: string }>(
    'SELECT doc_id FROM docs WHERE deleted_at IS NULL AND doc_id > ? ORDER BY doc_id LIMIT 1',
    [through],
  ).rows;
  return { documents, through, done: remaining.length === 0 };
}

export function computeBrainImportReceipt(
  tx: BrainTransaction,
  options: BrainImportReceiptOptions = {},
): BrainImportReceipt {
  const oversizedPages = options.oversizedPages ?? 'refuse';
  const overall = createHash('sha256');
  const { folderRows, folderPath } = folderPaths(tx);
  for (const row of folderRows)
    overall.update(`${line('F', [row.folder_id, row.parent_folder_id, row.name])}\n`);

  const docRows = tx.query<ReceiptDocumentRow>(
    `SELECT ${DOCUMENT_COLUMNS} FROM docs WHERE deleted_at IS NULL ORDER BY doc_id`,
  ).rows;
  const documents: { documentId: string; digest: string }[] = [];
  let updates = 0;
  const refuseOversizedAt =
    oversizedPages === 'refuse'
      ? (doc: ReceiptDocumentRow) => `${folderPath(doc.parent_folder_id)}${doc.name}`
      : undefined;
  for (const doc of docRows) {
    const receipt =
      options.prepared?.get(doc.doc_id) ?? documentReceipt(tx, doc, refuseOversizedAt);
    options.onPageBytes?.(receipt.sourceBytes);
    updates += receipt.updates;
    documents.push({ documentId: doc.doc_id, digest: receipt.digest });
    overall.update(`${line('d', [doc.doc_id, receipt.digest])}\n`);
  }

  const symlinkRows = tx.query<Record<string, unknown>>(
    'SELECT symlink_id, parent_folder_id, name, target, target_kind FROM symlinks WHERE deleted_at IS NULL ORDER BY symlink_id',
  ).rows;
  for (const link of symlinkRows)
    overall.update(
      `${line('L', [link.symlink_id, link.parent_folder_id, link.name, link.target, link.target_kind])}\n`,
    );

  const eventRows = tx.query<Record<string, unknown>>(
    `SELECT event_id, doc_id, folder_id, symlink_id, op, from_name, to_name, session, actor_timestamp, summary,
            ${WRITER_ATTRIBUTION_SQL_COLUMNS}
       FROM catalog_events WHERE asset_id IS NULL ORDER BY event_id`,
  ).rows;
  for (const event of eventRows)
    overall.update(
      `${line('E', [event.event_id, event.doc_id, event.folder_id, event.symlink_id, event.op, event.from_name, event.to_name, event.session, event.actor_timestamp, event.summary, ...attributionCells(event)])}\n`,
    );

  const threadRows = tx.query<Record<string, unknown>>(
    `SELECT thread_id, doc_id, target, visibility, created_by, status, created_at, updated_at, ${WRITER_ATTRIBUTION_SQL_COLUMNS}
       FROM comment_threads WHERE deleted_at IS NULL ORDER BY thread_id`,
  ).rows;
  for (const thread of threadRows)
    overall.update(
      `${line('T', [thread.thread_id, thread.doc_id, thread.target, thread.visibility, thread.created_by, thread.status, thread.created_at, thread.updated_at, ...attributionCells(thread)])}\n`,
    );

  const messageRows = tx.query<
    WriterAttributionRow & {
      message_id: string;
      thread_id: string;
      created_by: string;
      body: string;
      created_at: number;
      updated_at: number | null;
    }
  >(
    `SELECT message_id, thread_id, created_by, body, created_at, updated_at, ${WRITER_ATTRIBUTION_SQL_COLUMNS}
       FROM comment_messages WHERE deleted_at IS NULL
        AND thread_id IN (SELECT thread_id FROM comment_threads WHERE deleted_at IS NULL) ORDER BY message_id`,
  ).rows;
  for (const message of messageRows)
    overall.update(
      `${line('M', [message.message_id, message.thread_id, message.created_by, sha256(message.body), message.created_at, message.updated_at, ...attributionCells(message)])}\n`,
    );

  return {
    formatVersion: BRAIN_IMPORT_FORMAT_VERSION,
    digest: overall.digest('hex'),
    counts: {
      folders: folderRows.length,
      docs: docRows.length,
      symlinks: symlinkRows.length,
      updates,
      events: eventRows.length,
      threads: threadRows.length,
      messages: messageRows.length,
    },
    documents,
  };
}

export function diffBrainImportReceipts(
  expected: BrainImportReceipt,
  actual: BrainImportReceipt,
): readonly string[] {
  if (expected.digest === actual.digest) return [];
  const differences: string[] = [];
  for (const key of Object.keys(expected.counts) as (keyof BrainImportReceipt['counts'])[])
    if (expected.counts[key] !== actual.counts[key])
      differences.push(`${key}: expected ${expected.counts[key]}, got ${actual.counts[key]}`);
  const actualDocs = new Map(actual.documents.map((doc) => [doc.documentId, doc.digest]));
  for (const doc of expected.documents) {
    const digest = actualDocs.get(doc.documentId);
    if (digest === undefined) differences.push(`document ${doc.documentId} is missing`);
    else if (digest !== doc.digest) differences.push(`document ${doc.documentId} differs`);
  }
  if (differences.length === 0) differences.push('catalog, comments or folders differ');
  return differences;
}

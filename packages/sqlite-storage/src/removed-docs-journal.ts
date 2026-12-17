import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core';
import {
  getLogger,
  RecentlyRemovedDocs,
  type RemovalEntry,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainDb, BrainTransaction } from './db/contract.ts';

const log = getLogger('sqlite-storage:removed-docs');

const DEFAULT_CAPACITY = 10_000;

const UPSERT = `INSERT INTO removed_docs_journal (brain_id, doc_name, kind, new_doc_name, added_at)
VALUES (?, ?, ?, ?, ?)
ON CONFLICT(brain_id, doc_name) DO UPDATE SET
  kind = excluded.kind, new_doc_name = excluded.new_doc_name, added_at = excluded.added_at`;

interface JournalRow {
  readonly doc_name: string;
  readonly kind: 'deleted' | 'renamed';
  readonly new_doc_name: string | null;
  readonly added_at: number;
}

type RecordRemoval = (path: DocumentPath, entry: RemovalEntry | undefined) => void;

class JournaledRemovedDocs extends RecentlyRemovedDocs {
  readonly #record: RecordRemoval;

  constructor(capacity: number, record: RecordRemoval) {
    super(capacity, { onEviction: (path) => record(path, undefined) });
    this.#record = record;
  }

  override setDeleted(path: DocumentPath): void {
    super.setDeleted(path);
    this.#record(path, this.peek(path));
  }

  override setRenamed(fromPath: DocumentPath, toPath: DocumentPath): void {
    super.setRenamed(fromPath, toPath);
    this.#record(fromPath, this.peek(fromPath));
  }

  override delete(path: DocumentPath): void {
    if (!this.has(path)) return;
    super.delete(path);
    this.#record(path, undefined);
  }
}

export interface RemovedDocsJournalOptions {
  readonly isNamed: (path: DocumentPath) => boolean;
  readonly capacity?: number;
}

export async function openRemovedDocsJournal(
  db: BrainDb,
  brainId: string,
  { isNamed, capacity = DEFAULT_CAPACITY }: RemovedDocsJournalOptions,
): Promise<RecentlyRemovedDocs> {
  let unsaved = false;
  const upsert = (tx: BrainTransaction, path: DocumentPath, entry: RemovalEntry) =>
    tx.query(UPSERT, [
      brainId,
      path,
      entry.kind,
      entry.kind === 'renamed' ? entry.newDocumentPath : null,
      entry.addedAt,
    ]);
  const record: RecordRemoval = (path, entry) => {
    const failed = (error: unknown) => {
      unsaved = true;
      log.warn(
        { err: error, brainId, path, kind: entry?.kind ?? 'forgotten' },
        'Failed to persist a removed-page entry; the next change rewrites the journal',
      );
    };
    const save = (tx: BrainTransaction): boolean => {
      if (!unsaved) {
        if (entry === undefined)
          tx.query('DELETE FROM removed_docs_journal WHERE brain_id = ? AND doc_name = ?', [
            brainId,
            path,
          ]);
        else upsert(tx, path, entry);
        return false;
      }
      tx.query('DELETE FROM removed_docs_journal WHERE brain_id = ?', [brainId]);
      for (const [name, current] of removed.entries()) upsert(tx, name, current);
      return true;
    };
    const saved = (rewrote: boolean) => {
      if (rewrote) unsaved = false;
    };
    try {
      if (db.outputGateTransaction) saved(db.outputGateTransaction(save));
      else void db.transaction(save).then(saved, failed);
    } catch (error) {
      failed(error);
    }
  };
  const removed = new JournaledRemovedDocs(capacity, record);
  const rows = await db.transaction(
    (tx) =>
      tx.query<JournalRow>(
        'SELECT doc_name, kind, new_doc_name, added_at FROM removed_docs_journal WHERE brain_id = ? ORDER BY added_at, doc_name',
        [brainId],
      ).rows,
  );
  for (const row of rows) {
    const path = storedDocumentPath(row.doc_name);
    if (isNamed(path)) continue;
    removed.restore(
      path,
      row.kind === 'renamed' && row.new_doc_name !== null
        ? {
            kind: 'renamed',
            newDocumentPath: storedDocumentPath(row.new_doc_name),
            addedAt: row.added_at,
          }
        : { kind: 'deleted', addedAt: row.added_at },
    );
  }
  return removed;
}

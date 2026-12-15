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

type RecordRemoval = (docName: string, entry: RemovalEntry | undefined) => void;

class JournaledRemovedDocs extends RecentlyRemovedDocs {
  readonly #record: RecordRemoval;

  constructor(capacity: number, record: RecordRemoval) {
    super(capacity, { onEviction: (docName) => record(docName, undefined) });
    this.#record = record;
  }

  override setDeleted(docName: string): void {
    super.setDeleted(docName);
    this.#record(docName, this.peek(docName));
  }

  override setRenamed(oldDocName: string, newDocName: string): void {
    super.setRenamed(oldDocName, newDocName);
    this.#record(oldDocName, this.peek(oldDocName));
  }

  override delete(docName: string): void {
    if (!this.has(docName)) return;
    super.delete(docName);
    this.#record(docName, undefined);
  }
}

export interface RemovedDocsJournalOptions {
  readonly isNamed: (docName: string) => boolean;
  readonly capacity?: number;
}

export async function openRemovedDocsJournal(
  db: BrainDb,
  brainId: string,
  { isNamed, capacity = DEFAULT_CAPACITY }: RemovedDocsJournalOptions,
): Promise<RecentlyRemovedDocs> {
  let unsaved = false;
  const upsert = (tx: BrainTransaction, docName: string, entry: RemovalEntry) =>
    tx.query(UPSERT, [
      brainId,
      docName,
      entry.kind,
      entry.kind === 'renamed' ? entry.newDocName : null,
      entry.addedAt,
    ]);
  const record: RecordRemoval = (docName, entry) => {
    const failed = (error: unknown) => {
      unsaved = true;
      log.warn(
        { err: error, brainId, docName, kind: entry?.kind ?? 'forgotten' },
        'Failed to persist a removed-page entry; the next change rewrites the journal',
      );
    };
    const save = (tx: BrainTransaction): boolean => {
      if (!unsaved) {
        if (entry === undefined)
          tx.query('DELETE FROM removed_docs_journal WHERE brain_id = ? AND doc_name = ?', [
            brainId,
            docName,
          ]);
        else upsert(tx, docName, entry);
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
    if (isNamed(row.doc_name)) continue;
    removed.restore(
      row.doc_name,
      row.kind === 'renamed' && row.new_doc_name !== null
        ? { kind: 'renamed', newDocName: row.new_doc_name, addedAt: row.added_at }
        : { kind: 'deleted', addedAt: row.added_at },
    );
  }
  return removed;
}

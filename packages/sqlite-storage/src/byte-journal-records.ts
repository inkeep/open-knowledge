import type { BrainDb } from './db/open.ts';
import type { ByteJournalStage } from './db/schema.ts';
import { TOMBSTONED_SUBTREE } from './registry/catalog/statements.ts';
import { sqlPathUnder } from './registry/catalog/trash.ts';

export type { ByteJournalStage } from './db/schema.ts';

interface JournalRecordFields {
  readonly journalId: string;
  readonly assetId: string;
  readonly deletedAt: number | null;
  readonly originPath: string;
  readonly storedLeaf: string;
  readonly byteLength: number;
  readonly movedAt: number;
}

export interface MovingJournalRecord extends JournalRecordFields {
  readonly stage: 'moving';
  readonly sourceIdentity: string | null;
  readonly restoreIdentity: null;
}

export interface HeldJournalRecord extends JournalRecordFields {
  readonly stage: 'held';
  readonly sourceIdentity: null;
  readonly restoreIdentity: string | null;
}

export type ByteJournalRecord = MovingJournalRecord | HeldJournalRecord;

export type BoundJournalRecord = ByteJournalRecord & { readonly deletedAt: number };

export type CatalogState =
  | { readonly kind: 'restorable' | 'due' | 'erased' }
  | { readonly kind: 'redeleted'; readonly deletedAt: number }
  | { readonly kind: 'live'; readonly path: string };

export type UnboundCatalogState =
  | { readonly kind: 'live' | 'erased' | 'earlier' }
  | { readonly kind: 'deleted'; readonly deletedAt: number };

export type RemovedAssetState =
  | { readonly kind: 'live' }
  | { readonly kind: 'erased' }
  | { readonly kind: 'deleted'; readonly deletedAt: number; readonly restorable: boolean };

interface ByteJournalRow {
  journal_id: string;
  asset_id: string;
  deleted_at: number | null;
  origin_path: string;
  stage: ByteJournalStage;
  stored_leaf: string;
  source_identity: string | null;
  restore_identity: string | null;
  byte_length: number;
  moved_at: number;
}

interface AssetRow {
  readonly parent_folder_id: string | null;
  readonly name: string;
  readonly deleted_at: number | null;
  readonly restorable_until: number | null;
}

const COLUMNS =
  'journal_id, asset_id, deleted_at, origin_path, stage, stored_leaf, source_identity, restore_identity, byte_length, moved_at';

function recordOf(row: ByteJournalRow): ByteJournalRecord {
  const fields: JournalRecordFields = {
    journalId: row.journal_id,
    assetId: row.asset_id,
    deletedAt: row.deleted_at,
    originPath: row.origin_path,
    storedLeaf: row.stored_leaf,
    byteLength: row.byte_length,
    movedAt: row.moved_at,
  };
  switch (row.stage) {
    case 'moving':
      return {
        ...fields,
        stage: 'moving',
        sourceIdentity: row.source_identity,
        restoreIdentity: null,
      };
    case 'held':
      return {
        ...fields,
        stage: 'held',
        sourceIdentity: null,
        restoreIdentity: row.restore_identity,
      };
    default:
      throw new Error(`unhandled byte journal stage: ${String(row.stage satisfies never)}`);
  }
}

export function isBound<R extends ByteJournalRecord>(
  record: R,
): record is R & { readonly deletedAt: number } {
  return record.deletedAt !== null;
}

export class SqliteByteJournalRecords {
  readonly #db: BrainDb;
  readonly #brainId: string;

  constructor(db: BrainDb, brainId: string) {
    this.#db = db;
    this.#brainId = brainId;
  }

  async insert(record: MovingJournalRecord): Promise<void> {
    await this.#db.transaction((tx) => {
      tx.query(
        `INSERT INTO local_byte_journal (brain_id, ${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          this.#brainId,
          record.journalId,
          record.assetId,
          record.deletedAt,
          record.originPath,
          record.stage,
          record.storedLeaf,
          record.sourceIdentity,
          record.restoreIdentity,
          record.byteLength,
          record.movedAt,
        ],
      );
    });
  }

  async get(journalId: string): Promise<ByteJournalRecord | undefined> {
    return (await this.#select('journal_id = ?', [journalId]))[0];
  }

  list(): Promise<readonly ByteJournalRecord[]> {
    return this.#select('1 = 1', []);
  }

  forAsset(assetId: string): Promise<readonly ByteJournalRecord[]> {
    return this.#select('asset_id = ?', [assetId]);
  }

  async entry(assetId: string, deletedAt: number): Promise<BoundJournalRecord | undefined> {
    return (await this.#select('asset_id = ? AND deleted_at = ?', [assetId, deletedAt])).find(
      isBound,
    );
  }

  async deletedUnder(folderId: string, deletedAt: number): Promise<readonly BoundJournalRecord[]> {
    const { rows } = await this.#db.query<ByteJournalRow>(
      `${TOMBSTONED_SUBTREE}
       SELECT ${COLUMNS} FROM local_byte_journal
        WHERE brain_id = $2 AND deleted_at = $3 AND asset_id IN (
          SELECT asset_id FROM assets
           WHERE brain_id = $2 AND deleted_at = $3
             AND parent_folder_id IN (SELECT folder_id FROM subtree))
        ORDER BY moved_at, journal_id`,
      [folderId, this.#brainId, deletedAt],
    );
    return rows.map(recordOf).filter(isBound);
  }

  async markHeld(journalId: string): Promise<void> {
    await this.#update(journalId, 'stage = ?, source_identity = NULL', ['held'], {
      stage: 'moving',
    });
  }

  async bind(journalId: string, deletedAt: number): Promise<void> {
    await this.#update(journalId, 'deleted_at = ?', [deletedAt], {
      stage: 'held',
      deletedAt: null,
    });
  }

  async rebind(journalId: string, from: number, to: number): Promise<void> {
    await this.#update(journalId, 'deleted_at = ?', [to], { stage: 'held', deletedAt: from });
  }

  async expectRestoreIdentity(journalId: string, identity: string): Promise<void> {
    await this.#update(journalId, 'restore_identity = ?', [identity], { stage: 'held' });
  }

  async remove(journalId: string): Promise<boolean> {
    return this.#db.transaction(
      (tx) =>
        tx.query('DELETE FROM local_byte_journal WHERE brain_id = ? AND journal_id = ?', [
          this.#brainId,
          journalId,
        ]).rowCount === 1,
    );
  }

  async catalogState(
    record: Pick<BoundJournalRecord, 'assetId' | 'deletedAt'>,
    now: number,
  ): Promise<CatalogState> {
    return this.#db.transaction(
      (tx) => {
        const row = tx.query<AssetRow>(
          `SELECT parent_folder_id, name, deleted_at, restorable_until FROM assets
           WHERE brain_id = ? AND asset_id = ?`,
          [this.#brainId, record.assetId],
        ).rows[0];
        if (row === undefined) return { kind: 'erased' } as const;
        if (row.deleted_at === null)
          return {
            kind: 'live',
            path: sqlPathUnder(
              { brainId: this.#brainId, now: () => now },
              tx,
              row.parent_folder_id,
              row.name,
            ),
          } as const;
        if (row.deleted_at !== record.deletedAt)
          return { kind: 'redeleted', deletedAt: row.deleted_at } as const;
        if (row.restorable_until === null || row.restorable_until <= now)
          return { kind: 'due' } as const;
        return { kind: 'restorable' } as const;
      },
      { mode: 'deferred' },
    );
  }

  async unboundCatalogState(record: ByteJournalRecord): Promise<UnboundCatalogState> {
    const row = await this.#assetRow(record.assetId);
    if (row === undefined) return { kind: 'erased' };
    if (row.deleted_at === null) return { kind: 'live' };
    if (row.deleted_at < record.movedAt) return { kind: 'earlier' };
    return { kind: 'deleted', deletedAt: row.deleted_at };
  }

  async removedState(assetId: string, now: number): Promise<RemovedAssetState> {
    const row = await this.#assetRow(assetId);
    if (row === undefined) return { kind: 'erased' };
    if (row.deleted_at === null) return { kind: 'live' };
    return {
      kind: 'deleted',
      deletedAt: row.deleted_at,
      restorable: row.restorable_until !== null && row.restorable_until > now,
    };
  }

  async #assetRow(assetId: string): Promise<AssetRow | undefined> {
    const { rows } = await this.#db.query<AssetRow>(
      `SELECT parent_folder_id, name, deleted_at, restorable_until FROM assets
       WHERE brain_id = ? AND asset_id = ?`,
      [this.#brainId, assetId],
    );
    return rows[0];
  }

  async #select(where: string, values: readonly unknown[]): Promise<ByteJournalRecord[]> {
    const { rows } = await this.#db.query<ByteJournalRow>(
      `SELECT ${COLUMNS} FROM local_byte_journal WHERE brain_id = ? AND ${where}
       ORDER BY moved_at, journal_id`,
      [this.#brainId, ...values],
    );
    return rows.map(recordOf);
  }

  async #update(
    journalId: string,
    assignments: string,
    values: readonly unknown[],
    from: { readonly stage: ByteJournalStage; readonly deletedAt?: number | null },
  ): Promise<void> {
    const bound =
      from.deletedAt === undefined
        ? { clause: '', values: [] }
        : from.deletedAt === null
          ? { clause: ' AND deleted_at IS NULL', values: [] }
          : { clause: ' AND deleted_at = ?', values: [from.deletedAt] };
    await this.#db.transaction((tx) => {
      const { rowCount } = tx.query(
        `UPDATE local_byte_journal SET ${assignments} WHERE brain_id = ? AND journal_id = ? AND stage = ?${bound.clause}`,
        [...values, this.#brainId, journalId, from.stage, ...bound.values],
      );
      if (rowCount === 1) return;
      const row = tx.query<{ stage: ByteJournalStage; deleted_at: number | null }>(
        'SELECT stage, deleted_at FROM local_byte_journal WHERE brain_id = ? AND journal_id = ?',
        [this.#brainId, journalId],
      ).rows[0];
      if (row === undefined) throw new Error(`Byte journal row ${journalId} is not recorded`);
      if (row.stage !== from.stage)
        throw new Error(`Byte journal row ${journalId} is ${row.stage}, not ${from.stage}`);
      if (from.deletedAt === null)
        throw new Error(`Byte journal row ${journalId} is already bound`);
      throw new Error(`Byte journal row ${journalId} is not bound to ${String(from.deletedAt)}`);
    });
  }
}

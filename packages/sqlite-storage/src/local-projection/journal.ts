import { storedDocumentPath } from '@inkeep/openknowledge-core';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import * as Y from 'yjs';
import type { BrainDb, BrainTransaction } from '../db/contract.ts';
import { replayDocState } from '../persistence/replay.ts';

export interface ProjectionObligation {
  readonly operationId: number;
  readonly bindingId: string;
  readonly generation: string;
  readonly bindingEpoch: number;
  readonly docId: string;
  readonly epoch: string;
  readonly seq: number;
  readonly pathRevision: number;
  readonly relPath: string;
  readonly deleted: boolean;
  readonly createdAt: number;
}

interface ObligationRow {
  operation_id: number;
  binding_id: string;
  generation: string;
  binding_epoch: number;
  doc_id: string;
  epoch: string;
  seq: number;
  path_revision: number;
  rel_path: string;
  deleted: number;
  created_at: number;
}

const EXACT_REVISION = `operation_id = ? AND binding_id = ? AND generation = ? AND binding_epoch = ?
  AND doc_id = ? AND epoch = ? AND seq = ? AND path_revision = ? AND rel_path = ? AND deleted = ?`;
const CURRENT_BINDING = `superseded_by IS NULL AND EXISTS (SELECT 1 FROM local_projection_bindings b
  WHERE b.binding_id = local_projection_obligations.binding_id
    AND b.generation = local_projection_obligations.generation
    AND b.binding_epoch = local_projection_obligations.binding_epoch AND b.state = 'active')`;

function revisionParameters(ticket: ProjectionObligation): readonly unknown[] {
  return [
    ticket.operationId,
    ticket.bindingId,
    ticket.generation,
    ticket.bindingEpoch,
    ticket.docId,
    ticket.epoch,
    ticket.seq,
    ticket.pathRevision,
    ticket.relPath,
    ticket.deleted ? 1 : 0,
  ];
}

function obligation(row: ObligationRow): ProjectionObligation {
  return {
    operationId: row.operation_id,
    bindingId: row.binding_id,
    generation: row.generation,
    bindingEpoch: row.binding_epoch,
    docId: row.doc_id,
    epoch: row.epoch,
    seq: row.seq,
    pathRevision: row.path_revision,
    relPath: row.rel_path,
    deleted: row.deleted !== 0,
    createdAt: row.created_at,
  };
}

function settledDiskAckQuery(docFilter: string): string {
  return `SELECT o.doc_id, o.rel_path, r.update_bytes
      FROM local_projection_obligations o
      JOIN local_projection_bindings b ON b.binding_id = o.binding_id
        AND b.generation = o.generation AND b.binding_epoch = o.binding_epoch AND b.state = 'active'
      JOIN docs d ON d.doc_id = o.doc_id AND d.current_epoch = o.epoch
        AND d.deleted_at IS NULL
      JOIN replica r ON r.workspace_id = b.binding_id || ':' || b.generation || ':' || b.binding_epoch
        AND r.doc_id = o.doc_id AND r.seq = o.operation_id
      JOIN base_content c ON c.workspace_id = r.workspace_id AND c.doc_id = r.doc_id AND c.seq = r.seq
      JOIN doc_mapping m ON m.workspace_id = r.workspace_id AND m.doc_id = r.doc_id
        AND m.seq = r.seq AND m.rel_path = o.rel_path
      WHERE o.binding_id = ? AND ${docFilter} AND o.deleted = 0
        AND o.settled_at IS NOT NULL AND o.superseded_by IS NULL
        AND NOT EXISTS (SELECT 1 FROM local_projection_obligations newer
          WHERE newer.binding_id = o.binding_id AND newer.doc_id = o.doc_id
            AND newer.operation_id > o.operation_id)
        AND NOT EXISTS (SELECT 1 FROM conflict_record conflict
          WHERE conflict.workspace_id = r.workspace_id AND conflict.doc_id = r.doc_id
            AND conflict.resolved_at IS NULL)`;
}

interface SettledDiskAckRow {
  doc_id: string;
  rel_path: string;
  update_bytes: Uint8Array;
}

function settledDiskAck(row: SettledDiskAckRow) {
  return {
    docId: row.doc_id,
    path: storedDocumentPath(row.rel_path),
    stateVector: Y.encodeStateVectorFromUpdate(row.update_bytes),
  };
}

export const PENDING_OBLIGATIONS_SQL = `SELECT o.* FROM local_projection_obligations o JOIN local_projection_bindings b
  ON b.binding_id = o.binding_id AND b.generation = o.generation AND b.binding_epoch = o.binding_epoch
  WHERE o.binding_id = ? AND o.settled_at IS NULL AND o.superseded_by IS NULL AND o.operation_id > ? AND o.operation_id <= ?
  ORDER BY o.operation_id LIMIT ?`;

export const LocalProjectionJournal = {
  settledDiskAcks(tx: BrainTransaction, bindingId: string, afterDocId = '', limit = 128) {
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new RangeError('Invalid acknowledgement batch size');
    return tx
      .query<SettledDiskAckRow>(
        `${settledDiskAckQuery('o.doc_id > ?')} ORDER BY o.doc_id LIMIT ?`,
        [bindingId, afterDocId, limit],
      )
      .rows.map(settledDiskAck);
  },
  settledDiskAck(tx: BrainTransaction, bindingId: string, docId: string) {
    const row = tx.query<SettledDiskAckRow>(settledDiskAckQuery('o.doc_id = ?'), [bindingId, docId])
      .rows[0];
    return row === undefined ? undefined : settledDiskAck(row);
  },
  async status(
    db: BrainDb,
    bindingId: string,
    docId: string,
  ): Promise<{
    readonly state: 'unbound' | 'paused' | 'conflict' | 'pending' | 'settled';
    readonly revision: ProjectionObligation | null;
  }> {
    return db.transaction((tx) => {
      const binding = tx.query<{ generation: string; binding_epoch: number; state: string }>(
        'SELECT generation, binding_epoch, state FROM local_projection_bindings WHERE binding_id = ?',
        [bindingId],
      ).rows[0];
      if (!binding) return { state: 'unbound', revision: null };
      const latest = tx.query<ObligationRow & { settled_at: number | null }>(
        `SELECT o.* FROM local_projection_obligations o
          WHERE o.binding_id = ? AND o.doc_id = ? AND o.generation = ? AND o.binding_epoch = ?
          AND o.superseded_by IS NULL ORDER BY o.operation_id DESC LIMIT 1`,
        [bindingId, docId, binding.generation, binding.binding_epoch],
      ).rows[0];
      const revision = latest ? obligation(latest) : null;
      if (binding.state !== 'active') return { state: 'paused', revision };
      if (!latest) return { state: 'unbound', revision };
      if (
        tx.query(
          'SELECT 1 FROM conflict_record WHERE workspace_id = ? AND doc_id = ? AND resolved_at IS NULL LIMIT 1',
          [`${bindingId}:${binding.generation}:${binding.binding_epoch}`, docId],
        ).rows[0]
      ) {
        return { state: 'conflict', revision };
      }
      return { state: latest.settled_at === null ? 'pending' : 'settled', revision };
    });
  },
  async pending(
    db: BrainDb,
    bindingId: string,
    options: { readonly limit?: number; readonly after?: number; readonly through?: number } = {},
  ): Promise<readonly ProjectionObligation[]> {
    const { limit = 128, after = 0, through = Number.MAX_SAFE_INTEGER } = options;
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new RangeError('Invalid projection batch size');
    const { rows } = await db.query<ObligationRow>(PENDING_OBLIGATIONS_SQL, [
      bindingId,
      after,
      through,
      limit,
    ]);
    return rows.map(obligation);
  },

  requeue(tx: BrainTransaction, operationId: number): number {
    const requeued = tx.query<{ operation_id: number }>(
      `INSERT INTO local_projection_obligations
        (binding_id, generation, binding_epoch, doc_id, epoch, seq, path_revision, rel_path, deleted)
      SELECT binding_id, generation, binding_epoch, doc_id, epoch, seq, path_revision, rel_path, deleted
      FROM local_projection_obligations WHERE operation_id = ? AND settled_at IS NOT NULL
        AND superseded_by IS NULL
      RETURNING operation_id`,
      [operationId],
    ).rows[0];
    if (requeued === undefined) throw new Error('Only a settled projection can be requeued');
    return requeued.operation_id;
  },

  settle(tx: BrainTransaction, ticket: ProjectionObligation, settledAt: number): boolean {
    const changed =
      tx.query(
        `UPDATE local_projection_obligations SET settled_at = ? WHERE ${EXACT_REVISION}
        AND settled_at IS NULL AND ${CURRENT_BINDING}`,
        [settledAt, ...revisionParameters(ticket)],
      ).rowCount === 1;
    if (changed) return true;
    return (
      tx.query(
        `SELECT operation_id FROM local_projection_obligations WHERE ${EXACT_REVISION} AND settled_at IS NOT NULL AND ${CURRENT_BINDING}`,
        revisionParameters(ticket),
      ).rows.length === 1
    );
  },

  async canPublish(db: BrainDb, ticket: ProjectionObligation): Promise<boolean> {
    return (
      (
        await db.query(
          `SELECT operation_id FROM local_projection_obligations WHERE ${EXACT_REVISION} AND settled_at IS NULL AND ${CURRENT_BINDING}
            AND EXISTS (SELECT 1 FROM docs d WHERE d.doc_id = local_projection_obligations.doc_id)`,
          revisionParameters(ticket),
        )
      ).rows.length === 1
    );
  },

  async isSettled(db: BrainDb, ticket: ProjectionObligation): Promise<boolean> {
    const { rows } = await db.query(
      `SELECT operation_id FROM local_projection_obligations WHERE ${EXACT_REVISION}
        AND settled_at IS NOT NULL AND ${CURRENT_BINDING}`,
      revisionParameters(ticket),
    );
    return rows.length === 1;
  },

  async readBytes(db: BrainDb, ticket: ProjectionObligation): Promise<Uint8Array> {
    return (await LocalProjectionJournal.readSnapshot(db, ticket)).bytes;
  },

  async readSnapshot(
    db: BrainDb,
    ticket: ProjectionObligation,
  ): Promise<{ readonly bytes: Uint8Array; readonly replicaUpdate: Uint8Array }> {
    const { rows } = await db.query(
      `SELECT operation_id FROM local_projection_obligations WHERE ${EXACT_REVISION}`,
      revisionParameters(ticket),
    );
    if (rows.length !== 1) throw new Error('Unknown projection revision');
    const doc = new Y.Doc();
    try {
      await replayDocState(db, doc, parseDocId(ticket.docId), ticket.epoch, ticket.seq);
      return {
        bytes: new TextEncoder().encode(doc.getText('source').toString()),
        replicaUpdate: Y.encodeStateAsUpdate(doc),
      };
    } finally {
      doc.destroy();
    }
  },
};

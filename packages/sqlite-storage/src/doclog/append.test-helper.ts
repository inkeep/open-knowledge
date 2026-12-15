import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction } from '../db/contract.ts';
import { type WriterAttribution, writerAttributionRow } from '../db/writer-attribution.ts';
import { touchDocumentNamespaceContent } from '../namespace/revisions.ts';
import { binaryManifest, insertBinaryChunks, type PayloadKey } from '../persistence/payloads.ts';
import { isResidualEchoSession } from '../writer-sessions.ts';
import { recordRecentWrites } from './recent-writes.ts';

interface UpdatePayload extends PayloadKey {
  readonly bytes: Uint8Array;
  readonly principal: string;
  readonly session: string;
  readonly brainId: string;
  readonly actorTimestamp: number;
  readonly summary?: string | null;
  readonly attribution?: WriterAttribution;
}

export function insertUpdateFixture(tx: BrainTransaction, input: UpdatePayload): void {
  const manifest = binaryManifest(input.bytes);
  const writer = input.attribution === undefined ? {} : writerAttributionRow(input.attribution);
  const columns = [
    'doc_id',
    'epoch',
    'seq',
    'bytes0',
    'total_bytes',
    'chunk_count',
    'session',
    'brain_id',
    'actor_timestamp',
    'summary',
    ...Object.keys(writer),
  ];
  tx.query(
    `INSERT INTO doc_updates (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
    [
      input.docId,
      input.epoch,
      input.seq,
      manifest.bytes0,
      manifest.totalBytes,
      manifest.chunkCount,
      input.session,
      input.brainId,
      input.actorTimestamp,
      input.summary ?? null,
      ...Object.values(writer),
    ],
  );
  insertBinaryChunks(tx, 'update', input, input.bytes);
  recordLogRow(tx, input.docId, input.epoch, input.seq, {
    bytes: input.bytes.byteLength,
    at: input.actorTimestamp,
  });
  recordRecentWrites(tx, [
    {
      docId: parseDocId(input.docId),
      session: input.session,
      principal: input.principal,
      commandHash: null,
      actorTimestamp: input.actorTimestamp,
    },
  ]);
  if (!isResidualEchoSession(input.session))
    touchDocumentNamespaceContent(tx, input.docId, input.epoch, input.actorTimestamp);
}

function recordLogRow(
  tx: BrainTransaction,
  doc: string,
  epoch: string,
  seq: number,
  row: { readonly bytes: number; readonly at: number },
): void {
  tx.wrote('document-log');
  tx.query(
    `INSERT INTO doc_log_state (doc_id, epoch, head_seq, live_bytes, pending_bytes, pending_since, last_edit_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (doc_id, epoch) DO UPDATE SET head_seq = MAX(head_seq, excluded.head_seq), live_bytes = live_bytes + excluded.live_bytes, pending_bytes = pending_bytes + excluded.pending_bytes, pending_since = MIN(COALESCE(pending_since, excluded.pending_since), excluded.pending_since), last_edit_at = MAX(COALESCE(last_edit_at, excluded.last_edit_at), excluded.last_edit_at)`,
    [doc, epoch, seq, row.bytes, row.bytes, row.at, row.at],
  );
}

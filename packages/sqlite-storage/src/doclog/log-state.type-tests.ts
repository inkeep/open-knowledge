import type { DocId } from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction } from '../db/contract.ts';
import { appendLogUpdate } from './append.ts';
import { type AppendedLogRows, allocateLogSeqs, readLogHead } from './log-state.ts';

declare const tx: BrainTransaction;
declare const docId: DocId;
declare const epoch: string;
declare const rows: AppendedLogRows;

readLogHead(tx, docId, epoch);
// @ts-expect-error -- an epoch in the doc id slot would read another lineage's head as empty.
readLogHead(tx, epoch, docId);

allocateLogSeqs(tx, docId, epoch, rows);
// @ts-expect-error -- swapped lineage arguments would open a doc_log_state row for the wrong document.
allocateLogSeqs(tx, epoch, docId, rows);

const update = {
  bytes: new Uint8Array(),
  principal: 'principal',
  session: 'session',
  brainId: 'project',
  actorTimestamp: 0,
};
appendLogUpdate(tx, { ...update, docId, epoch });
// @ts-expect-error -- an unbranded doc id must be parsed before it names a log lineage.
appendLogUpdate(tx, { ...update, docId: epoch, epoch });

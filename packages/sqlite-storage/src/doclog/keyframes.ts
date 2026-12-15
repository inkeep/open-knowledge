import type { DocId } from '@inkeep/openknowledge-server/storage-runtime';
import * as Y from 'yjs';
import type { BrainTransaction } from '../db/contract.ts';
import { insertKeyframe } from '../persistence/payloads.ts';
import { replayContiguousInTransaction } from '../persistence/replay.ts';
import { readLogBlock } from './log-state.ts';
import { replanPruneDue } from './prune-cut.ts';

export interface LogKeyframe {
  readonly docId: DocId;
  readonly epoch: string;
  readonly uptoSeq: number;
  readonly bytes: Uint8Array;
}

export type LogKeyframeWrite =
  | { readonly written: true }
  | { readonly written: false; readonly reason: 'gap-blocked' };

export type ReplayedKeyframeWrite =
  | LogKeyframeWrite
  | { readonly written: false; readonly reason: 'gap'; readonly firstMissingSeq: number };

export function writeLogKeyframe(tx: BrainTransaction, keyframe: LogKeyframe): LogKeyframeWrite {
  if (readLogBlock(tx, keyframe.docId, keyframe.epoch) === 'gap') {
    return { written: false, reason: 'gap-blocked' };
  }
  insertKeyframe(tx, keyframe);
  replanPruneDue(tx, keyframe.docId, keyframe.epoch);
  return { written: true };
}

export function writeReplayedKeyframe(
  tx: BrainTransaction,
  docId: DocId,
  epoch: string,
  uptoSeq: number,
  chargeGrowth?: (bytes: number) => void,
): ReplayedKeyframeWrite {
  const doc = new Y.Doc();
  try {
    const replay = replayContiguousInTransaction(tx, doc, docId, epoch, uptoSeq);
    if (!replay.ok) {
      return { written: false, reason: 'gap', firstMissingSeq: replay.firstMissingSeq };
    }
    const bytes = Y.encodeStateAsUpdate(doc);
    chargeGrowth?.(bytes.byteLength);
    return writeLogKeyframe(tx, { docId, epoch, uptoSeq, bytes });
  } finally {
    doc.destroy();
  }
}

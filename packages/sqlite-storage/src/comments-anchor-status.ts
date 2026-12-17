import type { ServedCommentThreadPassage } from '@inkeep/openknowledge-core/comments-api';
import {
  type CommentPassageReading,
  type CommentPassageThread,
  commentThreadPassagesInDocument,
} from '@inkeep/openknowledge-server/comments-api';
import { parseDocId, withSpan } from '@inkeep/openknowledge-server/storage-runtime';
import * as Y from 'yjs';
import type { CommentPassageMemo, CommentPassageMemoMiss } from './comments-passage-memo.ts';
import type { BrainDb, BrainTransaction } from './db/open.ts';
import { readLogHead } from './doclog/log-state.ts';
import { assertNotQuarantined } from './persistence/rebuild-guard.ts';
import { replayDocState } from './persistence/replay.ts';

function readLiveEpoch(
  tx: BrainTransaction,
  workspaceId: string,
  docId: string,
): string | undefined {
  return tx.query<{ currentEpoch: string }>(
    `SELECT current_epoch AS currentEpoch FROM docs
     WHERE brain_id = ? AND doc_id = ? AND deleted_at IS NULL`,
    [workspaceId, docId],
  ).rows[0]?.currentEpoch;
}

async function readDocumentAt<T>(
  db: BrainDb,
  docId: string,
  epoch: string | undefined,
  read: (document: Y.Doc) => T,
): Promise<T> {
  if (epoch !== undefined)
    assertNotQuarantined(db.rebuildGuard, { caller: 'comment-anchor', docId, epoch });
  const document = new Y.Doc();
  try {
    if (epoch !== undefined) await replayDocState(db, document, parseDocId(docId), epoch);
    return read(document);
  } finally {
    document.destroy();
  }
}

async function readPersistedDocument<T>(
  db: BrainDb,
  workspaceId: string,
  docId: string,
  read: (document: Y.Doc) => T,
): Promise<T> {
  const epoch = await db.transaction((tx) => readLiveEpoch(tx, workspaceId, docId), {
    mode: 'deferred',
  });
  return readDocumentAt(db, docId, epoch, read);
}

interface PersistedRevision {
  readonly epoch: string;
  readonly revision: string;
}

function readRevision(
  db: BrainDb,
  workspaceId: string,
  docId: string,
): Promise<PersistedRevision | undefined> {
  return db.transaction(
    (tx) => {
      const epoch = readLiveEpoch(tx, workspaceId, docId);
      if (epoch === undefined) return undefined;
      return { epoch, revision: `${epoch}:${readLogHead(tx, parseDocId(docId), epoch)}` };
    },
    { mode: 'deferred' },
  );
}

const COMMENT_PASSAGES_READ_SPAN = 'comments.passages.read';

type PassageRead =
  | { readonly memo: 'hit'; readonly passages: ReadonlyMap<string, ServedCommentThreadPassage> }
  | {
      readonly memo: 'disabled' | 'unsaved' | CommentPassageMemoMiss;
      readonly reading: CommentPassageReading;
    };

async function readPassages(
  db: BrainDb,
  workspaceId: string,
  docId: string,
  threads: readonly CommentPassageThread[],
  memo: CommentPassageMemo | undefined,
): Promise<PassageRead> {
  const passagesIn = (document: Y.Doc) => commentThreadPassagesInDocument(document, threads);
  if (memo === undefined)
    return {
      memo: 'disabled',
      reading: await readPersistedDocument(db, workspaceId, docId, passagesIn),
    };
  const stored = await readRevision(db, workspaceId, docId);
  if (stored === undefined)
    return { memo: 'unsaved', reading: await readDocumentAt(db, docId, undefined, passagesIn) };
  const page = { workspaceId, docId };
  const recalled = memo.recall(page, stored.revision, threads);
  if (recalled.kind === 'hit') return { memo: 'hit', passages: recalled.passages };
  const reading = await readDocumentAt(db, docId, stored.epoch, passagesIn);
  memo.remember(page, stored.revision, threads, reading.passages);
  return { memo: recalled.reason, reading };
}

export function readPersistedCommentPassages(
  db: BrainDb,
  workspaceId: string,
  docId: string,
  threads: readonly CommentPassageThread[],
  memo?: CommentPassageMemo,
): Promise<ReadonlyMap<string, ServedCommentThreadPassage>> {
  return withSpan(
    COMMENT_PASSAGES_READ_SPAN,
    { attributes: { 'comments.passages.threads': threads.length } },
    async (span) => {
      const read = await readPassages(db, workspaceId, docId, threads, memo);
      span.setAttribute('comments.passages.memo', read.memo);
      if (read.memo === 'hit') return read.passages;
      span.setAttribute('comments.passages.body', read.reading.body);
      span.setAttribute('comments.passages.searched', read.reading.searched);
      return read.reading.passages;
    },
  );
}

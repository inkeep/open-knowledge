import { createHash } from 'node:crypto';
import {
  type ServedCommentThreadPassage,
  ServedCommentThreadPassageSchema,
} from '@inkeep/openknowledge-core/comments-api';
import type { CommentPassageThread } from '@inkeep/openknowledge-server/comments-api';
import { getLogger } from '@inkeep/openknowledge-server/storage-runtime';
import { z } from 'zod';

const log = getLogger('sqlite-storage:comment-passages');

export const COMMENT_PASSAGE_KEY_PREFIX = 'comment-passages:v1:';

export interface CommentPassageStore {
  get(key: string): unknown;
  put(key: string, value: unknown): void;
  delete(key: string): void;
}

export interface CommentPassagePage {
  readonly workspaceId: string;
  readonly docId: string;
}

export type CommentPassageMemoMiss =
  | 'absent'
  | 'unreadable'
  | 'stale-revision'
  | 'thread-uncovered';

export type CommentPassageRecall =
  | { readonly kind: 'hit'; readonly passages: ReadonlyMap<string, ServedCommentThreadPassage> }
  | { readonly kind: 'miss'; readonly reason: CommentPassageMemoMiss };

export interface CommentPassageMemo {
  recall(
    page: CommentPassagePage,
    revision: string,
    threads: readonly CommentPassageThread[],
  ): CommentPassageRecall;
  remember(
    page: CommentPassagePage,
    revision: string,
    threads: readonly CommentPassageThread[],
    passages: ReadonlyMap<string, ServedCommentThreadPassage>,
  ): void;
  forget(page: CommentPassagePage): void;
}

const RememberedPassagesSchema = z.object({
  revision: z.string(),
  passages: z.record(z.string(), ServedCommentThreadPassageSchema),
});

type RememberedPassages = z.infer<typeof RememberedPassagesSchema>;

function digest(...parts: readonly string[]): string {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(`${part.length}:`).update(part);
  return hash.digest('base64url');
}

const entryOf = (thread: CommentPassageThread): string =>
  digest(thread.threadId, JSON.stringify(thread.target));

export function createCommentPassageMemo(
  store: CommentPassageStore,
  codeVersion: string,
): CommentPassageMemo {
  const keyOf = (page: CommentPassagePage): string =>
    `${COMMENT_PASSAGE_KEY_PREFIX}${digest(page.workspaceId, page.docId)}`;
  const stampOf = (revision: string): string => digest(codeVersion, revision);

  const remembered = (
    page: CommentPassagePage,
  ):
    | { readonly kind: 'kept'; readonly kept: RememberedPassages }
    | { readonly kind: 'absent' | 'unreadable' } => {
    try {
      const stored = store.get(keyOf(page));
      if (stored === undefined) return { kind: 'absent' };
      const parsed = RememberedPassagesSchema.safeParse(stored);
      return parsed.success ? { kind: 'kept', kept: parsed.data } : { kind: 'unreadable' };
    } catch (err) {
      log.warn({ docId: page.docId, err }, 'Could not read the remembered comment passages');
      return { kind: 'unreadable' };
    }
  };

  return {
    recall(page, revision, threads) {
      const found = remembered(page);
      if (found.kind !== 'kept') return { kind: 'miss', reason: found.kind };
      if (found.kept.revision !== stampOf(revision))
        return { kind: 'miss', reason: 'stale-revision' };
      const passages = new Map<string, ServedCommentThreadPassage>();
      for (const thread of threads) {
        if (thread.target.kind !== 'text') continue;
        const passage = found.kept.passages[entryOf(thread)];
        if (passage === undefined) return { kind: 'miss', reason: 'thread-uncovered' };
        passages.set(thread.threadId, passage);
      }
      return { kind: 'hit', passages };
    },
    remember(page, revision, threads, passages) {
      const stamp = stampOf(revision);
      const found = remembered(page);
      const entries =
        found.kind === 'kept' && found.kept.revision === stamp ? { ...found.kept.passages } : {};
      for (const thread of threads) {
        const passage = passages.get(thread.threadId);
        if (passage !== undefined) entries[entryOf(thread)] = passage;
      }
      try {
        store.put(keyOf(page), { revision: stamp, passages: entries });
      } catch (err) {
        log.warn({ docId: page.docId, err }, 'Could not remember comment passages');
      }
    },
    forget(page) {
      store.delete(keyOf(page));
    },
  };
}

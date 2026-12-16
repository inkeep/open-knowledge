import type { CommentThread, CommentThreadPassage } from '@inkeep/openknowledge-core/comments-api';
import { describe, expect, test, vi } from 'vitest';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { createSavedPassageReader, type SavedPassageChange } from './saved-passages';
import type { CommentsResult } from './v1-client';

function thread(threadId: string, extra: Partial<CommentThread> = {}): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: threadId,
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    path: 'notes.md',
    target: { kind: 'text', quote: `${threadId} quote`, prefix: null, suffix: null },
    visibility: 'shared',
    createdBy: { userId: 'principal-1', name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: new Date(1000).toISOString(),
    updatedAt: null,
    passage: null,
    messages: [],
    ...extra,
  };
}

const current = (text: string): CommentThreadPassage => ({ kind: 'current', text });
const answered = (
  threadId: string,
  passage?: CommentThreadPassage,
): CommentsResult<CommentThread> => ({
  ok: true,
  value: thread(threadId, passage === undefined ? {} : { passage }),
});
const scope = { liveDocId: null, fallbackDocName: undefined };

function harness() {
  const pending = new Map<string, (result: CommentsResult<CommentThread>) => void>();
  const read = vi.fn(
    (threadId: string) =>
      new Promise<CommentsResult<CommentThread>>((resolve) => pending.set(threadId, resolve)),
  );
  const reader = createSavedPassageReader(read);
  const changes: SavedPassageChange[] = [];
  reader.subscribe((change) => changes.push(change));
  const settle = async (threadId: string, result: CommentsResult<CommentThread>) => {
    const resolve = pending.get(threadId);
    if (resolve === undefined) throw new Error(`no passage read is in flight for ${threadId}`);
    pending.delete(threadId);
    resolve(result);
    await Promise.resolve();
    await Promise.resolve();
  };
  const latest = () => changes.at(-1)?.passages ?? new Map();
  return { read, reader, changes, settle, latest };
}

const unavailable = {
  ok: false,
  reason: 'unavailable',
  status: null,
  source: 'client',
} as const;

describe('saved passages', () => {
  test('a passage the list returned is used without reading it again', () => {
    const { read, reader, latest } = harness();

    reader.sync([thread('listed', { passage: current('listed text') })], scope);

    expect(read).not.toHaveBeenCalled();
    expect(latest().get('listed')).toEqual({ kind: 'listed', passage: current('listed text') });
  });

  test('only a text thread the list did not cover is read', () => {
    const { read, reader } = harness();

    reader.sync(
      [
        thread('listed', { passage: { kind: 'lost', reason: null } }),
        thread('uncovered'),
        thread('document', { target: { kind: 'document' } }),
      ],
      scope,
    );

    expect(read.mock.calls).toEqual([['uncovered']]);
  });

  test('each read settles on its own while a slower one is still out', async () => {
    const { reader, settle, latest } = harness();
    reader.sync([thread('slow'), thread('fast')], scope);

    await settle('fast', answered('fast', current('fast text')));

    expect(latest().get('fast')).toEqual({ kind: 'read', passage: current('fast text') });
    expect(latest().get('slow')).toEqual({ kind: 'reading', previous: null });
  });

  test('a reply does not read the passage again', async () => {
    const { read, reader, settle } = harness();
    reader.sync([thread('uncovered')], scope);
    await settle('uncovered', answered('uncovered', current('text')));

    reader.sync([thread('uncovered', { updatedAt: 5000 })], scope);

    expect(read).toHaveBeenCalledTimes(1);
  });

  test('a moved target reads the passage again', async () => {
    const { read, reader, settle } = harness();
    reader.sync([thread('uncovered')], scope);
    await settle('uncovered', answered('uncovered', current('text')));

    reader.sync(
      [
        thread('uncovered', {
          target: { kind: 'text', quote: 'moved', prefix: null, suffix: null },
        }),
      ],
      scope,
    );

    expect(read).toHaveBeenCalledTimes(2);
  });

  test('a saved document marks listed passages stale and rereads only its uncovered threads', () => {
    const { read, reader } = harness();
    reader.sync(
      [
        thread('listed', { passage: current('listed text') }),
        thread('uncovered'),
        thread('elsewhere', { path: 'other.md' }),
      ],
      scope,
    );
    read.mockClear();

    expect(reader.persisted('notes.md')).toEqual({ listStale: true });
    expect(read.mock.calls).toEqual([['uncovered']]);
    expect(reader.persisted('unrelated.md')).toEqual({ listStale: false });
  });

  test('a read that a newer list answer covered is dropped', async () => {
    const { reader, settle, latest } = harness();
    reader.sync([thread('t')], scope);
    reader.sync([thread('t', { passage: current('from the list') })], scope);

    await settle('t', answered('t', current('stale read')));

    expect(latest().get('t')).toEqual({ kind: 'listed', passage: current('from the list') });
  });

  test('a thread a later list answer no longer covers is read, keeping its listed passage meanwhile', async () => {
    const { read, reader, settle, latest } = harness();
    reader.sync([thread('t', { passage: current('listed text') })], scope);

    reader.sync([thread('t')], scope);

    expect(read.mock.calls).toEqual([['t']]);
    expect(latest().get('t')).toEqual({ kind: 'reading', previous: current('listed text') });
    await settle('t', answered('t', { kind: 'lost', reason: null }));
    expect(latest().get('t')).toEqual({ kind: 'read', passage: { kind: 'lost', reason: null } });
  });

  test('a thread read back without a passage counts as a failed read until a retry gets one', async () => {
    const { reader, settle, latest, changes } = harness();
    reader.sync([thread('t')], scope);

    await settle('t', answered('t'));

    expect(latest().get('t')).toEqual({ kind: 'failed', previous: null });
    expect(changes.filter((change) => change.unloaded)).toHaveLength(1);
    reader.retry('t');
    await settle('t', answered('t', current('readable again')));
    expect(latest().get('t')).toEqual({ kind: 'read', passage: current('readable again') });
  });

  test('a failed read is tried again when its own document is saved, not when another is', async () => {
    const { read, reader, settle } = harness();
    reader.sync([thread('t')], scope);
    await settle('t', unavailable);

    reader.persisted('other.md');
    expect(read).toHaveBeenCalledTimes(1);
    reader.persisted('notes.md');
    expect(read).toHaveBeenCalledTimes(2);
  });

  test('failures announce once until every passage has loaded again', async () => {
    const { reader, settle, changes } = harness();
    reader.sync([thread('first'), thread('second')], scope);

    await settle('first', unavailable);
    await settle('second', unavailable);
    reader.retry('first');
    await settle('first', unavailable);

    expect(changes.filter((change) => change.unloaded)).toHaveLength(1);
    reader.retry('first');
    reader.retry('second');
    await settle('first', answered('first', current('back')));
    await settle('second', answered('second', current('back')));
    reader.retry('second');
    await settle('second', unavailable);
    expect(changes.filter((change) => change.unloaded)).toHaveLength(2);
  });
});

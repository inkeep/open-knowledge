import {
  type CommentThread,
  type CommentThreadPassage,
  commentPath,
} from '@inkeep/openknowledge-core/comments-api';
import { useEffect, useEffectEvent, useState } from 'react';
import { subscribeToDocPersisted, subscribeToDocumentsChanged } from '@/lib/documents-events';
import { StepRunner } from '@/lib/machines/step-runner';
import {
  SAVED_PASSAGE_UNREAD,
  type SavedPassageEvent,
  type SavedPassageEventKind,
  type SavedPassageRefusal,
  type SavedPassageState,
  type SavedPassageStateKind,
  stepSavedPassage,
} from './machines/saved-passage-machine';
import { trackCommentsTransitions } from './machines/transition-telemetry';
import { type CommentsResult, readCommentThread } from './v1-client';

export type SavedPassages = ReadonlyMap<string, SavedPassageState>;

export interface SavedPassageScope {
  readonly liveDocId: string | null;
  readonly fallbackPath: string | undefined;
}

export interface SavedPassageChange {
  readonly passages: SavedPassages;
  readonly unloaded: boolean;
}

interface PassageEntry {
  thread: CommentThread;
  key: string;
  read: number | null;
  readonly machine: StepRunner<
    SavedPassageState,
    SavedPassageEvent,
    SavedPassageRefusal,
    SavedPassageStateKind
  >;
}

export interface SavedPassageReader {
  sync(threads: readonly CommentThread[], scope: SavedPassageScope): void;
  persisted(documentPath: string): { readonly listStale: boolean };
  reconnected(): void;
  retry(threadId: string): void;
  subscribe(listener: (change: SavedPassageChange) => void): () => void;
  dispose(): void;
}

const NO_PASSAGES: SavedPassages = new Map();

function newEntry(thread: CommentThread, key: string): PassageEntry {
  return {
    thread,
    key,
    read: null,
    machine: new StepRunner(
      {
        initial: SAVED_PASSAGE_UNREAD,
        step: stepSavedPassage,
        label: (state: SavedPassageState) => state.kind,
      },
      (initial) =>
        trackCommentsTransitions<SavedPassageStateKind, SavedPassageEventKind>(
          'saved_passage',
          initial,
        ),
    ),
  };
}

function samePassage(a: CommentThreadPassage, b: CommentThreadPassage): boolean {
  if (a.kind === 'unknown') return b.kind === 'unknown';
  if (a.kind === 'current') return b.kind === 'current' && a.text === b.text;
  return b.kind === 'lost' && a.reason === b.reason;
}

function targetKey(thread: CommentThread): string {
  return JSON.stringify([thread.documentId, thread.target]);
}

export function createSavedPassageReader(
  read: (threadId: string) => Promise<CommentsResult<CommentThread>>,
): SavedPassageReader {
  const entries = new Map<string, PassageEntry>();
  const listeners = new Set<(change: SavedPassageChange) => void>();
  let scope: SavedPassageScope = { liveDocId: null, fallbackPath: undefined };
  let reads = 0;
  let failing = false;
  let published: SavedPassages = NO_PASSAGES;

  function publish(): void {
    const passages = new Map<string, SavedPassageState>();
    for (const [threadId, entry] of entries) passages.set(threadId, entry.machine.snapshot());
    const nowFailing = [...passages.values()].some((state) => state.kind === 'failed');
    const unloaded = nowFailing && !failing;
    failing = nowFailing;
    published = passages;
    for (const listener of listeners) listener({ passages, unloaded });
  }

  function apply(entry: PassageEntry, event: SavedPassageEvent): void {
    entry.machine.send(event);
  }

  function startRead(threadId: string, entry: PassageEntry): void {
    reads += 1;
    const token = reads;
    entry.read = token;
    apply(entry, { kind: 'read-started' });
    void read(threadId).then((result) => {
      if (entries.get(threadId) !== entry || entry.read !== token) return;
      entry.read = null;
      const passage = result.ok ? result.value.passage : null;
      apply(
        entry,
        passage === null ? { kind: 'read-failed' } : { kind: 'read-succeeded', passage },
      );
      publish();
    });
  }

  function sourceDocumentPath(thread: CommentThread): string | undefined {
    return commentPath(thread) ?? scope.fallbackPath;
  }

  return {
    sync(threads, nextScope) {
      scope = nextScope;
      const wanted = threads.filter(
        (thread) => thread.target.kind === 'text' && thread.documentId !== nextScope.liveDocId,
      );
      const wantedIds = new Set(wanted.map((thread) => thread.id));
      let changed = false;
      for (const threadId of entries.keys())
        if (!wantedIds.has(threadId)) {
          entries.delete(threadId);
          changed = true;
        }
      for (const thread of wanted) {
        const key = targetKey(thread);
        const known = entries.get(thread.id);
        const entry = known ?? newEntry(thread, key);
        if (known === undefined) {
          entries.set(thread.id, entry);
          changed = true;
        }
        const relisted = entry.thread !== thread;
        const retargeted = entry.key !== key;
        entry.thread = thread;
        entry.key = key;
        const listed = thread.passage;
        const state = entry.machine.snapshot();
        if (listed !== null) {
          entry.read = null;
          if (state.kind === 'listed' && samePassage(state.passage, listed)) continue;
          apply(entry, { kind: 'listed', passage: listed });
          changed = true;
          continue;
        }
        if (
          state.kind === 'unread' ||
          state.kind === 'listed' ||
          retargeted ||
          (state.kind === 'failed' && relisted)
        ) {
          startRead(thread.id, entry);
          changed = true;
        }
      }
      if (changed) publish();
    },
    persisted(documentPath) {
      let listStale = false;
      let changed = false;
      for (const [threadId, entry] of entries) {
        const source = sourceDocumentPath(entry.thread);
        if (source !== undefined && source !== documentPath) continue;
        if (entry.thread.passage !== null) {
          listStale = true;
          continue;
        }
        startRead(threadId, entry);
        changed = true;
      }
      if (changed) publish();
      return { listStale };
    },
    reconnected() {
      let changed = false;
      for (const [threadId, entry] of entries) {
        if (entry.thread.passage !== null) continue;
        startRead(threadId, entry);
        changed = true;
      }
      if (changed) publish();
    },
    retry(threadId) {
      const entry = entries.get(threadId);
      if (entry === undefined || entry.thread.passage !== null) return;
      startRead(threadId, entry);
      publish();
    },
    subscribe(listener) {
      listeners.add(listener);
      listener({ passages: published, unloaded: false });
      return () => listeners.delete(listener);
    },
    dispose() {
      entries.clear();
      listeners.clear();
    },
  };
}

export interface SavedPassagesInputs {
  readonly threads: readonly CommentThread[];
  readonly enabled: boolean;
  readonly scope: SavedPassageScope;
  readonly onListStale: () => void;
  readonly onUnloaded: () => void;
}

export function useSavedPassages({
  threads,
  enabled,
  scope,
  onListStale,
  onUnloaded,
}: SavedPassagesInputs): {
  readonly passages: SavedPassages;
  readonly retry: (threadId: string) => void;
} {
  const [reader] = useState(() =>
    createSavedPassageReader((threadId) => readCommentThread(threadId)),
  );
  const [passages, setPassages] = useState<SavedPassages>(NO_PASSAGES);
  const announceUnloaded = useEffectEvent(onUnloaded);
  const refreshList = useEffectEvent(onListStale);
  const { liveDocId, fallbackPath } = scope;

  useEffect(
    () =>
      reader.subscribe(({ passages: next, unloaded }) => {
        setPassages(next);
        if (unloaded) announceUnloaded();
      }),
    [reader],
  );

  useEffect(() => () => reader.dispose(), [reader]);

  useEffect(() => {
    reader.sync(enabled ? threads : [], { liveDocId, fallbackPath });
  }, [reader, enabled, threads, liveDocId, fallbackPath]);

  useEffect(() => {
    if (!enabled) return;
    const stopPersisted = subscribeToDocPersisted((documentPath) => {
      if (reader.persisted(documentPath).listStale) refreshList();
    });
    const stopReconnect = subscribeToDocumentsChanged((_channels, changed) => {
      if (changed?.reconnect === true) reader.reconnected();
    });
    return () => {
      stopPersisted();
      stopReconnect();
    };
  }, [reader, enabled]);

  return { passages, retry: (threadId) => reader.retry(threadId) };
}

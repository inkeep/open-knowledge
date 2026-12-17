import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { useEffect, useSyncExternalStore } from 'react';
import { getBrainScopeGeneration, registerBrainScopeReset } from '@/lib/brain-scope';
import { currentBrainScopeId } from '@/lib/client-fetch';
import { subscribeToDocumentsChanged } from '@/lib/documents-events';
import {
  presentedPendingBrain,
  subscribePresentedPendingBrain,
  usePresentedPendingBrain,
} from '@/lib/pending-brain-presentation';
import {
  BRAIN_CHANGES,
  createFreshness,
  type FetchStamp,
  type Freshness,
  stampFetch,
  subscribeToReturn,
} from '@/lib/return-refresh';
import { subscribeSystemChannel, systemChannelState } from '@/lib/system-channel-liveness';
import {
  type CommentThreadListCacheScope,
  commentThreadListCacheScope,
  readCachedCommentThreadList,
  writeCachedCommentThreadList,
} from './comment-thread-list-cache';
import { type CommentsListLiveness, deriveCommentsListLiveness } from './machines/list-liveness';
import {
  stepThreadChange,
  type ThreadChangeAnswer,
  type ThreadChangeEvent,
  type ThreadChangeEventKind,
  type ThreadChangeKind,
  type ThreadChangeLabel,
  type ThreadChangeState,
  threadChangeLabel,
} from './machines/thread-change-machine';
import {
  stepThreadList,
  THREAD_LIST_IDLE,
  type ThreadListEvent,
  type ThreadListEventKind,
  type ThreadListState,
  type ThreadListStateKind,
} from './machines/thread-list-machine';
import {
  type CommentsTransitionTracker,
  trackCommentsTransitions,
} from './machines/transition-telemetry';
import { forgetThread } from './thread-bus';
import { type CommentsFailure, type CommentsResult, listCommentThreads } from './v1-client';

export interface CommentsScope {
  readonly workspaceId: string | null;
  readonly docId: string | null;
}

export type CommentsLoadStatus = 'idle' | 'loading' | 'cached' | 'ready' | 'error';

export interface CommentsSnapshot {
  readonly status: CommentsLoadStatus;
  readonly threads: readonly CommentThread[];
  readonly refreshing: boolean;
  readonly failure: CommentsFailure | null;
}

const NO_THREADS: readonly CommentThread[] = Object.freeze([]);

const IDLE: CommentsSnapshot = Object.freeze({
  status: 'idle',
  threads: NO_THREADS,
  refreshing: false,
  failure: null,
});

interface InFlightRead {
  readonly id: number;
  readonly abort: AbortController;
  readonly stamp: FetchStamp;
  readonly cache: CommentThreadListCacheScope | null;
}

interface Waiter {
  readonly after: number;
  readonly wants: 'settled' | 'success';
  readonly resolve: (snapshot: CommentsSnapshot) => void;
  readonly abandon: () => void;
}

export type ListedWait = 'listed' | 'abandoned';

interface PostedView {
  readonly listed: readonly CommentThread[];
  readonly posted: readonly CommentThread[];
  readonly threads: readonly CommentThread[];
}

export type CommentThreadChange =
  | { readonly kind: Exclude<ThreadChangeKind, 'delete-message'> }
  | { readonly kind: 'delete-message'; readonly messageId: string };

export interface ShownCommentThreadChange {
  readonly answered: (answer: ThreadChangeAnswer) => void;
  readonly failed: () => void;
  readonly listed: (signal: AbortSignal) => Promise<ListedWait>;
}

interface ShownChange {
  readonly acting: ScopeEntry;
  readonly threadId: string;
  readonly docId: string;
  readonly change: CommentThreadChange;
  state: ThreadChangeState;
  readonly awaiting: Map<ScopeEntry, number>;
  listedWithout: boolean;
  readonly tracker: CommentsTransitionTracker<ThreadChangeLabel, ThreadChangeEventKind>;
}

interface ChangedView {
  readonly listed: readonly CommentThread[];
  readonly changes: readonly ShownChange[];
  readonly threads: readonly CommentThread[];
}

interface ScopeEntry {
  readonly scope: CommentsScope;
  state: ThreadListState;
  posted: readonly CommentThread[];
  postedView: PostedView | null;
  changedView: ChangedView | null;
  listed: CommentsSnapshot;
  snapshot: CommentsSnapshot;
  readers: number;
  readIds: number;
  inFlight: InFlightRead | null;
  waiters: Waiter[];
  readonly freshness: Freshness;
  readonly tracker: CommentsTransitionTracker<ThreadListStateKind, ThreadListEventKind>;
}

const entries = new Map<string, ScopeEntry>();
const listeners = new Set<() => void>();
const scopeListeners = new Set<() => void>();
const BRAIN_SCOPE_KEY = '\u0000project';
let entriesWorkspaceId: string | null | undefined;
let unsubscribeInvalidations: (() => void) | undefined;
let shownChanges: readonly ShownChange[] = [];
let deletedThreadIds: readonly string[] = [];
const awaitingSetup = new Map<
  string,
  { readonly scope: CommentsScope; readonly generation: number }
>();

function scopeKey(docId: string | null): string {
  return docId ?? BRAIN_SCOPE_KEY;
}

export function currentCommentsScope(docId: string | null): CommentsScope {
  return { workspaceId: currentBrainScopeId(), docId };
}

function snapshotOf(state: ThreadListState): CommentsSnapshot {
  switch (state.kind) {
    case 'idle':
      return IDLE;
    case 'loading':
    case 'loading-restarted':
    case 'loading-trailed':
      return { status: 'loading', threads: NO_THREADS, refreshing: false, failure: null };
    case 'cached':
    case 'cached-restarted':
    case 'cached-trailed':
      return { status: 'cached', threads: state.threads, refreshing: true, failure: null };
    case 'ready':
      return { status: 'ready', threads: state.threads, refreshing: false, failure: null };
    case 'refreshing':
    case 'refreshing-restarted':
    case 'refreshing-trailed':
      return {
        status: state.failure === null ? 'ready' : 'error',
        threads: state.threads,
        refreshing: true,
        failure: state.failure,
      };
    case 'failed':
      return { status: 'error', threads: state.threads, refreshing: false, failure: state.failure };
  }
}

function listsThread(threads: readonly CommentThread[], threadId: string): boolean {
  return threads.some((thread) => thread.id === threadId);
}

function withPosted(entry: ScopeEntry, listed: CommentsSnapshot): CommentsSnapshot {
  if (listed.status === 'idle' || listed.status === 'loading' || entry.posted.length === 0)
    return listed;
  let view = entry.postedView;
  if (view === null || view.listed !== listed.threads || view.posted !== entry.posted) {
    const unlisted = entry.posted.filter((thread) => !listsThread(listed.threads, thread.id));
    view = {
      listed: listed.threads,
      posted: entry.posted,
      threads: unlisted.length === 0 ? listed.threads : [...listed.threads, ...unlisted],
    };
    entry.postedView = view;
  }
  return view.threads === listed.threads ? listed : { ...listed, threads: view.threads };
}

function sameSnapshot(a: CommentsSnapshot, b: CommentsSnapshot): boolean {
  return (
    a.status === b.status &&
    a.threads === b.threads &&
    a.refreshing === b.refreshing &&
    a.failure === b.failure
  );
}

function isLoaded(entry: ScopeEntry): boolean {
  return entry.readers > 0 && entry.state.kind !== 'idle';
}

export function getLoadedCommentsScopes(workspaceId: string | null): readonly CommentsScope[] {
  if (entriesWorkspaceId !== workspaceId) return [];
  const loaded = [...entries.values()].filter(isLoaded).map((entry) => entry.scope);
  return [
    ...loaded.filter((scope) => scope.docId === null),
    ...loaded.filter((scope) => scope.docId !== null),
  ];
}

function notify(): void {
  for (const listener of listeners) listener();
  notifyLoadedScopes();
}

function notifyLoadedScopes(): void {
  for (const listener of scopeListeners) listener();
}

export function subscribeToLoadedCommentsScopes(listener: () => void): () => void {
  scopeListeners.add(listener);
  return () => {
    scopeListeners.delete(listener);
  };
}

function dispatch(entry: ScopeEntry, event: ThreadListEvent): boolean {
  const { step, next } = stepThreadList(entry.state, event);
  if (step.kind !== 'move') return false;
  entry.state = next;
  entry.tracker.enter(next.kind, event.kind);
  if (step.read === 'keep') return true;
  entry.inFlight?.abort.abort();
  entry.inFlight = null;
  if (step.read === 'begin') beginRead(entry);
  return true;
}

function publishChange(entry: ScopeEntry): boolean {
  entry.listed = snapshotOf(entry.state);
  const snapshot = withShownChanges(entry, withPosted(entry, entry.listed));
  if (sameSnapshot(snapshot, entry.snapshot)) return false;
  entry.snapshot = snapshot;
  notify();
  return true;
}

function beginRead(entry: ScopeEntry): void {
  const read: InFlightRead = {
    id: ++entry.readIds,
    abort: new AbortController(),
    stamp: stampFetch(),
    cache: commentThreadListCacheScope(),
  };
  entry.inFlight = read;
  const { docId } = entry.scope;
  void listCommentThreads(docId === null ? {} : { documentId: docId }, {
    signal: read.abort.signal,
    onPage: (threads) => showPage(entry, read, threads),
  }).then((result) => settleRead(entry, read, result));
}

function showPage(entry: ScopeEntry, read: InFlightRead, threads: readonly CommentThread[]): void {
  if (entry.inFlight !== read) return;
  if (dispatch(entry, { kind: 'read-paged', threads })) publishChange(entry);
}

function settleRead(
  entry: ScopeEntry,
  read: InFlightRead,
  result: CommentsResult<readonly CommentThread[]>,
): void {
  const event: ThreadListEvent =
    entry.inFlight !== read
      ? { kind: 'read-superseded' }
      : result.ok
        ? { kind: 'read-succeeded', threads: result.value }
        : { kind: 'read-failed', failure: result };
  const before = entry.listed.threads;
  if (!dispatch(entry, event)) return;
  if (event.kind === 'read-succeeded') {
    const unlisted = entry.posted.filter((thread) => !listsThread(event.threads, thread.id));
    if (unlisted.length !== entry.posted.length) entry.posted = unlisted;
  }
  const cached =
    event.kind === 'read-succeeded'
      ? event.threads
      : event.kind === 'read-failed' && event.failure.reason === 'forbidden'
        ? NO_THREADS
        : null;
  if (cached !== null && read.cache !== null && commentThreadListCacheScope() !== null)
    void writeCachedCommentThreadList(read.cache, entry.scope.docId, cached);
  readShownChanges(entry, read.id, event);
  if (entry.state.kind === 'ready') entry.freshness.confirm(read.stamp);
  else entry.freshness.invalidate();
  const answered = (waiter: Waiter) =>
    waiter.after <= read.id && (waiter.wants === 'settled' || event.kind === 'read-succeeded');
  const waiting = entry.waiters;
  entry.waiters = waiting.filter((waiter) => !answered(waiter));
  publishChange(entry);
  if (event.kind === 'read-succeeded')
    for (const thread of before)
      if (!listsThread(event.threads, thread.id)) forgetThread(thread.id);
  for (const waiter of waiting) if (answered(waiter)) waiter.resolve(entry.listed);
}

function restoreCachedList(entry: ScopeEntry): void {
  const cache = commentThreadListCacheScope();
  if (cache === null) return;
  void readCachedCommentThreadList(cache, entry.scope.docId).then((threads) => {
    if (threads === null || commentThreadListCacheScope() === null) return;
    if (dispatch(entry, { kind: 'restore', threads })) publishChange(entry);
  });
}

function deferUntilSetup(scope: CommentsScope): void {
  awaitingSetup.set(scopeKey(scope.docId), { scope, generation: getBrainScopeGeneration() });
}

function send(entry: ScopeEntry, kind: 'load' | 'refresh'): number {
  const firstReadAfterThis = entry.readIds + 1;
  if (dispatch(entry, { kind })) publishChange(entry);
  return firstReadAfterThis;
}

function request(entry: ScopeEntry, kind: 'load' | 'refresh'): void {
  if (presentedPendingBrain() === null) send(entry, kind);
  else deferUntilSetup(entry.scope);
}

function load(entry: ScopeEntry): void {
  const unread = entry.state.kind === 'idle';
  request(entry, 'load');
  if (unread && entry.state.kind === 'loading') restoreCachedList(entry);
}

function leaveWorkspace(): void {
  for (const entry of entries.values()) {
    dispatch(entry, { kind: 'reset' });
    for (const waiter of entry.waiters) waiter.abandon();
    entry.waiters = [];
  }
  entries.clear();
  const abandoned = shownChanges;
  shownChanges = [];
  deletedThreadIds = [];
  for (const shown of abandoned) shown.tracker.enter('closed', 'abandoned');
}

function entryFor(scope: CommentsScope): ScopeEntry {
  if (entriesWorkspaceId !== scope.workspaceId) {
    const changed = entries.size > 0;
    leaveWorkspace();
    entriesWorkspaceId = scope.workspaceId;
    if (changed) notify();
  }
  const key = scopeKey(scope.docId);
  const existing = entries.get(key);
  if (existing !== undefined) return existing;
  const entry: ScopeEntry = {
    scope: { workspaceId: scope.workspaceId, docId: scope.docId },
    state: THREAD_LIST_IDLE,
    posted: [],
    postedView: null,
    changedView: null,
    listed: IDLE,
    snapshot: IDLE,
    readers: 0,
    readIds: 0,
    inFlight: null,
    waiters: [],
    freshness: createFreshness(BRAIN_CHANGES),
    tracker: trackCommentsTransitions<ThreadListStateKind, ThreadListEventKind>(
      'thread_list',
      'idle',
    ),
  };
  entries.set(key, entry);
  return entry;
}

function refreshInvalidatedScopes(): void {
  for (const entry of entries.values()) {
    if (entry.readers > 0 || entry.inFlight !== null) request(entry, 'refresh');
    else entry.freshness.invalidate();
  }
}

function refreshMissedScopes(): void {
  for (const entry of entries.values())
    if (entry.readers > 0 && entry.inFlight === null && entry.freshness.isDue())
      request(entry, 'refresh');
}

function installInvalidationSubscription(): void {
  if (unsubscribeInvalidations !== undefined || typeof window === 'undefined') return;
  const unsubscribeDocuments = subscribeToDocumentsChanged((channels) => {
    if (channels.includes('comments')) refreshInvalidatedScopes();
  });
  const unsubscribeReturn = subscribeToReturn(refreshMissedScopes);
  unsubscribeInvalidations = () => {
    unsubscribeDocuments();
    unsubscribeReturn();
    unsubscribeInvalidations = undefined;
  };
}

export function getCommentsSnapshot(scope: CommentsScope): CommentsSnapshot {
  if (entriesWorkspaceId !== scope.workspaceId) return IDLE;
  return entries.get(scopeKey(scope.docId))?.snapshot ?? IDLE;
}

function commentsListConfirmed(scope: CommentsScope): boolean {
  if (entriesWorkspaceId !== scope.workspaceId) return false;
  const entry = entries.get(scopeKey(scope.docId));
  return entry !== undefined && !entry.freshness.isDue();
}

export function commentsListLiveness(scope: CommentsScope): CommentsListLiveness {
  return deriveCommentsListLiveness({
    channel: systemChannelState(),
    confirmed: commentsListConfirmed(scope),
  });
}

function subscribeToCommentsListLiveness(listener: () => void): () => void {
  const stopComments = subscribeToComments(listener);
  const stopChannel = subscribeSystemChannel(listener);
  return () => {
    stopComments();
    stopChannel();
  };
}

export function useCommentsListLiveness(docId: string | null): CommentsListLiveness {
  const workspaceId = currentBrainScopeId();
  return useSyncExternalStore(
    subscribeToCommentsListLiveness,
    () => commentsListLiveness({ workspaceId, docId }),
    () => 'unconfirmed',
  );
}

export function subscribeToComments(listener: () => void): () => void {
  listeners.add(listener);
  installInvalidationSubscription();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) unsubscribeInvalidations?.();
  };
}

export function refreshCommentThreads(scope: CommentsScope): Promise<CommentsSnapshot> {
  if (presentedPendingBrain() !== null) {
    deferUntilSetup(scope);
    return Promise.resolve(getCommentsSnapshot(scope));
  }
  const entry = entryFor(scope);
  const after = send(entry, 'refresh');
  return new Promise<CommentsSnapshot>((resolve) => {
    entry.waiters.push({ after, wants: 'settled', resolve, abandon: () => resolve(IDLE) });
  });
}

function waitForRead(entry: ScopeEntry, after: number, signal: AbortSignal): Promise<ListedWait> {
  if (signal.aborted) return Promise.resolve('abandoned');
  return new Promise<ListedWait>((resolve) => {
    const settle = (outcome: ListedWait) => {
      signal.removeEventListener('abort', release);
      resolve(outcome);
    };
    const waiter: Waiter = {
      after,
      wants: 'success',
      resolve: () => settle('listed'),
      abandon: () => settle('abandoned'),
    };
    const release = () => {
      entry.waiters = entry.waiters.filter((candidate) => candidate !== waiter);
      waiter.abandon();
    };
    signal.addEventListener('abort', release, { once: true });
    entry.waiters.push(waiter);
  });
}

function withoutPosted(entry: ScopeEntry, threadId: string): readonly CommentThread[] {
  return entry.posted.filter((posted) => posted.id !== threadId);
}

export function showPostedCommentThread(thread: CommentThread): void {
  for (const entry of entries.values()) {
    if (entry.scope.docId !== null && entry.scope.docId !== thread.documentId) continue;
    entry.posted = [...withoutPosted(entry, thread.id), thread];
    publishChange(entry);
  }
}

export function forgetPostedCommentThread(threadId: string): void {
  for (const entry of entries.values()) {
    const kept = withoutPosted(entry, threadId);
    if (kept.length === entry.posted.length) continue;
    entry.posted = kept;
    publishChange(entry);
  }
}

function changedThread(thread: CommentThread, change: CommentThreadChange): CommentThread | null {
  switch (change.kind) {
    case 'resolve':
      return { ...thread, status: 'resolved' };
    case 'reopen':
      return { ...thread, status: 'open' };
    case 'delete-thread':
      return null;
    case 'delete-message':
      return {
        ...thread,
        messages: thread.messages.filter((message) => message.id !== change.messageId),
      };
  }
}

function showsIn(shown: ShownChange, entry: ScopeEntry): boolean {
  return shown.state.kind === 'shown' || shown.awaiting.has(entry);
}

function changedThreads(
  listed: readonly CommentThread[],
  changes: readonly ShownChange[],
): readonly CommentThread[] {
  const threads: CommentThread[] = [];
  for (const thread of listed) {
    let shown: CommentThread | null = thread;
    for (const { threadId, change } of changes)
      if (shown !== null && shown.id === threadId) shown = changedThread(shown, change);
    if (shown !== null) threads.push(shown);
  }
  const unchanged =
    threads.length === listed.length && threads.every((thread, index) => thread === listed[index]);
  return unchanged ? listed : threads;
}

function withShownChanges(entry: ScopeEntry, snapshot: CommentsSnapshot): CommentsSnapshot {
  if (shownChanges.length === 0) return snapshot;
  let view = entry.changedView;
  if (view === null || view.listed !== snapshot.threads || view.changes !== shownChanges) {
    view = {
      listed: snapshot.threads,
      changes: shownChanges,
      threads: changedThreads(
        snapshot.threads,
        shownChanges.filter((shown) => showsIn(shown, entry)),
      ),
    };
    entry.changedView = view;
  }
  return view.threads === snapshot.threads ? snapshot : { ...snapshot, threads: view.threads };
}

function publishShownChanges(next: readonly ShownChange[], deletedChanged = false): void {
  shownChanges = next;
  let announced = false;
  for (const entry of entries.values()) announced = publishChange(entry) || announced;
  if (deletedChanged && !announced) notify();
}

function deleteConfirmed({ state, listedWithout }: ShownChange): boolean {
  return listedWithout || (state.kind === 'waiting' && state.answer === 'applied');
}

function dropUnconfirmedDelete(shown: ShownChange): boolean {
  if (shown.change.kind !== 'delete-thread' || deleteConfirmed(shown)) return false;
  deletedThreadIds = deletedThreadIds.filter((threadId) => threadId !== shown.threadId);
  return true;
}

function stepShownChange(shown: ShownChange, event: ThreadChangeEvent): boolean {
  if (!shownChanges.includes(shown)) return false;
  const { step, next } = stepThreadChange(shown.state, event);
  if (step.kind === 'refuse') {
    shown.tracker.refused(event.kind, step.refusal);
    return false;
  }
  if (next === null) {
    const dropped = dropUnconfirmedDelete(shown);
    publishShownChanges(
      shownChanges.filter((candidate) => candidate !== shown),
      dropped,
    );
    shown.tracker.enter('closed', event.kind);
    return true;
  }
  shown.state = next;
  shown.tracker.enter(threadChangeLabel(next), event.kind);
  return true;
}

function settleWhenRead(shown: ShownChange): void {
  if (shown.awaiting.size === 0) stepShownChange(shown, { kind: 'settled' });
  else publishShownChanges([...shownChanges]);
}

function readShownChanges(entry: ScopeEntry, readId: number, event: ThreadListEvent): void {
  if (event.kind !== 'read-succeeded' && event.kind !== 'read-failed') return;
  for (const shown of shownChanges) {
    const after = shown.awaiting.get(entry);
    if (shown.state.kind !== 'waiting' || after === undefined || readId < after) continue;
    if (event.kind === 'read-failed' && shown.state.answer === 'applied') continue;
    shown.awaiting.delete(entry);
    if (
      event.kind === 'read-succeeded' &&
      shown.change.kind === 'delete-thread' &&
      !listsThread(event.threads, shown.threadId)
    ) {
      shown.listedWithout = true;
      forgetPostedCommentThread(shown.threadId);
    }
    settleWhenRead(shown);
  }
}

function releaseShownChanges(entry: ScopeEntry): void {
  for (const shown of shownChanges)
    if (shown.state.kind === 'waiting' && shown.awaiting.delete(entry)) settleWhenRead(shown);
}

function awaitLists(shown: ShownChange): void {
  for (const entry of entries.values()) {
    if (entry.readers === 0) continue;
    if (entry.scope.docId !== null && entry.scope.docId !== shown.docId) continue;
    shown.awaiting.set(entry, entry.readIds + 1);
  }
  const { acting } = shown;
  if (!shown.awaiting.has(acting) && entries.get(scopeKey(acting.scope.docId)) === acting)
    request(acting, 'refresh');
  for (const entry of shown.awaiting.keys()) request(entry, 'refresh');
  settleWhenRead(shown);
}

export function showCommentThreadChange(
  scope: CommentsScope,
  thread: Pick<CommentThread, 'id' | 'documentId'>,
  change: CommentThreadChange,
): ShownCommentThreadChange {
  const state: ThreadChangeState = { kind: 'shown', change: change.kind };
  const shown: ShownChange = {
    acting: entryFor(scope),
    threadId: thread.id,
    docId: thread.documentId,
    change,
    state,
    awaiting: new Map(),
    listedWithout: false,
    tracker: trackCommentsTransitions<ThreadChangeLabel, ThreadChangeEventKind>(
      'thread_change',
      threadChangeLabel(state),
    ),
  };
  const added = change.kind === 'delete-thread' && !deletedThreadIds.includes(thread.id);
  if (added) deletedThreadIds = [...deletedThreadIds, thread.id];
  publishShownChanges([...shownChanges, shown], added);
  return {
    answered: (answer) => {
      if (!stepShownChange(shown, { kind: answer })) return;
      awaitLists(shown);
      if (answer === 'applied' && change.kind === 'delete-thread')
        forgetPostedCommentThread(thread.id);
    },
    failed: () => {
      stepShownChange(shown, { kind: 'failed' });
    },
    listed: (signal) => {
      const { acting } = shown;
      if (entries.get(scopeKey(acting.scope.docId)) !== acting) return Promise.resolve('abandoned');
      return waitForRead(acting, shown.awaiting.get(acting) ?? acting.readIds + 1, signal);
    },
  };
}

export function useDeletedCommentThreadIds(): readonly string[] {
  return useSyncExternalStore(
    subscribeToComments,
    () => deletedThreadIds,
    () => deletedThreadIds,
  );
}

function revisit(entry: ScopeEntry): void {
  const { state } = entry;
  if (state.kind === 'idle') load(entry);
  else if ((state.kind === 'ready' || state.kind === 'failed') && entry.freshness.isDue())
    request(entry, 'refresh');
}

export function retainCommentThreads(scope: CommentsScope): () => void {
  const entry = entryFor(scope);
  entry.readers += 1;
  if (entry.readers === 1) {
    revisit(entry);
    notifyLoadedScopes();
  }
  return () => {
    if (entries.get(scopeKey(scope.docId)) !== entry) return;
    entry.readers -= 1;
    if (entry.readers > 0) return;
    releaseShownChanges(entry);
    notifyLoadedScopes();
  };
}

registerBrainScopeReset(() => {
  awaitingSetup.clear();
  const changed = entries.size > 0;
  leaveWorkspace();
  entriesWorkspaceId = undefined;
  if (changed) notify();
});

subscribePresentedPendingBrain(() => {
  if (awaitingSetup.size === 0 || presentedPendingBrain() !== null) return;
  const awaited = [...awaitingSetup.values()];
  awaitingSetup.clear();
  queueMicrotask(() => {
    for (const { scope, generation } of awaited)
      if (generation === getBrainScopeGeneration() && scope.workspaceId === currentBrainScopeId())
        load(entryFor(scope));
  });
});

const SETTING_UP: CommentsSnapshot = {
  status: 'ready',
  threads: NO_THREADS,
  refreshing: false,
  failure: null,
};

export function useCommentThreads(
  docId: string | null,
  { enabled = true }: { readonly enabled?: boolean } = {},
): CommentsSnapshot {
  const workspaceId = currentBrainScopeId();
  const settingUp = usePresentedPendingBrain() !== null;
  useEffect(() => {
    if (settingUp || !enabled) return undefined;
    return retainCommentThreads({ workspaceId, docId });
  }, [docId, workspaceId, settingUp, enabled]);

  const snapshot = useSyncExternalStore(
    subscribeToComments,
    () => getCommentsSnapshot({ workspaceId, docId }),
    () => IDLE,
  );
  return settingUp ? SETTING_UP : snapshot;
}

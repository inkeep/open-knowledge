import type { SiteFailureReason, SitePage, SiteResult } from '@/lib/publish/site-api';
import {
  IDLE_ATTEMPT,
  type PublishAttempt,
  type PublishAttemptEvent,
  transitionPublishAttempt,
} from './publish-attempt-state';
import type { PublishMachineName, PublishTransition } from './publish-telemetry';

export type PublicationPage = Readonly<
  Pick<
    SitePage,
    | 'id'
    | 'documentId'
    | 'url'
    | 'liveSnapshotId'
    | 'lastSnapshotId'
    | 'liveSourceHash'
    | 'publishedAt'
  > &
    (Pick<SitePage, 'status' | 'title'> | { readonly status: 'published'; readonly title: null })
>;

export type SiteReadState =
  | { readonly kind: 'unread'; readonly reading: number | null }
  | {
      readonly kind: 'unreadable';
      readonly reason: SiteFailureReason;
      readonly reading: number | null;
    }
  | {
      readonly kind: 'read';
      readonly page: PublicationPage | null;
      readonly version: number;
      readonly reading: number | null;
    };

export interface PublishSiteState {
  readonly pageReads: ReadonlyMap<string, SiteReadState>;
  readonly attempts: ReadonlyMap<string, PublishAttempt>;
}

export type SiteReadEvent =
  | { readonly kind: 'page-read-started'; readonly read: number }
  | {
      readonly kind: 'page-read-answered';
      readonly read: number;
      readonly answer: SiteResult<SitePage | null>;
    }
  | { readonly kind: 'page-read-abandoned'; readonly read: number };

export type PublishSiteEvent =
  | (SiteReadEvent & { readonly docId: string })
  | { readonly kind: 'page-closed'; readonly docId: string }
  | {
      readonly kind: 'unpublish-answered';
      readonly page: SitePage;
      readonly docId: string;
      readonly liveSnapshotId: string | null;
    }
  | {
      readonly kind: 'snapshot-live';
      readonly docId: string;
      readonly snapshotId: string;
      readonly url: string;
      readonly readVersion: number;
    }
  | { readonly kind: 'attempt'; readonly docId: string; readonly event: PublishAttemptEvent };

export type PublishAccess =
  | { readonly kind: 'refused' }
  | { readonly kind: 'loading' }
  | {
      readonly kind: 'unreadable';
      readonly reason: SiteFailureReason;
      readonly retrying: boolean;
    }
  | { readonly kind: 'ready' };

export const UNREAD_SITE: SiteReadState = { kind: 'unread', reading: null };

export const INITIAL_PUBLISH_SITE: PublishSiteState = {
  pageReads: new Map(),
  attempts: new Map(),
};

export function pageReadOf(state: PublishSiteState, docId: string): SiteReadState {
  return state.pageReads.get(docId) ?? UNREAD_SITE;
}

export function readVersionOf(read: SiteReadState): number {
  return read.kind === 'read' ? read.version : 0;
}

function confirmedPage(read: SiteReadState, page: PublicationPage | null): SiteReadState {
  return { kind: 'read', page, version: readVersionOf(read) + 1, reading: null };
}

export function transitionSiteRead(state: SiteReadState, event: SiteReadEvent): SiteReadState {
  switch (event.kind) {
    case 'page-read-started':
      return { ...state, reading: event.read };
    case 'page-read-answered': {
      if (state.reading !== event.read) return state;
      const { answer } = event;
      if (answer.ok)
        return { kind: 'read', page: answer.value, version: event.read, reading: null };
      if (state.kind === 'read') return { ...state, reading: null };
      return { kind: 'unreadable', reason: answer.reason, reading: null };
    }
    case 'page-read-abandoned':
      return state.reading === event.read ? { ...state, reading: null } : state;
    default:
      return event satisfies never;
  }
}

export function attemptOf(state: PublishSiteState, docId: string): PublishAttempt {
  return state.attempts.get(docId) ?? IDLE_ATTEMPT;
}

function withAttempt(
  attempts: ReadonlyMap<string, PublishAttempt>,
  docId: string,
  attempt: PublishAttempt,
): ReadonlyMap<string, PublishAttempt> {
  const next = new Map(attempts);
  if (attempt.kind === 'idle' && attempt.ended === null) next.delete(docId);
  else next.set(docId, attempt);
  return next;
}

export function transitionPublishSite(
  state: PublishSiteState,
  event: PublishSiteEvent,
): PublishSiteState {
  if (event.kind === 'attempt') {
    const before = attemptOf(state, event.docId);
    const after = transitionPublishAttempt(before, event.event);
    return after === before
      ? state
      : { ...state, attempts: withAttempt(state.attempts, event.docId, after) };
  }

  const read = pageReadOf(state, event.docId);
  const page = read.kind === 'read' ? read.page : null;
  const withRead = (next: SiteReadState): PublishSiteState =>
    next === read
      ? state
      : { ...state, pageReads: new Map(state.pageReads).set(event.docId, next) };

  switch (event.kind) {
    case 'page-closed': {
      if (!state.pageReads.has(event.docId)) return state;
      const pageReads = new Map(state.pageReads);
      pageReads.delete(event.docId);
      return { ...state, pageReads };
    }
    case 'page-read-started':
    case 'page-read-answered':
    case 'page-read-abandoned':
      return withRead(transitionSiteRead(read, event));
    case 'unpublish-answered':
      if (page === null || page.liveSnapshotId !== event.liveSnapshotId) return state;
      return withRead(confirmedPage(read, event.page));
    case 'snapshot-live': {
      if (read.kind !== 'read') return state;
      const attempt = attemptOf(state, event.docId);
      if (attempt.kind !== 'building' || attempt.build.snapshotId !== event.snapshotId)
        return state;
      const { build } = attempt;
      if (
        page?.liveSnapshotId === event.snapshotId &&
        (page.status === 'published' || page.status === 'publishing')
      )
        return read.reading === null ? state : withRead({ ...read, reading: null });
      if (
        read.version !== event.readVersion &&
        !(page?.status === 'publishing' && page.lastSnapshotId === event.snapshotId)
      )
        return state;
      const confirmed: PublicationPage = {
        id: build.pageId,
        documentId: event.docId,
        url: event.url,
        status: 'published',
        liveSnapshotId: event.snapshotId,
        lastSnapshotId: event.snapshotId,
        liveSourceHash: null,
        publishedAt: null,
        title: null,
      };
      return withRead(confirmedPage(read, confirmed));
    }
    default:
      return event satisfies never;
  }
}

export function publishAccessOf(
  canPublish: boolean | undefined,
  site: SiteReadState,
): PublishAccess {
  if (site.kind === 'unreadable')
    return { kind: 'unreadable', reason: site.reason, retrying: site.reading !== null };
  if (canPublish === undefined || site.kind !== 'read') return { kind: 'loading' };
  return { kind: canPublish ? 'ready' : 'refused' };
}

export interface PublishSiteMove {
  readonly machine: PublishMachineName;
  readonly key: string;
  readonly trigger: PublishSiteEvent['kind'] | PublishAttemptEvent['kind'];
  readonly from: string;
  readonly to: string;
  readonly reason: string | null;
  readonly snapshotId: string | null;
}

function attemptSnapshotOf(attempt: PublishAttempt): string | null {
  switch (attempt.kind) {
    case 'building':
    case 'live':
      return attempt.build.snapshotId;
    case 'idle':
    case 'failed':
    case 'unconfirmed':
      return attempt.ended?.snapshotId ?? null;
    case 'preparing':
      return null;
    default:
      return attempt satisfies never;
  }
}

function attemptReasonOf(attempt: PublishAttempt): string | null {
  if (attempt.kind === 'unconfirmed') return attempt.cause;
  if (attempt.kind !== 'failed') return null;
  const { failure } = attempt;
  switch (failure.kind) {
    case 'refused':
      return `refused:${failure.reason}`;
    case 'build-failed':
      return `build-failed:${failure.errorCode ?? 'none'}`;
    case 'not-sent':
    case 'app-outdated':
      return failure.kind;
    default:
      return failure satisfies never;
  }
}

export function publishSiteMovesOf(
  before: PublishSiteState,
  after: PublishSiteState,
  event: PublishSiteEvent,
): readonly PublishSiteMove[] {
  if (event.kind === 'attempt') {
    const from = attemptOf(before, event.docId);
    const to = attemptOf(after, event.docId);
    if (from.kind === to.kind) return [];
    return [
      {
        machine: 'attempt',
        key: event.docId,
        trigger: event.event.kind,
        from: from.kind,
        to: to.kind,
        reason: attemptReasonOf(to),
        snapshotId: attemptSnapshotOf(to) ?? attemptSnapshotOf(from),
      },
    ];
  }
  if (event.kind === 'page-closed') return [];
  const from = pageReadOf(before, event.docId);
  const to = pageReadOf(after, event.docId);
  if (from.kind !== to.kind)
    return [
      {
        machine: 'page_read',
        key: event.docId,
        trigger: event.kind,
        from: from.kind,
        to: to.kind,
        reason: to.kind === 'unreadable' ? to.reason : null,
        snapshotId: null,
      },
    ];
  return [];
}

export interface PublishSiteStore {
  getSnapshot(): PublishSiteState;
  send(event: PublishSiteEvent): PublishSiteState;
  subscribe(listener: () => void): () => void;
}

export interface PublishSiteStoreOptions {
  readonly onTransition?: (transition: PublishTransition) => void;
  readonly now?: () => number;
}

export function createPublishSiteStore(options: PublishSiteStoreOptions = {}): PublishSiteStore {
  const now = options.now ?? (() => performance.now());
  let state = INITIAL_PUBLISH_SITE;
  const listeners = new Set<() => void>();
  const createdAt = now();
  const enteredAt = new Map<string, number>();
  const report = (moves: readonly PublishSiteMove[]) => {
    for (const { key, ...move } of moves) {
      const at = now();
      const durationMs = Math.round(at - (enteredAt.get(`${move.machine}:${key}`) ?? createdAt));
      enteredAt.set(`${move.machine}:${key}`, at);
      options.onTransition?.({ ...move, durationMs });
    }
  };
  return {
    getSnapshot: () => state,
    send(event) {
      const next = transitionPublishSite(state, event);
      if (next === state) return state;
      if (event.kind === 'page-read-started' && !state.pageReads.has(event.docId))
        enteredAt.set(`page_read:${event.docId}`, now());
      if (event.kind === 'page-closed') enteredAt.delete(`page_read:${event.docId}`);
      const moves = publishSiteMovesOf(state, next, event);
      state = next;
      report(moves);
      for (const listener of listeners) listener();
      return state;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

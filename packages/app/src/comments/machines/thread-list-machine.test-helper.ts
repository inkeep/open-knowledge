import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import type { CommentsFailure } from '../v1-client';
import type {
  ThreadListEvent,
  ThreadListEventKind,
  ThreadListState,
  ThreadListStateKind,
} from './thread-list-machine';

function thread(threadId: string): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: threadId,
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    target: { kind: 'text', quote: null, prefix: null, suffix: null },
    visibility: 'shared',
    createdBy: { id: 'principal-1', name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: new Date(1000).toISOString(),
    updatedAt: null,
    path: null,
    passage: null,
    messages: [],
  };
}

export const kept = [thread('kept')];
export const fresh = [thread('fresh')];
export const stored = [thread('stored')];
export const paged = [thread('paged')];
export const unavailable: CommentsFailure = {
  ok: false,
  reason: 'unavailable',
  status: 503,
  source: 'api',
};
export const refused: CommentsFailure = {
  ok: false,
  reason: 'forbidden',
  status: 403,
  source: 'api',
};

export const STATES: Record<ThreadListStateKind, ThreadListState> = {
  idle: { kind: 'idle' },
  loading: { kind: 'loading' },
  'loading-restarted': { kind: 'loading-restarted' },
  'loading-trailed': { kind: 'loading-trailed' },
  ready: { kind: 'ready', threads: kept },
  refreshing: { kind: 'refreshing', threads: kept, failure: null },
  'refreshing-restarted': { kind: 'refreshing-restarted', threads: kept, failure: unavailable },
  'refreshing-trailed': { kind: 'refreshing-trailed', threads: kept, failure: null },
  failed: { kind: 'failed', threads: kept, failure: unavailable },
  cached: { kind: 'cached', threads: kept },
  'cached-restarted': { kind: 'cached-restarted', threads: kept },
  'cached-trailed': { kind: 'cached-trailed', threads: kept },
};

export const EVENTS: Record<ThreadListEventKind, ThreadListEvent> = {
  load: { kind: 'load' },
  refresh: { kind: 'refresh' },
  'read-succeeded': { kind: 'read-succeeded', threads: fresh },
  'read-failed': { kind: 'read-failed', failure: refused },
  'read-superseded': { kind: 'read-superseded' },
  reset: { kind: 'reset' },
  restore: { kind: 'restore', threads: stored },
  'read-paged': { kind: 'read-paged', threads: paged },
};

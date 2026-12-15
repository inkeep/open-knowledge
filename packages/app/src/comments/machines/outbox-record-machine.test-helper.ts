import type { CommentOutboxRecord } from '../comment-draft-repository';
import {
  classifyOutboxRecord,
  type OutboxRecordEvent,
  type OutboxRecordEventKind,
  type OutboxRecordStateKind,
  type OutboxRecordTarget,
} from './outbox-record-machine';

export const NOW = 1_000_000;

export function stored(overrides: Partial<CommentOutboxRecord> = {}): CommentOutboxRecord {
  return {
    schemaVersion: 1,
    account: '["backend","me"]',
    scope: '["backend","me","workspace","main"]',
    operation: {
      kind: 'create',
      operationId: 'operation-1',
      clientCreatedAt: 1,
      payload: {
        documentId: 'doc',
        target: { kind: 'document' },
        visibility: 'shared',
        body: 'hi',
      },
    },
    draftId: 'draft-1',
    docId: 'doc',
    status: 'queued',
    attemptMarkers: true,
    attempts: 0,
    nextAttemptAt: NOW,
    lastStatus: null,
    threadId: null,
    ...overrides,
  };
}

export const claim = { holder: 'tab-1', until: NOW + 90_000 };

export const STATES: Record<OutboxRecordStateKind, CommentOutboxRecord> = {
  queued: stored(),
  sending: stored({ schemaVersion: 2, status: 'attempting', attempts: 1, claim }),
  waiting: stored({ status: 'unknown', attempts: 1, lastStatus: 503, nextAttemptAt: NOW + 2000 }),
  'signed-out': stored({ status: 'blocked', attempts: 1, lastStatus: 401 }),
  stopped: stored({ schemaVersion: 2, status: 'unknown', attempts: 8, parked: 'retries' }),
  failed: stored({ status: 'failed', attempts: 1, lastStatus: 403 }),
  posted: stored({ status: 'confirmed', threadId: 'thread-1', lastStatus: 200 }),
};

export const EVENTS: Record<OutboxRecordEventKind, OutboxRecordEvent> = {
  claimed: {
    kind: 'claimed',
    holder: 'tab-1',
    until: NOW + 90_000,
    counted: true,
    check: undefined,
  },
  applied: { kind: 'applied', threadId: 'thread-1', at: NOW, handoff: false },
  absent: { kind: 'absent' },
  refused: { kind: 'refused', check: undefined, lastStatus: 403, at: NOW },
  paused: { kind: 'paused', check: undefined, at: NOW + 2000 },
  deferred: {
    kind: 'deferred',
    status: 'unknown',
    check: undefined,
    lastStatus: 503,
    at: NOW + 2000,
  },
  'gave-up': { kind: 'gave-up', check: 'read-back', lastStatus: 503, at: NOW + 2000 },
  held: { kind: 'held', check: undefined, uncount: false, lastStatus: 409, at: NOW },
  'held-signed-out': { kind: 'held-signed-out', check: undefined, uncount: true, at: NOW },
  disconnected: { kind: 'disconnected', check: undefined, uncount: true, at: NOW + 4000 },
  'storage-full': { kind: 'storage-full', check: undefined, lastStatus: 507, at: NOW },
  'check-claimed': { kind: 'check-claimed', holder: 'tab-1', until: NOW + 90_000 },
  'check-released': { kind: 'check-released', uncount: false },
  listed: { kind: 'listed' },
  gone: { kind: 'gone' },
  'list-failed': { kind: 'list-failed', lastStatus: 503, at: NOW + 2000, park: false },
  'anchor-settled': { kind: 'anchor-settled', at: NOW },
  'user-retry': { kind: 'user-retry', at: NOW },
  'user-discard': { kind: 'user-discard' },
  replaced: { kind: 'replaced' },
};

export const EXITS = ['removed'] as const satisfies readonly Exclude<
  OutboxRecordTarget,
  OutboxRecordStateKind
>[];

export function landedKind(next: CommentOutboxRecord | null): OutboxRecordTarget {
  return next === null ? 'removed' : classifyOutboxRecord(next).kind;
}

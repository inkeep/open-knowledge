import type { CommentOperation } from '@inkeep/openknowledge-core/comments-api';
import { isResourceIdOfUuid, isSameResourceId } from '@inkeep/openknowledge-core/resource-ids';
import type { CommentOutboxRecord } from '../comment-draft-repository';

export const PARK_AFTER_ATTEMPTS = 8;

export const SIGNED_OUT_STATUS = 401;

export type OutboxCheck = NonNullable<CommentOutboxRecord['unconfirmed']>;

export type OutboxWaitCause = 'unanswered' | 'retryable' | 'paced' | 'held';

export type OutboxStopReason = 'retries' | 'absent' | 'storage-full';

export type OutboxRecordState =
  | { readonly kind: 'queued' }
  | {
      readonly kind: 'sending';
      readonly holder: string | null;
      readonly until: number;
      readonly check: OutboxCheck | null;
    }
  | {
      readonly kind: 'waiting';
      readonly cause: OutboxWaitCause;
      readonly at: number;
      readonly check: OutboxCheck | null;
    }
  | { readonly kind: 'signed-out'; readonly check: OutboxCheck | null }
  | { readonly kind: 'stopped'; readonly why: OutboxStopReason; readonly check: OutboxCheck | null }
  | { readonly kind: 'failed' }
  | {
      readonly kind: 'posted';
      readonly threadId: string | null;
      readonly awaiting: 'list' | 'anchor-handoff';
      readonly at: number;
      readonly checking: string | null;
      readonly stopped: boolean;
      readonly signedOut: boolean;
    };

export type OutboxRecordStateKind = OutboxRecordState['kind'];

function waitCause(record: CommentOutboxRecord): OutboxWaitCause {
  if (record.lastStatus === 429) return 'paced';
  if (record.status === 'blocked') return 'held';
  return record.lastStatus === null ? 'unanswered' : 'retryable';
}

export function classifyOutboxRecord(record: CommentOutboxRecord): OutboxRecordState {
  const check = record.unconfirmed ?? null;
  switch (record.status) {
    case 'queued':
      return { kind: 'queued' };
    case 'attempting':
      return {
        kind: 'sending',
        holder: record.claim?.holder ?? null,
        until: record.claim?.until ?? 0,
        check,
      };
    case 'blocked':
      return record.lastStatus === SIGNED_OUT_STATUS
        ? { kind: 'signed-out', check }
        : { kind: 'waiting', cause: waitCause(record), at: record.nextAttemptAt, check };
    case 'unknown':
      if (record.parked !== undefined)
        return {
          kind: 'stopped',
          why: record.lastRefusal === 'project-storage-full' ? 'storage-full' : record.parked,
          check,
        };
      return { kind: 'waiting', cause: waitCause(record), at: record.nextAttemptAt, check };
    case 'failed':
      return { kind: 'failed' };
    case 'confirmed':
      return {
        kind: 'posted',
        threadId: record.threadId,
        awaiting:
          record.operation.kind !== 'reply' && record.anchorState === 'pending'
            ? 'anchor-handoff'
            : 'list',
        at: record.nextAttemptAt,
        checking: record.claim?.holder ?? null,
        stopped: record.parked === 'retries',
        signedOut: record.lastStatus === SIGNED_OUT_STATUS,
      };
  }
}

interface AnswerFacts {
  readonly check: OutboxCheck | undefined;
  readonly lastStatus: number | null;
  readonly at: number;
}

export type OutboxRecordEvent =
  | {
      readonly kind: 'claimed';
      readonly holder: string;
      readonly until: number;
      readonly counted: boolean;
      readonly check: OutboxCheck | undefined;
    }
  | {
      readonly kind: 'applied';
      readonly threadId: string;
      readonly at: number;
      readonly handoff: boolean;
    }
  | { readonly kind: 'absent' }
  | ({ readonly kind: 'refused'; readonly refusal?: 'not-author' } & AnswerFacts)
  | ({ readonly kind: 'paused' } & Omit<AnswerFacts, 'lastStatus'>)
  | ({ readonly kind: 'deferred'; readonly status: 'blocked' | 'unknown' } & AnswerFacts)
  | ({ readonly kind: 'gave-up' } & AnswerFacts)
  | ({ readonly kind: 'held'; readonly uncount: boolean } & AnswerFacts)
  | ({ readonly kind: 'held-signed-out'; readonly uncount: boolean } & Omit<
      AnswerFacts,
      'lastStatus'
    >)
  | {
      readonly kind: 'disconnected';
      readonly check: OutboxCheck | undefined;
      readonly uncount: boolean;
      readonly at: number;
    }
  | ({ readonly kind: 'storage-full' } & AnswerFacts)
  | { readonly kind: 'check-claimed'; readonly holder: string; readonly until: number }
  | { readonly kind: 'check-released'; readonly uncount: boolean }
  | { readonly kind: 'listed' }
  | { readonly kind: 'gone' }
  | {
      readonly kind: 'list-failed';
      readonly lastStatus: number | null;
      readonly at: number;
      readonly park: boolean;
    }
  | { readonly kind: 'anchor-settled'; readonly at: number }
  | { readonly kind: 'user-retry'; readonly at: number }
  | { readonly kind: 'user-discard' }
  | { readonly kind: 'replaced' };

export type OutboxRecordEventKind = OutboxRecordEvent['kind'];

export type OutboxRecordTarget = OutboxRecordStateKind | 'removed';

export type OutboxRecordRefusal =
  | 'not-sending'
  | 'not-posted'
  | 'not-claimable'
  | 'in-flight'
  | 'final';

export type OutboxRecordStep =
  | { readonly kind: 'move'; readonly to: OutboxRecordTarget }
  | { readonly kind: 'refuse'; readonly refusal: OutboxRecordRefusal };

const move = (to: OutboxRecordTarget): OutboxRecordStep => ({ kind: 'move', to });
const refuse = (refusal: OutboxRecordRefusal): OutboxRecordStep => ({ kind: 'refuse', refusal });

const answer = (
  to: OutboxRecordTarget,
): Readonly<Record<OutboxRecordStateKind, OutboxRecordStep>> => ({
  queued: refuse('not-sending'),
  sending: move(to),
  waiting: refuse('not-sending'),
  'signed-out': refuse('not-sending'),
  stopped: refuse('not-sending'),
  failed: refuse('not-sending'),
  posted: refuse('not-sending'),
});

const check = (
  to: OutboxRecordTarget,
): Readonly<Record<OutboxRecordStateKind, OutboxRecordStep>> => ({
  queued: refuse('not-posted'),
  sending: refuse('not-posted'),
  waiting: refuse('not-posted'),
  'signed-out': refuse('not-posted'),
  stopped: refuse('not-posted'),
  failed: refuse('not-posted'),
  posted: move(to),
});

export const OUTBOX_RECORD_TRANSITIONS: Readonly<
  Record<OutboxRecordEventKind, Readonly<Record<OutboxRecordStateKind, OutboxRecordStep>>>
> = {
  claimed: {
    queued: move('sending'),
    sending: move('sending'),
    waiting: move('sending'),
    'signed-out': move('sending'),
    stopped: refuse('not-claimable'),
    failed: refuse('final'),
    posted: refuse('not-claimable'),
  },
  applied: answer('posted'),
  absent: answer('stopped'),
  refused: answer('failed'),
  paused: answer('signed-out'),
  deferred: answer('waiting'),
  'gave-up': answer('stopped'),
  held: answer('waiting'),
  'held-signed-out': answer('signed-out'),
  disconnected: answer('waiting'),
  'storage-full': answer('stopped'),
  'check-claimed': check('posted'),
  'check-released': check('posted'),
  listed: check('removed'),
  gone: check('removed'),
  'list-failed': check('posted'),
  'anchor-settled': check('posted'),
  'user-retry': {
    queued: refuse('in-flight'),
    sending: refuse('in-flight'),
    waiting: move('waiting'),
    'signed-out': move('waiting'),
    stopped: move('waiting'),
    failed: refuse('final'),
    posted: move('posted'),
  },
  'user-discard': {
    queued: move('removed'),
    sending: refuse('in-flight'),
    waiting: move('removed'),
    'signed-out': move('removed'),
    stopped: move('removed'),
    failed: move('removed'),
    posted: move('removed'),
  },
  replaced: {
    queued: move('removed'),
    sending: refuse('in-flight'),
    waiting: move('removed'),
    'signed-out': move('removed'),
    stopped: move('removed'),
    failed: move('removed'),
    posted: move('removed'),
  },
};

function withCheck(
  record: CommentOutboxRecord,
  next: OutboxCheck | undefined,
): CommentOutboxRecord {
  const { unconfirmed: _previous, ...rest } = record;
  return next === undefined ? rest : { ...rest, unconfirmed: next };
}

function released(record: CommentOutboxRecord): CommentOutboxRecord {
  const { claim: _claim, ...rest } = record;
  return rest;
}

function withoutAnchorHandoff(record: CommentOutboxRecord): CommentOutboxRecord {
  const { anchorState: _anchorState, ...rest } = record;
  return rest;
}

type AnswerEvent = Extract<
  OutboxRecordEvent,
  {
    kind:
      | 'absent'
      | 'refused'
      | 'paused'
      | 'deferred'
      | 'gave-up'
      | 'held'
      | 'held-signed-out'
      | 'disconnected'
      | 'storage-full';
  }
>;

function recordAnswer(record: CommentOutboxRecord, event: AnswerEvent): CommentOutboxRecord {
  const settled = released(record);
  switch (event.kind) {
    case 'absent':
      return {
        ...withCheck(settled, undefined),
        status: 'unknown',
        parked: 'absent',
        lastStatus: 404,
      };
    case 'refused':
    case 'deferred':
    case 'gave-up':
      return {
        ...withCheck(settled, event.check),
        status:
          event.kind === 'refused'
            ? 'failed'
            : event.kind === 'deferred'
              ? event.status
              : 'unknown',
        lastStatus: event.lastStatus,
        nextAttemptAt: event.at,
        ...(event.kind === 'gave-up' ? { parked: 'retries' as const } : {}),
        ...(event.kind === 'refused' && event.refusal !== undefined
          ? { lastRefusal: event.refusal }
          : {}),
      };
    case 'paused':
      return {
        ...withCheck(settled, event.check),
        status: 'blocked',
        lastStatus: SIGNED_OUT_STATUS,
        nextAttemptAt: event.at,
      };
    case 'held':
    case 'held-signed-out':
      return {
        ...withCheck(settled, event.check),
        status: 'blocked',
        attempts: event.uncount ? settled.attempts - 1 : settled.attempts,
        lastStatus: event.kind === 'held' ? event.lastStatus : SIGNED_OUT_STATUS,
        nextAttemptAt: event.at,
      };
    case 'disconnected':
      return {
        ...withCheck(settled, event.check),
        status: 'unknown',
        attempts: event.uncount ? settled.attempts - 1 : settled.attempts,
        lastStatus: null,
        nextAttemptAt: event.at,
      };
    case 'storage-full':
      return {
        ...withCheck(settled, event.check),
        status: 'unknown',
        parked: 'retries',
        lastRefusal: 'project-storage-full',
        lastStatus: event.lastStatus,
        nextAttemptAt: event.at,
      };
  }
}

function reopen(record: CommentOutboxRecord, at: number): CommentOutboxRecord {
  const { parked: _parked, lastRefusal: _lastRefusal, ...rest } = record;
  return {
    ...rest,
    status: record.status === 'blocked' ? 'unknown' : record.status,
    ...(record.status === 'confirmed' ? { attempts: 0, lastStatus: null } : {}),
    nextAttemptAt: at,
  };
}

function enter(record: CommentOutboxRecord, event: OutboxRecordEvent): CommentOutboxRecord | null {
  switch (event.kind) {
    case 'claimed':
      return {
        ...withCheck(record, event.check),
        status: 'attempting',
        attemptMarkers: true,
        claim: { holder: event.holder, until: event.until },
        attempts: event.counted ? record.attempts + 1 : record.attempts,
      };
    case 'applied': {
      const confirmed: CommentOutboxRecord = {
        ...withCheck(released(record), undefined),
        status: 'confirmed',
        attempts: 0,
        nextAttemptAt: event.at,
        threadId: event.threadId,
        lastStatus: 200,
      };
      return event.handoff ? confirmed : withoutAnchorHandoff(confirmed);
    }
    case 'absent':
    case 'refused':
    case 'paused':
    case 'deferred':
    case 'gave-up':
    case 'held':
    case 'held-signed-out':
    case 'disconnected':
    case 'storage-full':
      return recordAnswer(record, event);
    case 'check-claimed':
      return record.attempts >= PARK_AFTER_ATTEMPTS
        ? { ...released(record), parked: 'retries' }
        : {
            ...record,
            claim: { holder: event.holder, until: event.until },
            attempts: record.attempts + 1,
          };
    case 'check-released': {
      const settled = released(record);
      return event.uncount ? { ...settled, attempts: settled.attempts - 1 } : settled;
    }
    case 'list-failed':
      return {
        ...released(record),
        lastStatus: event.lastStatus,
        nextAttemptAt: event.at,
        ...(event.park ? { parked: 'retries' as const } : {}),
      };
    case 'anchor-settled':
      return { ...withoutAnchorHandoff(record), nextAttemptAt: event.at };
    case 'user-retry':
      return reopen(record, event.at);
    case 'listed':
    case 'gone':
    case 'user-discard':
    case 'replaced':
      return null;
  }
}

export function stepOutboxRecord(
  record: CommentOutboxRecord,
  event: OutboxRecordEvent,
): { readonly step: OutboxRecordStep; readonly next: CommentOutboxRecord | null } {
  const state = classifyOutboxRecord(record);
  const step = OUTBOX_RECORD_TRANSITIONS[event.kind][state.kind];
  if (step.kind !== 'move') return { step, next: record };
  const next = enter(record, event);
  const landed = next === null ? 'removed' : classifyOutboxRecord(next).kind;
  if (landed !== step.to)
    throw new Error(`outbox ${event.kind} in ${state.kind} wrote ${landed}, not ${step.to}`);
  return { step, next };
}

export type OutboxRecordLabel =
  | 'queued'
  | 'claimed'
  | 'sending'
  | `waiting:${OutboxWaitCause}`
  | 'signed-out'
  | `stopped:${OutboxStopReason}`
  | 'failed'
  | 'posted:list'
  | 'posted:anchor-handoff'
  | 'posted:stopped'
  | 'listed'
  | 'gone'
  | 'discarded';

export type OutboxRecordTrigger = OutboxRecordEventKind | 'enqueued' | 'sent';

export function outboxRecordLabel(
  record: CommentOutboxRecord | null,
  trigger?: OutboxRecordTrigger,
): OutboxRecordLabel {
  if (record === null)
    return trigger === 'listed' ? 'listed' : trigger === 'gone' ? 'gone' : 'discarded';
  const state = classifyOutboxRecord(record);
  switch (state.kind) {
    case 'waiting':
      return `waiting:${state.cause}`;
    case 'stopped':
      return `stopped:${state.why}`;
    case 'posted':
      return state.stopped ? 'posted:stopped' : `posted:${state.awaiting}`;
    case 'queued':
    case 'sending':
    case 'signed-out':
    case 'failed':
      return state.kind;
  }
}

export function editsSameMessage(candidate: CommentOperation, edit: CommentOperation): boolean {
  return (
    candidate.kind === 'edit' &&
    edit.kind === 'edit' &&
    candidate.operationId !== edit.operationId &&
    isSameResourceId('commentThread', candidate.threadId, edit.threadId) &&
    isSameResourceId('commentMessage', candidate.messageId, edit.messageId)
  );
}

export function compareQueuedOperations(left: CommentOperation, right: CommentOperation): number {
  return (
    (left.clientCreatedAt ?? 0) - (right.clientCreatedAt ?? 0) ||
    left.operationId.localeCompare(right.operationId)
  );
}

export function supersedesEdit(candidate: CommentOperation, edit: CommentOperation): boolean {
  return editsSameMessage(candidate, edit) && compareQueuedOperations(candidate, edit) > 0;
}

export function messagesCarryPost(
  operation: CommentOperation,
  messages: readonly { readonly id: string; readonly body: string }[],
): boolean {
  switch (operation.kind) {
    case 'create':
      return true;
    case 'reply':
      return messages.some((message) =>
        isResourceIdOfUuid('commentMessage', message.id, operation.operationId),
      );
    case 'edit':
      return messages.some(
        (message) =>
          isSameResourceId('commentMessage', message.id, operation.messageId) &&
          message.body === operation.payload.body,
      );
  }
}

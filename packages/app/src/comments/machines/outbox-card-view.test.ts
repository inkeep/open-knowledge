import { expect, test } from 'vitest';
import type { CommentOutboxRecord } from '../comment-draft-repository';
import {
  deriveOutboxCardView,
  type OutboxCardView,
  outboxCardBusy,
  outboxCardDiscardable,
  outboxCardMayExist,
  outboxCardRetries,
  outboxCardShowsRecovery,
} from './outbox-card-view';

function stored(overrides: Partial<CommentOutboxRecord>): CommentOutboxRecord {
  return {
    schemaVersion: 1,
    account: 'account',
    scope: 'scope',
    operation: {
      kind: 'reply',
      operationId: 'operation',
      threadId: 'thread',
      payload: { body: 'text' },
    },
    draftId: 'draft',
    docId: 'doc',
    status: 'queued',
    attempts: 0,
    nextAttemptAt: 0,
    lastStatus: null,
    threadId: null,
    ...overrides,
  };
}

interface Controls {
  readonly busy: boolean;
  readonly recovery: boolean;
  readonly retry: boolean;
  readonly discard: boolean;
  readonly mayExist: boolean;
}

function controls(view: OutboxCardView): Controls {
  return {
    busy: outboxCardBusy(view),
    recovery: outboxCardShowsRecovery(view),
    retry: outboxCardRetries(view),
    discard: outboxCardDiscardable(view),
    mayExist: outboxCardMayExist(view),
  };
}

const quiet: Controls = {
  busy: true,
  recovery: false,
  retry: false,
  discard: false,
  mayExist: false,
};

test.each([
  ['a queued comment while online', stored({}), true, { kind: 'posting' }, quiet],
  [
    'a queued comment while offline',
    stored({}),
    false,
    { kind: 'queued-offline', cancellable: true },
    { busy: false, recovery: true, retry: false, discard: true, mayExist: false },
  ],
  [
    'a comment being sent',
    stored({ status: 'attempting', attempts: 1 }),
    false,
    { kind: 'posting' },
    quiet,
  ],
  [
    'a comment paused for sign-in',
    stored({ status: 'blocked', lastStatus: 401, attempts: 1 }),
    true,
    { kind: 'paused-sign-in', mayExist: false },
    { busy: false, recovery: true, retry: true, discard: true, mayExist: false },
  ],
  [
    'a comment waiting to resend',
    stored({ status: 'unknown', attempts: 1, unconfirmed: 'resend' }),
    true,
    { kind: 'retrying', mayExist: true, resend: true },
    { busy: false, recovery: true, retry: true, discard: true, mayExist: true },
  ],
  [
    'a comment stopped after its tries',
    stored({ status: 'unknown', attempts: 8, parked: 'retries', unconfirmed: 'read-back' }),
    true,
    { kind: 'stopped', why: 'retries', check: 'read-back' },
    { busy: false, recovery: true, retry: true, discard: true, mayExist: true },
  ],
  [
    'a refused comment',
    stored({ status: 'failed', lastStatus: 403, attempts: 1 }),
    true,
    { kind: 'failed', mayExist: false, notAuthor: false },
    { busy: false, recovery: true, retry: false, discard: true, mayExist: false },
  ],
  [
    'an edit refused because someone else wrote the message',
    stored({ status: 'failed', lastStatus: 403, attempts: 1, lastRefusal: 'not-author' }),
    true,
    { kind: 'failed', mayExist: false, notAuthor: true },
    { busy: false, recovery: true, retry: false, discard: true, mayExist: false },
  ],
  [
    'a posted comment waiting for its list',
    stored({ status: 'confirmed', threadId: 'thread', lastStatus: 200 }),
    true,
    { kind: 'posted' },
    { busy: false, recovery: false, retry: false, discard: false, mayExist: true },
  ],
  [
    'a posted comment whose list reads stopped while signed out',
    stored({ status: 'confirmed', threadId: 'thread', lastStatus: 401, parked: 'retries' }),
    true,
    { kind: 'posted-refresh-stopped', signedOut: true },
    { busy: false, recovery: true, retry: true, discard: true, mayExist: true },
  ],
] as const)('%s shows its card as expected', (_name, record, online, view, expected) => {
  const derived = deriveOutboxCardView(record, online);
  expect(derived).toEqual(view);
  expect(controls(derived)).toEqual(expected);
});

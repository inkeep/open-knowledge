import { describe, expect, test } from 'vitest';
import type { AccountDeletionPreview } from '@/lib/data/account-deletion';
import {
  type AccountDeletionEvent,
  type AccountDeletionState,
  accountDeletionPending,
  accountDeletionStateLabel,
  CLOSED_ACCOUNT_DELETION,
  codeRequestable,
  deletionRequestable,
  transitionAccountDeletion,
} from './account-deletion-state';

const AT = 1_000_000;
const REVIEWED = { email: 'jane@example.com', digest: 'digest-a', workspaces: [], brains: [] };
const CHANGED = { email: 'jane@example.com', digest: 'digest-b', workspaces: [], brains: [] };
const PREVIEW: AccountDeletionPreview = {
  digest: 'digest-b',
  email: 'jane@example.com',
  deleteAfter: '2026-12-14T12:00:00.000Z',
  blockers: [],
  personalWorkspaces: [],
  soleOwnedWorkspaces: [],
  workspaceMembers: [],
  deletedBrains: [],
  leavingWorkspaces: [],
  billingContactWorkspaces: [],
};

function run(...events: AccountDeletionEvent[]): AccountDeletionState {
  return events.reduce(transitionAccountDeletion, CLOSED_ACCOUNT_DELETION);
}

function asEntering(state: AccountDeletionState) {
  if (state.kind !== 'entering') throw new Error(`Expected the code step, got ${state.kind}`);
  return state;
}

const opened = { kind: 'opened', at: AT } as const;
const iso = (ms: number) => new Date(ms).toISOString();
const requestCode = { kind: 'code-requested' } as const;
const codeSent = (expiresAt: number | null = AT + 600_000, at = AT) =>
  ({
    kind: 'code-answered',
    reviewed: REVIEWED,
    outcome: { kind: 'sent', expiresAt: expiresAt === null ? null : iso(expiresAt) },
    at,
  }) as const;
const typed = (value: string) => ({ kind: 'code-typed', value }) as const;
const requestDeletion = { kind: 'deletion-requested' } as const;
const answered = (
  outcome: Extract<AccountDeletionEvent, { kind: 'deletion-answered' }>['outcome'],
) => ({ kind: 'deletion-answered', outcome }) as const;

const reviewing = run(opened);
const sendingFromReview = run(opened, requestCode);
const entering = run(opened, requestCode, codeSent(), typed('123456'));
const sendingFromCode = run(opened, requestCode, codeSent(), requestCode);
const deleting = run(opened, requestCode, codeSent(), typed('123456'), requestDeletion);
const leaving = transitionAccountDeletion(deleting, answered({ kind: 'deleted' }));

const EVERY_STATE = {
  closed: CLOSED_ACCOUNT_DELETION,
  reviewing,
  sendingFromReview,
  entering,
  sendingFromCode,
  deleting,
  leaving,
} as const;

describe('opening', () => {
  test('with no code sent, the dialog reviews the consequences', () => {
    expect(run(opened)).toEqual({
      kind: 'reviewing',
      sent: null,
      entry: { value: '', rejected: false },
      picks: { workspaces: new Map(), brains: new Map() },
      notice: 'none',
      failure: null,
      work: 'idle',
      focus: null,
    });
  });

  test('with a code still usable, the dialog asks for it and focuses the field', () => {
    const closed = transitionAccountDeletion(entering, { kind: 'dismissed' });
    const state = asEntering(transitionAccountDeletion(closed, opened));
    expect(state).toMatchObject({
      reviewed: REVIEWED,
      entry: { value: '', rejected: false },
      note: { kind: 'none' },
      work: 'idle',
      focus: { target: 'code' },
    });
  });

  test('a code with no known expiry stays usable', () => {
    const closed = run(opened, requestCode, codeSent(null), { kind: 'dismissed' });
    expect(transitionAccountDeletion(closed, { kind: 'opened', at: AT * 10 }).kind).toBe(
      'entering',
    );
  });

  test('a code that expired is forgotten and the dialog reviews again', () => {
    const closed = run(opened, requestCode, codeSent(AT + 5), { kind: 'dismissed' });
    expect(transitionAccountDeletion(closed, { kind: 'opened', at: AT + 5 })).toMatchObject({
      kind: 'reviewing',
      sent: null,
    });
  });

  test.each(Object.entries(EVERY_STATE).filter(([name]) => name !== 'closed'))(
    'is ignored while %s',
    (_, state) => {
      expect(transitionAccountDeletion(state, opened)).toBe(state);
    },
  );
});

describe('dismissing', () => {
  test.each([
    ['reviewing', reviewing],
    ['entering', entering],
  ] as const)('from %s closes and keeps the sent code', (_, state) => {
    expect(transitionAccountDeletion(state, { kind: 'dismissed' })).toEqual({
      kind: 'closed',
      sent: state.kind === 'closed' || state.kind === 'leaving' ? null : state.sent,
    });
  });

  test.each([
    ['closed', CLOSED_ACCOUNT_DELETION],
    ['sendingFromReview', sendingFromReview],
    ['sendingFromCode', sendingFromCode],
    ['deleting', deleting],
    ['leaving', leaving],
  ] as const)('is ignored while %s', (_, state) => {
    expect(transitionAccountDeletion(state, { kind: 'dismissed' })).toBe(state);
  });
});

describe('typing the code', () => {
  test('keeps only the first six digits and clears a rejection', () => {
    const rejected = transitionAccountDeletion(deleting, answered({ kind: 'wrong-code' }));
    expect(asEntering(transitionAccountDeletion(rejected, typed('12 34a5678'))).entry).toEqual({
      value: '123456',
      rejected: false,
    });
  });

  test('keeps a refusal note until the next request', () => {
    const rejected = transitionAccountDeletion(deleting, answered({ kind: 'wrong-code' }));
    expect(asEntering(transitionAccountDeletion(rejected, typed('1'))).note).toEqual({
      kind: 'refused',
      refusal: { kind: 'wrong-code' },
    });
  });

  test.each([
    ['sendingFromCode', sendingFromCode],
    ['deleting', deleting],
    ['leaving', leaving],
  ] as const)('is ignored while %s', (_, state) => {
    expect(transitionAccountDeletion(state, typed('9'))).toBe(state);
  });
});

describe('asking for a code', () => {
  test('from the consequences clears an earlier failure and waits', () => {
    const failed = transitionAccountDeletion(sendingFromReview, {
      kind: 'code-answered',
      reviewed: REVIEWED,
      outcome: { kind: 'not-sent' },
      at: AT,
    });
    expect(transitionAccountDeletion(failed, requestCode)).toMatchObject({
      kind: 'reviewing',
      work: 'sending-code',
      failure: null,
    });
  });

  test('from the code step keeps the resend note and drops a refusal', () => {
    const resent = run(opened, requestCode, codeSent(), requestCode, codeSent(undefined, AT + 9));
    expect(asEntering(transitionAccountDeletion(resent, requestCode)).note).toEqual({
      kind: 'resent',
      at: AT + 9,
    });
    const refused = run(
      opened,
      requestCode,
      codeSent(),
      typed('123456'),
      requestDeletion,
      answered({ kind: 'too-many-tries', retryAt: iso(AT) }),
    );
    expect(asEntering(transitionAccountDeletion(refused, requestCode)).note).toEqual({
      kind: 'none',
    });
  });

  test.each([
    ['closed', CLOSED_ACCOUNT_DELETION],
    ['sendingFromReview', sendingFromReview],
    ['sendingFromCode', sendingFromCode],
    ['deleting', deleting],
    ['leaving', leaving],
  ] as const)('is ignored while %s', (_, state) => {
    expect(codeRequestable(state)).toBe(false);
    expect(transitionAccountDeletion(state, requestCode)).toBe(state);
  });
});

describe('the code answer', () => {
  test('sent moves to the code step with an empty field and remembers the code', () => {
    expect(transitionAccountDeletion(sendingFromReview, codeSent(AT + 60))).toEqual({
      kind: 'entering',
      picks: { workspaces: new Map(), brains: new Map() },
      sent: { reviewed: REVIEWED, expiresAt: iso(AT + 60) },
      entry: { value: '', rejected: false },
      reviewed: REVIEWED,
      note: { kind: 'none' },
      work: 'idle',
      focus: { target: 'code' },
    });
  });

  test('sent again from the code step says when the new code went out', () => {
    expect(
      asEntering(transitionAccountDeletion(sendingFromCode, codeSent(AT + 60, AT + 7))),
    ).toMatchObject({ note: { kind: 'resent', at: AT + 7 }, focus: { target: 'code' } });
  });

  test.each([
    ['sendingFromReview', sendingFromReview],
    ['sendingFromCode', sendingFromCode],
  ] as const)('blocked from %s shows the blockers and focuses them', (_, state) => {
    expect(
      transitionAccountDeletion(state, {
        kind: 'code-answered',
        reviewed: REVIEWED,
        outcome: { kind: 'blocked', preview: PREVIEW },
        at: AT,
      }),
    ).toMatchObject({
      kind: 'reviewing',
      notice: 'blocked',
      failure: null,
      work: 'idle',
      focus: { target: 'notice' },
    });
  });

  test.each([
    [{ kind: 'not-sent' }, { kind: 'not-sent' }],
    [
      { kind: 'too-many-codes', retryAt: iso(AT + 1) },
      { kind: 'too-many-codes', retryAt: iso(AT + 1) },
    ],
  ] as const)('%o is a failure where the request was made', (outcome, failure) => {
    const event = { kind: 'code-answered', reviewed: REVIEWED, outcome, at: AT } as const;
    expect(transitionAccountDeletion(sendingFromReview, event)).toMatchObject({
      kind: 'reviewing',
      work: 'idle',
      failure,
    });
    expect(transitionAccountDeletion(sendingFromCode, event)).toMatchObject({
      kind: 'entering',
      work: 'idle',
      note: { kind: 'failed', failure },
    });
  });

  test('an answer the shell handled only ends the wait', () => {
    const event = {
      kind: 'code-answered',
      reviewed: REVIEWED,
      outcome: { kind: 'account-answer-handled' },
      at: AT,
    } as const;
    expect(transitionAccountDeletion(sendingFromReview, event)).toEqual({
      ...sendingFromReview,
      work: 'idle',
    });
    expect(transitionAccountDeletion(sendingFromCode, event)).toEqual({
      ...sendingFromCode,
      work: 'idle',
    });
  });

  test.each([
    ['closed', CLOSED_ACCOUNT_DELETION],
    ['reviewing', reviewing],
    ['entering', entering],
    ['deleting', deleting],
    ['leaving', leaving],
  ] as const)('is ignored while %s', (_, state) => {
    expect(transitionAccountDeletion(state, codeSent())).toBe(state);
  });
});

describe('continuing after a changed preview', () => {
  const changed = transitionAccountDeletion(
    deleting,
    answered({ kind: 'changed', preview: PREVIEW }),
  );

  test('a changed preview keeps the typed code and the sent code', () => {
    expect(changed).toMatchObject({
      kind: 'reviewing',
      notice: 'changed',
      entry: { value: '123456', rejected: false },
      sent: { reviewed: REVIEWED },
      focus: { target: 'notice' },
    });
  });

  test('continues with the same code checked against the changed preview', () => {
    expect(transitionAccountDeletion(changed, { kind: 'continued', reviewed: CHANGED })).toEqual({
      kind: 'entering',
      picks: { workspaces: new Map(), brains: new Map() },
      sent: { reviewed: CHANGED, expiresAt: iso(AT + 600_000) },
      entry: { value: '123456', rejected: false },
      reviewed: CHANGED,
      note: { kind: 'none' },
      work: 'idle',
      focus: { target: 'code' },
    });
  });

  test.each([
    ['reviewing with no code sent', reviewing],
    ['sendingFromReview', sendingFromReview],
    ['entering', entering],
    ['leaving', leaving],
  ] as const)('is ignored while %s', (_, state) => {
    expect(transitionAccountDeletion(state, { kind: 'continued', reviewed: CHANGED })).toBe(state);
  });
});

describe('asking to delete', () => {
  test('waits for a full code', () => {
    const partial = transitionAccountDeletion(entering, typed('12345'));
    expect(deletionRequestable(partial)).toBe(false);
    expect(transitionAccountDeletion(partial, requestDeletion)).toBe(partial);
    expect(deletionRequestable(entering)).toBe(true);
    expect(transitionAccountDeletion(entering, requestDeletion)).toMatchObject({
      kind: 'entering',
      work: 'deleting',
    });
  });

  test('keeps the resend note and drops an earlier failure', () => {
    const resent = run(opened, requestCode, codeSent(), requestCode, codeSent(), typed('123456'));
    expect(asEntering(transitionAccountDeletion(resent, requestDeletion)).note.kind).toBe('resent');
    const failed = transitionAccountDeletion(deleting, answered({ kind: 'busy' }));
    expect(asEntering(transitionAccountDeletion(failed, requestDeletion)).note.kind).toBe('none');
  });

  test.each([
    ['closed', CLOSED_ACCOUNT_DELETION],
    ['reviewing', reviewing],
    ['sendingFromCode', sendingFromCode],
    ['deleting', deleting],
    ['leaving', leaving],
  ] as const)('is ignored while %s', (_, state) => {
    expect(transitionAccountDeletion(state, requestDeletion)).toBe(state);
  });
});

describe('the deletion answer', () => {
  test('deleted leaves, keeping what the dialog shows, and stays busy', () => {
    expect(leaving).toEqual({
      kind: 'leaving',
      entry: { value: '123456', rejected: false },
      reviewed: REVIEWED,
    });
    expect(accountDeletionPending(leaving)).toBe(true);
  });

  test('a wrong code keeps the code, marks it and selects it', () => {
    expect(transitionAccountDeletion(deleting, answered({ kind: 'wrong-code' }))).toMatchObject({
      kind: 'entering',
      entry: { value: '123456', rejected: true },
      note: { kind: 'refused', refusal: { kind: 'wrong-code' } },
      work: 'idle',
      focus: { target: 'code-selected' },
    });
  });

  test.each([
    ['too-many-attempts', 'too-many-attempts'],
    ['expired', 'expired'],
  ] as const)('%s empties the field and forgets the code', (kind, refusal) => {
    expect(transitionAccountDeletion(deleting, answered({ kind }))).toMatchObject({
      kind: 'entering',
      sent: null,
      entry: { value: '', rejected: true },
      note: { kind: 'refused', refusal: { kind: refusal } },
      work: 'idle',
      focus: { target: 'code' },
    });
  });

  test('too many tries says when to try again and keeps the code', () => {
    const state = transitionAccountDeletion(
      deleting,
      answered({ kind: 'too-many-tries', retryAt: iso(AT + 5) }),
    );
    expect(state).toMatchObject({
      kind: 'entering',
      entry: { value: '123456', rejected: false },
      note: { kind: 'refused', refusal: { kind: 'too-many-tries', retryAt: iso(AT + 5) } },
      work: 'idle',
    });
    expect(state.kind === 'entering' && state.focus).toBe(
      deleting.kind === 'entering' && deleting.focus,
    );
  });

  test.each([
    ['changed', 'changed'],
    ['blocked', 'blocked'],
  ] as const)('%s reviews the fresh consequences', (kind, notice) => {
    expect(transitionAccountDeletion(deleting, answered({ kind, preview: PREVIEW }))).toMatchObject(
      { kind: 'reviewing', notice, failure: null, focus: { target: 'notice' } },
    );
  });

  test.each(['busy', 'failed', 'unconfirmed'] as const)('%s is a failure note', (kind) => {
    expect(transitionAccountDeletion(deleting, answered({ kind }))).toMatchObject({
      kind: 'entering',
      entry: { value: '123456', rejected: false },
      note: { kind: 'failed', failure: { kind } },
      work: 'idle',
    });
  });

  test('an answer the shell handled only ends the wait', () => {
    expect(
      transitionAccountDeletion(deleting, answered({ kind: 'account-answer-handled' })),
    ).toEqual({ ...deleting, work: 'idle' });
  });

  test.each([
    ['closed', CLOSED_ACCOUNT_DELETION],
    ['reviewing', reviewing],
    ['entering', entering],
    ['sendingFromCode', sendingFromCode],
    ['leaving', leaving],
  ] as const)('is ignored while %s', (_, state) => {
    expect(transitionAccountDeletion(state, answered({ kind: 'deleted' }))).toBe(state);
  });
});

describe('pending', () => {
  test.each([
    ['closed', false],
    ['reviewing', false],
    ['sendingFromReview', true],
    ['entering', false],
    ['sendingFromCode', true],
    ['deleting', true],
    ['leaving', true],
  ] as const)('%s → %s', (name, pending) => {
    expect(accountDeletionPending(EVERY_STATE[name])).toBe(pending);
  });
});

describe('labels', () => {
  test.each([
    ['closed', 'closed'],
    ['reviewing', 'reviewing'],
    ['sendingFromReview', 'reviewing:sending-code'],
    ['entering', 'entering'],
    ['sendingFromCode', 'entering:sending-code'],
    ['deleting', 'entering:deleting'],
    ['leaving', 'leaving'],
  ] as const)('%s → %s', (name, label) => {
    expect(accountDeletionStateLabel(EVERY_STATE[name])).toBe(label);
  });
});

describe('picking who takes over', () => {
  const pickLabs = {
    kind: 'workspace-picked',
    workspaceId: 'ws_labs',
    pick: { kind: 'hand-over', newOwnerId: 'user_priya' },
  } as const;
  const pickRoadmap = {
    kind: 'brain-picked',
    brainId: 'prj_roadmap',
    newOwnerId: 'user_jo',
  } as const;

  test('records each pick while reviewing, and a brain set back to Delete forgets its pick', () => {
    const state = run(opened, pickLabs, pickRoadmap, {
      kind: 'brain-picked',
      brainId: 'prj_roadmap',
      newOwnerId: null,
    });

    expect(state).toMatchObject({
      kind: 'reviewing',
      picks: {
        workspaces: new Map([['ws_labs', { kind: 'hand-over', newOwnerId: 'user_priya' }]]),
        brains: new Map(),
      },
    });
  });

  test('is ignored while a code is being sent or entered', () => {
    expect(transitionAccountDeletion(sendingFromReview, pickLabs)).toBe(sendingFromReview);
    expect(transitionAccountDeletion(entering, pickLabs)).toBe(entering);
  });

  test('keeps the picks when a changed preview sends the dialog back to review', () => {
    const changed = run(
      opened,
      pickLabs,
      requestCode,
      codeSent(),
      typed('123456'),
      requestDeletion,
      answered({ kind: 'changed', preview: PREVIEW }),
    );

    expect(changed).toMatchObject({
      kind: 'reviewing',
      notice: 'changed',
      picks: {
        workspaces: new Map([['ws_labs', { kind: 'hand-over', newOwnerId: 'user_priya' }]]),
      },
    });
  });

  test('reopening with a code still usable restores the picks the code was asked for with', () => {
    const reviewed = {
      ...REVIEWED,
      workspaces: [{ workspaceId: 'ws_labs', action: 'delete' as const }],
      brains: [{ brainId: 'prj_roadmap', newOwnerId: 'user_jo' }],
    };
    const closed = run(
      opened,
      requestCode,
      { kind: 'code-answered', reviewed, outcome: { kind: 'sent', expiresAt: null }, at: AT },
      { kind: 'dismissed' },
    );

    expect(transitionAccountDeletion(closed, opened)).toMatchObject({
      kind: 'entering',
      reviewed,
      picks: {
        workspaces: new Map([['ws_labs', { kind: 'delete' }]]),
        brains: new Map([['prj_roadmap', 'user_jo']]),
      },
    });
  });
});

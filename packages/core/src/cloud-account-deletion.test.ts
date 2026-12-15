import { describe, expect, test } from 'vitest';
import {
  type AccountDeletionPreviewBody,
  AccountDeletionPreviewSchema,
  AccountDeletionRequestSchema,
  isAccountDeletionRefusalCode,
} from './cloud-account-deletion.ts';

const PREVIEW: AccountDeletionPreviewBody = {
  digest: 'digest',
  email: 'jane@example.com',
  deleteAfter: '2026-12-14T12:00:00.000Z',
  blockers: [{ reason: 'busy' }],
  personalWorkspaces: [],
  soleOwnedWorkspaces: [],
  workspaceMembers: [],
  deletedBrains: [],
  leavingWorkspaces: [{ workspaceId: 'ws_acme', name: 'Acme', role: 'member' }],
  billingContactWorkspaces: [],
};

describe('the account deletion preview', () => {
  test('reads a blocker reason it does not know as unrecognized, keeping the reason it received, and keeps the ones it knows', () => {
    const read = AccountDeletionPreviewSchema.parse({
      ...PREVIEW,
      blockers: [{ reason: 'held_for_review', since: '2026-11-14' }, { reason: 'busy' }],
    });

    expect(read.blockers).toEqual([
      { reason: 'unrecognized', receivedReason: 'held_for_review' },
      { reason: 'busy' },
    ]);
  });

  test('reads a workspace deletion blocker it does not know as unrecognized', () => {
    const read = AccountDeletionPreviewSchema.parse({
      ...PREVIEW,
      soleOwnedWorkspaces: [
        {
          workspaceId: 'ws_labs',
          name: 'Labs',
          subscription: null,
          deletionBlocker: { reason: 'legal_hold' },
        },
      ],
    });

    expect(read.soleOwnedWorkspaces[0]?.deletionBlocker).toEqual({
      reason: 'unrecognized',
      receivedReason: 'legal_hold',
    });
  });

  test('refuses a blocker whose reason is not text', () => {
    expect(
      AccountDeletionPreviewSchema.safeParse({ ...PREVIEW, blockers: [{ reason: 7 }] }).success,
    ).toBe(false);
  });
});

describe('the account deletion request', () => {
  test('carries no choices when none are sent, and refuses a hand over without a new Owner', () => {
    expect(AccountDeletionRequestSchema.parse({ code: '123456', digest: 'd' })).toEqual({
      code: '123456',
      digest: 'd',
      workspaces: [],
      brains: [],
    });
    expect(
      AccountDeletionRequestSchema.safeParse({
        code: '123456',
        digest: 'd',
        workspaces: [{ workspaceId: 'ws', action: 'hand_over' }],
      }).success,
    ).toBe(false);
  });
});

describe('account deletion refusal codes', () => {
  test.each([
    ['invalid_code', true],
    ['busy', true],
    ['preview_changed', true],
    ['unavailable', false],
    [undefined, false],
  ])('%s is a refusal code: %s', (code, expected) => {
    expect(isAccountDeletionRefusalCode(code)).toBe(expected);
  });
});

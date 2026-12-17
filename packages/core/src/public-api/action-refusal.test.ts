import { expect, test } from 'vitest';
import { actionRefusalDetails, brainAccessCause } from './action-refusal.ts';
import { BrainActionDeniedError } from './brain-action-denied.ts';
import { BrainAuthorizationRefusalSchema } from './brain-authorization-refusal.ts';

const readOnly = new BrainActionDeniedError('permission', {
  permission: 'can_edit',
  reasons: ['workspace_read_only'],
});

test('a refusal only the read-only workspace causes names it and the way out instead of a brain Owner', () => {
  expect(actionRefusalDetails(readOnly)).toMatchObject({
    status: 403,
    identityCode: 'brain-action-permission',
    code: 'FORBIDDEN',
    retryable: false,
    reasons: ['workspace_read_only'],
    message: 'This workspace is read-only until a workspace owner subscribes in Billing.',
  });
});

test("a file refusal only the read-only workspace causes says the file's workspace is read-only", () => {
  expect(actionRefusalDetails(readOnly, { scope: 'document' })).toMatchObject({
    identityCode: 'brain-action-permission',
    reasons: ['workspace_read_only'],
    message:
      "This document's workspace is read-only until a workspace owner subscribes in Billing.",
  });
});

test('a refusal the role causes as well as the read-only workspace asks for the access, since subscribing alone does not grant it', () => {
  const both = new BrainActionDeniedError('permission', {
    permission: 'can_edit',
    reasons: ['insufficient_role', 'workspace_read_only'],
  });
  expect(actionRefusalDetails(both)).toMatchObject({
    reasons: ['insufficient_role', 'workspace_read_only'],
    message: 'This action needs edit access. Ask a brain Owner or Editor to grant it.',
  });
});

test.each([
  { workspace: 'writable', reasons: ['document_share_only'] },
  { workspace: 'read-only', reasons: ['document_share_only', 'workspace_read_only'] },
] as const)(
  'a file refusal for someone who reaches the file only through a share says a share allows viewing, not to ask a sharer: $workspace workspace',
  ({ reasons }) => {
    const shared = new BrainActionDeniedError('permission', { permission: 'can_edit', reasons });
    expect(actionRefusalDetails(shared, { scope: 'document' })).toMatchObject({
      identityCode: 'brain-action-permission',
      reasons,
      message:
        'This action needs edit access. A document share gives you view access only. A brain Owner can give a workspace member a role that allows editing, commenting and sharing.',
    });
  },
);

test.each([
  { workspace: 'writable', reasons: ['insufficient_role'] },
  { workspace: 'read-only', reasons: ['insufficient_role', 'workspace_read_only'] },
] as const)(
  'a file refusal the brain role causes asks for the role, as a brain refusal does: $workspace workspace',
  ({ reasons }) => {
    const role = new BrainActionDeniedError('permission', { permission: 'can_comment', reasons });
    expect(actionRefusalDetails(role, { scope: 'document' }).message).toBe(
      'This action needs comment access. Ask a brain Owner or Editor to grant it.',
    );
  },
);

test('a refusal with no reasons asks a brain Owner or Editor, or a sharer for a file', () => {
  const plain = new BrainActionDeniedError('permission', { permission: 'can_edit' });
  const brain = actionRefusalDetails(plain);
  expect(brain.message).toBe(
    'This action needs edit access. Ask a brain Owner or Editor to grant it.',
  );
  expect(brain).not.toHaveProperty('reasons');
  expect(actionRefusalDetails(plain, { scope: 'document' }).message).toBe(
    'This action needs edit access. Ask someone who can share this document to grant the required permission.',
  );
});

test('an empty reasons list is not sent', () => {
  const empty = new BrainActionDeniedError('permission', { permission: 'can_edit', reasons: [] });
  expect(empty.reasons).toBeUndefined();
  expect(actionRefusalDetails(empty)).not.toHaveProperty('reasons');
});

test('only a permission refusal carries reasons', () => {
  const stale = new BrainActionDeniedError('stale', {
    permission: 'can_edit',
    reasons: ['workspace_read_only'],
  });
  expect(actionRefusalDetails(stale)).not.toHaveProperty('reasons');
});

test.each([
  ['can_view', 'This action needs view access. Ask a brain Owner or Editor to grant it.'],
  ['can_comment', 'This action needs comment access. Ask a brain Owner or Editor to grant it.'],
  ['can_edit', 'This action needs edit access. Ask a brain Owner or Editor to grant it.'],
  ['can_share', 'This action needs share access. Ask a brain Owner or Editor to grant it.'],
  ['can_manage_owners', 'Only a brain Owner can do this.'],
  ['can_delete', 'Only a brain Owner can do this.'],
] as const)(
  'a refusal for %s names the access in words, never the relation',
  (permission, message) => {
    const denied = new BrainActionDeniedError('permission', { permission });
    expect(actionRefusalDetails(denied).message).toBe(message);
    expect(actionRefusalDetails(denied, { scope: 'document' }).message).not.toMatch(/can_/);
  },
);

test('a permission refusal that names no permission asks a brain Owner or Editor', () => {
  expect(actionRefusalDetails(new BrainActionDeniedError('permission')).message).toBe(
    'Ask a brain Owner or Editor to grant the required brain permission.',
  );
});

test('the refusal envelope accepts reasons beside the refusal reason, including one this version does not know', () => {
  const refusal = {
    reason: 'permission',
    permission: 'can_edit',
    retryable: false,
    reasons: ['insufficient_role', 'seat_unassigned'],
  };
  expect(BrainAuthorizationRefusalSchema.parse(refusal)).toEqual(refusal);
});

test('the refusal envelope refuses an empty reasons list', () => {
  expect(
    BrainAuthorizationRefusalSchema.safeParse({
      reason: 'permission',
      permission: 'can_edit',
      retryable: false,
      reasons: [],
    }).success,
  ).toBe(false);
});

test.for([
  [['insufficient_role', 'workspace_read_only'], 'INSUFFICIENT_ROLE'],
  [['workspace_read_only'], 'WORKSPACE_READ_ONLY'],
  [['document_share_only'], 'DOCUMENT_SHARE_ONLY'],
  [['brain_reopening'], 'BRAIN_REOPENING'],
  [['brain_creation_failed'], 'BRAIN_CREATION_FAILED'],
] as const)(
  'a permission refusal led by %j answers with the cause %s and the full capability list',
  ([reasons, code]) => {
    const denied = new BrainActionDeniedError('permission', { permission: 'can_edit', reasons });
    expect(brainAccessCause(denied)).toEqual({
      code,
      message: actionRefusalDetails(denied).message,
      data: { permission: 'can_edit', reasons },
    });
  },
);

test('a refusal led by brain_setting_up answers BRAIN_SETTING_UP without permission', () => {
  const denied = new BrainActionDeniedError('permission', {
    permission: 'can_edit',
    reasons: ['brain_setting_up'],
  });
  expect(brainAccessCause(denied)).toEqual({
    code: 'BRAIN_SETTING_UP',
    message: actionRefusalDetails(denied).message,
    data: { reasons: ['brain_setting_up'] },
  });
});

test('a refusal led by the storage limit answers STORAGE_LIMIT_REACHED with no permission data', () => {
  const denied = new BrainActionDeniedError('permission', {
    permission: 'can_edit',
    reasons: ['storage_limit_reached'],
  });
  expect(brainAccessCause(denied)).toEqual({
    code: 'STORAGE_LIMIT_REACHED',
    message: actionRefusalDetails(denied).message,
    data: undefined,
  });
});

test('a permission refusal with no reasons answers INSUFFICIENT_ROLE without a reasons list', () => {
  const denied = new BrainActionDeniedError('permission', { permission: 'can_view' });
  expect(brainAccessCause(denied)).toMatchObject({
    code: 'INSUFFICIENT_ROLE',
    data: { permission: 'can_view' },
  });
  expect(brainAccessCause(denied).data).not.toHaveProperty('reasons');
});

test('a missing credential answers UNAUTHORIZED with no data', () => {
  expect(brainAccessCause(new BrainActionDeniedError('credential'))).toMatchObject({
    code: 'UNAUTHORIZED',
    data: undefined,
  });
});

test('access that could not be confirmed answers BRAIN_ACTION_STALE, as does superseded access on a principal read', () => {
  const stale = new BrainActionDeniedError('stale', { permission: 'can_view' });
  const superseded = new BrainActionDeniedError('superseded', { permission: 'can_view' });
  expect(brainAccessCause(stale)).toMatchObject({
    code: 'BRAIN_ACTION_STALE',
    data: { permission: 'can_view' },
  });
  expect(brainAccessCause(superseded, { principalRead: true }).code).toBe('BRAIN_ACTION_STALE');
  expect(brainAccessCause(superseded)).toMatchObject({
    code: 'BRAIN_ACTION_SUPERSEDED',
    data: { permission: 'can_view' },
  });
});

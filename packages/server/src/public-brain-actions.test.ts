import { BrainActionDeniedError } from '@inkeep/openknowledge-core/public-api/brain-action-denied';
import { expect, test } from 'vitest';
import { publicActionRefusalError } from './public-brain-actions.ts';

test.each([
  'can_view',
  'can_comment',
  'can_edit',
  'can_share',
  'can_manage_owners',
  'can_delete',
] as const)(
  'a %s refusal names no relation in its message and keeps the permission in its data',
  (permission) => {
    for (const scope of ['project', 'document'] as const) {
      const refusal = publicActionRefusalError(
        new BrainActionDeniedError('permission', { permission }),
        { scope },
      );
      expect(refusal.message).not.toMatch(/can_/);
      expect(refusal.code).toBe('INSUFFICIENT_ROLE');
      expect(refusal.data).toEqual({ permission });
    }
  },
);

test('an edit refusal asks a brain Owner or Editor for edit access', () => {
  const refusal = publicActionRefusalError(
    new BrainActionDeniedError('permission', { permission: 'can_edit' }),
  );
  expect(refusal.code).toBe('INSUFFICIENT_ROLE');
  expect(refusal.message).toBe(
    'This action needs edit access. Ask a brain Owner or Editor to grant it.',
  );
});

test('a refusal only the read-only workspace causes says the workspace is read-only and keeps the reasons and permission', () => {
  const refusal = publicActionRefusalError(
    new BrainActionDeniedError('permission', {
      permission: 'can_edit',
      reasons: ['workspace_read_only'],
    }),
  );
  expect(refusal.message).toBe(
    'This workspace is read-only until a workspace owner subscribes in Billing.',
  );
  expect(refusal.code).toBe('WORKSPACE_READ_ONLY');
  expect(refusal.data).toEqual({ permission: 'can_edit', reasons: ['workspace_read_only'] });
});

test('a refusal the role causes in a read-only workspace lists both reasons, the role first, and asks for the access', () => {
  const refusal = publicActionRefusalError(
    new BrainActionDeniedError('permission', {
      permission: 'can_edit',
      reasons: ['insufficient_role', 'workspace_read_only'],
    }),
  );
  expect(refusal.message).toBe(
    'This action needs edit access. Ask a brain Owner or Editor to grant it.',
  );
  expect(refusal.code).toBe('INSUFFICIENT_ROLE');
  expect(refusal.data).toEqual({
    permission: 'can_edit',
    reasons: ['insufficient_role', 'workspace_read_only'],
  });
});

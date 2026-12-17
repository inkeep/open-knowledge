import { STORAGE_LIMIT_REACHED_MESSAGES } from '@inkeep/openknowledge-core/cloud-constants';
import { BrainActionDeniedError } from '@inkeep/openknowledge-core/public-api';
import { ORPCError } from '@orpc/server';
import { describe, expect, test } from 'vitest';
import type { BrainActionAccess } from '../brain-action-authority.ts';
import { guardBrainAction, UncheckedBrainActionError } from './brain-action-guard.ts';
import { brainAuthorization } from './brain-authorization.test-helper.ts';

const CHECKED: BrainActionAccess = { require: async () => ({ assertCurrent() {} }) };

async function refusal(run: Promise<void>) {
  const error = await run.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof ORPCError)) throw new Error(`Expected a refusal, got ${String(error)}`);
  return { code: error.code, message: error.message, data: error.data };
}

describe('the brain action guard', () => {
  test('refuses a role without the permission with the capability reasons', async () => {
    expect(
      await refusal(
        guardBrainAction(
          { resource: 'brain', storageLimit: 'guard', action: 'createDocuments' },
          {
            getAuthorization: brainAuthorization('viewer', {
              limits: { documentStorage: 'over', assetStorage: 'within' },
            }),
          },
        ),
      ),
    ).toEqual({
      code: 'INSUFFICIENT_ROLE',
      message: 'This action needs edit access. Ask a brain Owner or Editor to grant it.',
      data: { permission: 'can_edit', reasons: ['insufficient_role'] },
    });
  });

  test('refuses a file edit in a read-only workspace in the file refusal words', async () => {
    expect(
      await refusal(
        guardBrainAction(
          { resource: 'document', action: 'edit' },
          { getAuthorization: brainAuthorization('editor', { workspaceReadOnly: true }) },
        ),
      ),
    ).toEqual({
      code: 'WORKSPACE_READ_ONLY',
      message:
        "This document's workspace is read-only until a workspace owner subscribes in Billing.",
      data: { permission: 'can_edit', reasons: ['workspace_read_only'] },
    });
  });

  test('refuses a holder of the permission over the storage limit with the storage refusal', async () => {
    expect(
      await refusal(
        guardBrainAction(
          { resource: 'brain', storageLimit: 'guard', action: 'createDocuments' },
          {
            getAuthorization: brainAuthorization('editor', {
              limits: { documentStorage: 'over', assetStorage: 'within' },
            }),
          },
        ),
      ),
    ).toEqual({
      code: 'STORAGE_LIMIT_REACHED',
      message: STORAGE_LIMIT_REACHED_MESSAGES.documentStorage,
      data: undefined,
    });
  });

  test('admits an action no rule stops, and an edit over a storage limit', async () => {
    await expect(
      guardBrainAction(
        { resource: 'brain', storageLimit: 'guard', action: 'edit' },
        {
          getAuthorization: brainAuthorization('editor', {
            limits: { documentStorage: 'over', assetStorage: 'over' },
          }),
        },
      ),
    ).resolves.toBeUndefined();
  });

  test('leaves the storage limit of a request that may create a page or a file to the write, and still refuses the role', async () => {
    const either = {
      resource: 'brain',
      storageLimit: 'write',
      anyOf: ['createDocuments', 'upload'],
    } as const;
    await expect(
      guardBrainAction(either, {
        getAuthorization: brainAuthorization('editor', {
          limits: { documentStorage: 'over', assetStorage: 'over' },
        }),
      }),
    ).resolves.toBeUndefined();
    expect(
      await refusal(guardBrainAction(either, { getAuthorization: brainAuthorization('viewer') })),
    ).toMatchObject({
      code: 'INSUFFICIENT_ROLE',
      data: { reasons: ['insufficient_role'] },
    });
  });

  test('answers a stale access read as the action refusal, not the principal read', async () => {
    expect(
      await refusal(
        guardBrainAction(
          { resource: 'brain', storageLimit: 'guard', action: 'edit' },
          {
            getAuthorization: async () => {
              throw new ORPCError('SERVICE_UNAVAILABLE', {
                cause: new BrainActionDeniedError('superseded', { permission: 'can_view' }),
              });
            },
          },
        ),
      ),
    ).toMatchObject({ code: 'BRAIN_ACTION_SUPERSEDED', data: { permission: 'can_edit' } });
  });

  test.each([
    {
      reason: 'stale',
      declared: { resource: 'brain', storageLimit: 'guard', action: 'edit' },
      permission: 'can_edit',
      code: 'BRAIN_ACTION_STALE',
    },
    {
      reason: 'superseded',
      declared: { resource: 'document', action: 'comment' },
      permission: 'can_comment',
      code: 'BRAIN_ACTION_SUPERSEDED',
    },
    {
      reason: 'stale',
      declared: { resource: 'brain', storageLimit: 'write', anyOf: ['createDocuments', 'upload'] },
      permission: 'can_edit',
      code: 'BRAIN_ACTION_STALE',
    },
  ] as const)(
    'names the permission of the declared action, not of the access read, when the read is $reason',
    async ({ reason, declared, permission, code }) => {
      expect(
        await refusal(
          guardBrainAction(declared, {
            getAuthorization: async () => {
              throw new BrainActionDeniedError(reason, { permission: 'can_view' });
            },
          }),
        ),
      ).toMatchObject({ code, data: { permission } });
    },
  );

  test('answers a credential lost during the access read as UNAUTHORIZED with no data', async () => {
    expect(
      await refusal(
        guardBrainAction(
          { resource: 'document', action: 'share' },
          {
            getAuthorization: async () => {
              throw new BrainActionDeniedError('credential', { permission: 'can_view' });
            },
          },
        ),
      ),
    ).toEqual(expect.objectContaining({ code: 'UNAUTHORIZED', data: undefined }));
  });

  test('leaves a host that checks no brain action alone and fails closed on one that checks without a decision', async () => {
    await expect(
      guardBrainAction({ resource: 'brain', storageLimit: 'guard', action: 'createDocuments' }, {}),
    ).resolves.toBeUndefined();
    await expect(
      guardBrainAction(
        { resource: 'brain', storageLimit: 'guard', action: 'createDocuments' },
        { actionAccess: CHECKED },
      ),
    ).rejects.toBeInstanceOf(UncheckedBrainActionError);
  });
});

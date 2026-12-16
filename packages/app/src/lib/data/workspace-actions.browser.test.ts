import { MutationObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { shellQueries } from '@/cloud-web/shell-data';
import { accountQueryPrefix, queryClient } from './query-client';
import { endAccountRoots } from './query-roots';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
} from './settings-api.test-helper';
import { type SettingsLayerScope, settingsKeys } from './settings-keys';
import { createSameOriginSettingsWriteHost } from './settings-write-host.test-helper';
import {
  classifyWorkspaceDeletionFailure,
  WorkspaceDeletionSupersededError,
  workspaceDeletionOptions,
} from './workspace-actions';

const ACCOUNT_ID = SETTINGS_API_ACCOUNT.userId;
const WORKSPACE_ID = 'ws_acme';
const BRAIN_ID = '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c';
const SCOPE: SettingsLayerScope<'workspace'> = {
  layer: 'workspace',
  accountId: ACCOUNT_ID,
  workspaceId: WORKSPACE_ID,
};
const host = createSameOriginSettingsWriteHost();
const keys = settingsKeys(ACCOUNT_ID);
let fake: SettingsApiFake;

afterEach(() => {
  queryClient.clear();
  fake?.uninstall();
  vi.unstubAllGlobals();
});

async function prepare() {
  fake = installSettingsApi({
    workspaces: [
      { workspaceId: WORKSPACE_ID, name: 'Acme', alias: 'acme', role: 'owner' },
      { workspaceId: 'ws_other', name: 'Other', alias: 'other', role: 'owner' },
    ],
  });
  await queryClient.query(shellQueries(ACCOUNT_ID).workspaces());
  return new MutationObserver(queryClient, workspaceDeletionOptions(host, SCOPE, [BRAIN_ID]));
}

function accountReads() {
  return queryClient.getQueryCache().findAll({
    predicate: ({ queryKey }) => queryKey[0] === accountQueryPrefix(ACCOUNT_ID),
  });
}

describe('workspace deletion account scope', () => {
  test('clearing the account before deletion starts rejects as superseded without sending DELETE', async () => {
    const mutation = await prepare();
    expect(queryClient.getQueryData(keys.workspaces())).toBeDefined();
    endAccountRoots(queryClient);
    expect(accountReads()).toEqual([]);

    await expect(mutation.mutate('Acme')).rejects.toBeInstanceOf(WorkspaceDeletionSupersededError);

    expect(fake.requests.filter((request) => request.operation === 'workspaces.delete')).toEqual(
      [],
    );
    expect(fake.workspaces.some((workspace) => workspace.id === WORKSPACE_ID)).toBe(true);
    expect(accountReads()).toEqual([]);
  });

  test('clearing the account after DELETE starts does not recreate its workspace list', async () => {
    const mutation = await prepare();
    const answer = fake.hold('workspaces.delete');
    const deleting = mutation.mutate('Acme');
    await answer.reached;
    expect(queryClient.getQueryData(keys.workspaces())).toBeDefined();

    endAccountRoots(queryClient);
    expect(accountReads()).toEqual([]);
    answer.release();
    const { remaining } = await deleting;

    expect(remaining.map((workspace) => workspace.id)).toEqual(['ws_other']);
    expect(fake.workspaces.some((workspace) => workspace.id === WORKSPACE_ID)).toBe(false);
    expect(accountReads()).toEqual([]);
  });

  test('successful deletion removes resource keys while retaining other workspace and account data', async () => {
    const mutation = await prepare();
    const deletedKeys = [
      keys.brains(WORKSPACE_ID),
      keys.workspaceActiveMembers(WORKSPACE_ID),
      keys.workspaceRoster(WORKSPACE_ID),
      keys.brain(BRAIN_ID),
      [accountQueryPrefix(ACCOUNT_ID), WORKSPACE_ID, BRAIN_ID],
    ];
    const retainedKeys = [
      keys.brains('ws_other'),
      settingsKeys('another_account').brains(WORKSPACE_ID),
    ];
    for (const key of [...deletedKeys, ...retainedKeys]) queryClient.setQueryData(key, 'cached');

    await mutation.mutate('Acme');

    for (const key of deletedKeys) expect(queryClient.getQueryData(key)).toBeUndefined();
    for (const key of retainedKeys) expect(queryClient.getQueryData(key)).toBe('cached');
    expect(queryClient.getQueryData(keys.workspaces())).toMatchObject({
      items: [{ id: 'ws_other' }],
    });
  });

  test.each([
    { label: 'a 404', failure: { status: 404, applied: true } },
    { label: 'a lost answer', failure: { answer: 'none' as const, applied: true } },
    {
      label: 'a 503 under a code this build does not know',
      failure: {
        status: 503,
        code: 'A_CODE_THIS_BUILD_DOES_NOT_KNOW',
        uncheckedData: undefined,
        applied: true,
      },
    },
  ])('a gone workspace settles cleanly after $label', async ({ failure }) => {
    const mutation = await prepare();
    queryClient.setQueryData(keys.brain(BRAIN_ID), 'cached');
    fake.failNext('workspaces.delete', failure);

    const result = await mutation.mutate('Acme');

    expect(result).toMatchObject({
      outcome: 'unavailable',
      remaining: [{ id: 'ws_other' }],
    });
    expect(queryClient.getQueryData(keys.brain(BRAIN_ID))).toBeUndefined();
    expect(queryClient.getQueryData(keys.workspaces())).toMatchObject({
      items: [{ id: 'ws_other' }],
    });
    expect(fake.requests.filter(({ operation }) => operation === 'workspaces.delete')).toHaveLength(
      1,
    );
  });

  test('a lost answer does not report success when the workspace still exists', async () => {
    const mutation = await prepare();
    fake.failNext('workspaces.delete', { answer: 'none', applied: false });

    await expect(mutation.mutate('Acme')).rejects.toThrow();

    expect(queryClient.getQueryData(keys.workspaces())).toMatchObject({
      items: [expect.objectContaining({ id: WORKSPACE_ID }), expect.anything()],
    });
    expect(fake.requests.filter(({ operation }) => operation === 'workspaces.list')).toHaveLength(
      2,
    );
  });

  test('a 503 under a code this build does not know stays unconfirmed when the follow-up read fails', async () => {
    const mutation = await prepare();
    fake.failNext('workspaces.delete', {
      status: 503,
      code: 'A_CODE_THIS_BUILD_DOES_NOT_KNOW',
      uncheckedData: undefined,
      applied: true,
    });
    fake.failNext('workspaces.list', { answer: 'none', applied: false });

    const error = await mutation.mutate('Acme').then(
      () => expect.unreachable('the deletion resolved'),
      (failure: unknown) => failure,
    );

    expect(classifyWorkspaceDeletionFailure(error)).toEqual({ kind: 'unanswered' });
    expect(fake.requests.filter(({ operation }) => operation === 'workspaces.delete')).toHaveLength(
      1,
    );
  });

  test('a lost answer remains unconfirmed when the follow-up read also fails', async () => {
    const mutation = await prepare();
    fake.failNext('workspaces.delete', { answer: 'none', applied: true });
    fake.failNext('workspaces.list', { answer: 'none', applied: false });

    await expect(mutation.mutate('Acme')).rejects.toThrow();

    expect(queryClient.getQueryData(keys.workspaces())).toMatchObject({
      items: [expect.objectContaining({ id: WORKSPACE_ID }), expect.anything()],
    });
  });
});

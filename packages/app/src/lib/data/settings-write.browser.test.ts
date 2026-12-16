import { MutationObserver, type QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { shellQueries } from '@/cloud-web/shell-data';
import { createQueryClient } from './query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFailure,
  type SettingsApiFake,
  type SettingsApiOperation,
} from './settings-api.test-helper';
import {
  type SettingsLayerScope,
  type SettingsScope,
  settingsKeys,
  signedInAccountKey,
} from './settings-keys';
import {
  accountProfileWrite,
  brainDetailsWrite,
  type SettingsWrite,
  SettingsWriteError,
  type SettingsWriteFailure,
  settingsCommit,
  settingsWriteOptions,
  workspaceDetailsWrite,
} from './settings-write';
import { createSameOriginSettingsWriteHost } from './settings-write-host.test-helper';

const ACCOUNT_ID = SETTINGS_API_ACCOUNT.userId;
const WORKSPACE_ID = 'ws_acme';
const BRAIN_ID = '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c';

const ACCOUNT_SCOPE: SettingsLayerScope<'account'> = { layer: 'account', accountId: ACCOUNT_ID };
const WORKSPACE_SCOPE: SettingsLayerScope<'workspace'> = {
  layer: 'workspace',
  accountId: ACCOUNT_ID,
  workspaceId: WORKSPACE_ID,
};
const BRAIN_SCOPE: SettingsLayerScope<'project'> = {
  layer: 'project',
  accountId: ACCOUNT_ID,
  workspaceId: WORKSPACE_ID,
  brainId: BRAIN_ID,
  brainPath: '/acme/docs',
};

let installed: SettingsApiFake | undefined;
let client: QueryClient | undefined;

afterEach(() => {
  const fake = installed;
  installed = undefined;
  client?.clear();
  client = undefined;
  vi.unstubAllGlobals();
  fake?.uninstall();
});

function install(): SettingsApiFake {
  installed = installSettingsApi({
    workspaces: [{ workspaceId: WORKSPACE_ID, name: 'Acme', alias: 'acme', role: 'owner' }],
    brains: [
      {
        brainId: BRAIN_ID,
        workspaceId: WORKSPACE_ID,
        name: 'Docs',
        alias: 'docs',
        role: 'editor',
        config: { validation: { links: 'on' } },
      },
    ],
  });
  return installed;
}

function queryClient(): QueryClient {
  client = createQueryClient();
  return client;
}

const host = createSameOriginSettingsWriteHost();

const keys = settingsKeys(ACCOUNT_ID);

const firstReads = {
  workspace: (queries: QueryClient) => queries.query(shellQueries(ACCOUNT_ID).workspaces()),
  project: (queries: QueryClient) => queries.query(shellQueries(ACCOUNT_ID).brain(BRAIN_ID)),
};

function commit<TScope extends SettingsScope, TIntent, TAnswer, TRead>(
  queries: QueryClient,
  write: SettingsWrite<TScope, TIntent, TAnswer, TRead>,
  scope: TScope,
  intent: TIntent,
): Promise<TRead> {
  const prepared = settingsCommit(queries, write, scope, intent);
  if (prepared === undefined) throw new Error('the commit sends nothing');
  return new MutationObserver(queries, settingsWriteOptions(host, write, scope)).mutate(prepared);
}

async function failureOf(write: Promise<unknown>): Promise<SettingsWriteFailure> {
  try {
    await write;
  } catch (error) {
    if (error instanceof SettingsWriteError) return error.failure;
    throw error;
  }
  throw new Error('the write succeeded');
}

function requestsOf(fake: SettingsApiFake, operation: SettingsApiOperation): number {
  return fake.requests.filter((request) => request.operation === operation).length;
}

describe('the settings write helper', () => {
  test('a rename stores the workspace its answer carries, with the new name and change time', async () => {
    install();
    const queries = queryClient();
    const before = (await firstReads.workspace(queries)).items[0];
    expect(before?.capabilities).toEqual(
      expect.objectContaining({
        update: { allowed: true, reasons: [] },
        manageBilling: { allowed: true, reasons: [] },
        inviteMembers: { allowed: true, reasons: [] },
      }),
    );

    const stored = await commit(queries, workspaceDetailsWrite, WORKSPACE_SCOPE, {
      name: 'Acme Docs',
    });

    const updatedAt = stored.items[0]?.updatedAt;
    expect(updatedAt).not.toBe(before?.updatedAt);
    expect(stored.items).toEqual([{ ...before, name: 'Acme Docs', updatedAt }]);
    expect(queries.getQueryData(keys.workspaces())).toEqual(stored);
  });

  test('a prepared workspace rename is superseded if its workspace disappears from the list before it runs', async () => {
    const fake = install();
    const queries = queryClient();
    await firstReads.workspace(queries);
    const prepared = settingsCommit(queries, workspaceDetailsWrite, WORKSPACE_SCOPE, {
      name: 'Acme Docs',
    });
    if (prepared === undefined) throw new Error('the rename must be prepared before deletion');

    await host.accountApi.workspaces.delete({
      params: { workspaceId: WORKSPACE_ID },
      query: { confirmation: 'Acme' },
    });
    await queries.refetchQueries({ queryKey: keys.workspaces(), exact: true });
    expect(queries.getQueryData(keys.workspaces())).toMatchObject({ items: [] });

    const result = new MutationObserver(
      queries,
      settingsWriteOptions(host, workspaceDetailsWrite, WORKSPACE_SCOPE),
    ).mutate(prepared);

    expect(await failureOf(result)).toEqual({ kind: 'superseded' });
    expect(requestsOf(fake, 'workspaces.update')).toBe(0);
  });

  const operations = {
    'workspaces.update': (queries: QueryClient) =>
      firstReads
        .workspace(queries)
        .then(() => commit(queries, workspaceDetailsWrite, WORKSPACE_SCOPE, { name: 'Acme Docs' })),
    'brains.update': (queries: QueryClient) =>
      firstReads
        .project(queries)
        .then(() => commit(queries, brainDetailsWrite, BRAIN_SCOPE, { name: 'Guides' })),
  } as const satisfies Partial<
    Record<SettingsApiOperation, (queries: QueryClient) => Promise<unknown>>
  >;

  const classCases: readonly {
    readonly operation: keyof typeof operations;
    readonly answer: string;
    readonly failure: SettingsApiFailure;
    readonly times?: number;
    readonly expected: SettingsWriteFailure;
  }[] = [
    {
      operation: 'workspaces.update',
      answer: 'a 503',
      failure: { status: 503 },
      expected: { kind: 'busy', accessMayHaveChanged: false },
    },
    {
      operation: 'workspaces.update',
      answer: 'a 503 for a permission change still being applied',
      failure: { status: 503, data: { reason: 'membership_pending', retryable: true } },
      expected: { kind: 'busy', accessMayHaveChanged: false },
    },
    {
      operation: 'workspaces.update',
      answer: 'a 503 under a code this build does not know',
      failure: { status: 503, code: 'A_CODE_THIS_BUILD_DOES_NOT_KNOW', uncheckedData: undefined },
      expected: { kind: 'unanswered' },
    },
    {
      operation: 'workspaces.update',
      answer: 'a 403',
      failure: { status: 403 },
      expected: { kind: 'refused' },
    },
    {
      operation: 'workspaces.update',
      answer: 'a 404',
      failure: { status: 404 },
      expected: { kind: 'hidden' },
    },
    {
      operation: 'brains.update',
      answer: 'a 409 with no reason',
      failure: { status: 409 },
      expected: { kind: 'busy', accessMayHaveChanged: true },
    },
    {
      operation: 'brains.update',
      answer: 'a 503',
      failure: { status: 503 },
      expected: { kind: 'busy', accessMayHaveChanged: false },
    },
    {
      operation: 'brains.update',
      answer: 'a 409 carrying a reason',
      failure: { status: 409, data: { reason: 'alias_taken', retryable: false } },
      expected: { kind: 'declined', refusal: { reason: 'alias_taken' } },
    },
  ];

  test.each(classCases)(
    '$operation answering $answer ends $expected.kind',
    async ({ operation, failure, times = 1, expected }) => {
      const fake = install();
      const queries = queryClient();
      for (let sent = 0; sent < times; sent += 1) fake.failNext(operation, failure);

      expect(await failureOf(operations[operation](queries))).toEqual(expected);
    },
  );
});

test('a rename still pending in one workspace does not hold back the same name in another', async () => {
  installed = installSettingsApi({
    workspaces: [
      { workspaceId: WORKSPACE_ID, name: 'Acme', alias: 'acme', role: 'owner' },
      { workspaceId: 'ws_globex', name: 'Globex', alias: 'globex', role: 'owner' },
    ],
  });
  const queries = queryClient();
  await firstReads.workspace(queries);
  const pending = commit(queries, workspaceDetailsWrite, WORKSPACE_SCOPE, { name: 'Shared' });

  const other = settingsCommit(
    queries,
    workspaceDetailsWrite,
    { ...WORKSPACE_SCOPE, workspaceId: 'ws_globex' },
    { name: 'Shared' },
  );
  const again = settingsCommit(queries, workspaceDetailsWrite, WORKSPACE_SCOPE, { name: 'Shared' });
  await pending;

  expect(other?.leaves).toEqual([{ path: 'name', value: 'Shared' }]);
  expect(again).toBeUndefined();
});

test('a write left unconfirmed refreshes the reads its change would make stale', async () => {
  const fake = install();
  const queries = queryClient();
  await firstReads.project(queries);
  const list = new QueryObserver(queries, shellQueries(ACCOUNT_ID).brains(WORKSPACE_ID));
  const unsubscribe = list.subscribe(() => {});
  try {
    await vi.waitFor(() => expect(list.getCurrentResult().data?.items).toHaveLength(1));
    fake.failNext('brains.update', { answer: 'none', applied: true });
    fake.failNext('brains.get', { answer: 'none', applied: false });

    expect(
      await failureOf(commit(queries, brainDetailsWrite, BRAIN_SCOPE, { name: 'Guides' })),
    ).toEqual({ kind: 'unanswered' });

    await vi.waitFor(() =>
      expect(list.getCurrentResult().data?.items.map((entry) => entry.name)).toEqual(['Guides']),
    );
  } finally {
    unsubscribe();
  }
});

test('a profile save marks stale every read that shows the person, in every workspace', async () => {
  install();
  const queries = queryClient();
  const shown = [
    keys.workspaceActiveMembers(WORKSPACE_ID),
    keys.workspaceRoster(WORKSPACE_ID),
    keys.workspaceActiveMembers('ws_other'),
    keys.brainMembers(BRAIN_ID),
    keys.workspaceBrainUsage(WORKSPACE_ID),
    keys.workspaceBrainUsage('ws_other'),
  ];
  for (const key of shown) queries.setQueryData(key, { items: [] });
  await queries.query({
    queryKey: signedInAccountKey(ACCOUNT_ID),
    queryFn: () => host.accountApi.me.get(),
  });

  await commit(queries, accountProfileWrite, ACCOUNT_SCOPE, { imageSource: 'default' });

  expect(shown.map((key) => queries.getQueryState(key)?.isInvalidated)).toEqual(
    shown.map(() => true),
  );
});

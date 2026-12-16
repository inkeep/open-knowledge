import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import {
  brainCapabilities,
  brainMemberCapabilities,
  createPublicApiClient,
  ERROR_STATUSES,
  PAGE_LIMIT_MAX,
} from '@inkeep/openknowledge-core/public-api';
import { MutationObserver, QueryClient } from '@tanstack/react-query';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import * as brainActions from './brain-actions';
import {
  type BrainActionDefinition,
  BrainActionError,
  type BrainActionFailure,
  brainActionOptions,
  brainAudienceChange,
  brainDeletion,
  brainLeave,
  brainMemberRemoval,
  brainMemberRoleChange,
  brainMembersAddition,
  brainTransfer,
  sitePageUnpublish,
} from './brain-actions';
import { installClients } from './clients/installed-clients';
import { createWebClients } from './clients/web-clients';
import { NO_FAILURE_KEPT, PendingActionReadError } from './pending-action-inputs';
import type { BrainAction } from './settings-access';
import { type SettingsLayerScope, settingsKeys } from './settings-keys';
import { brainSitePagesReadOptions } from './settings-reads';
import type { SettingsWriteClients } from './settings-write';

beforeAll(() => {
  installClients(
    createWebClients({
      cloudServer: parseCloudServer('https://app.test') ?? expect.unreachable('the server parses'),
      onSignedIn: () => {},
    }),
  );
});

beforeEach(() => {
  vi.stubGlobal('window', { location: { origin: 'https://app.test' } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const SCOPE: SettingsLayerScope<'project'> = {
  layer: 'project',
  accountId: 'user_runner',
  workspaceId: 'ws_runner',
  brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
  brainPath: '/acme/docs',
};

test.each(['answered', 'timed out'] as const)(
  'Settings updates the second batch after a confirmed unpublish when the request %s',
  async (outcome) => {
    const pageId = '7f8e2a10-4b2c-4d3e-9f10-1a2b3c4d5e6f';
    const unpublishedPages = Array.from({ length: PAGE_LIMIT_MAX }, (_, index) => ({
      id: `old_${index}`,
      status: 'unpublished',
    }));
    const otherLivePage = { id: 'other', status: 'published' };
    const livePage = { id: pageId, status: 'published', liveSnapshotId: 'n1' };
    const unpublishedPage = {
      id: pageId,
      status: 'unpublished',
      liveSnapshotId: null,
      liveSourceHash: null,
      publishedBy: null,
      unpublishedAt: '2026-10-21T09:00:00.000Z',
    };
    const cursors: (string | null)[] = [];
    const accountApi = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'except-outputs',
      origin: 'https://app.test',
      fetch: async (url, { method }) => {
        if (method === 'POST') {
          if (outcome === 'timed out') return new Response(null, { status: 504 });
          return Response.json(unpublishedPage);
        }
        if (new URL(url).pathname.endsWith(`/site/pages/${pageId}`))
          return Response.json(unpublishedPage);
        const params = new URL(url).searchParams;
        expect(params.get('limit')).toBe(String(PAGE_LIMIT_MAX));
        const cursor = params.get('cursor');
        cursors.push(cursor);
        return cursor === null
          ? Response.json({ items: unpublishedPages, nextCursor: 'more' })
          : Response.json({
              items: [otherLivePage, livePage],
              nextCursor: null,
            });
      },
    });

    const queries = new QueryClient();
    const read = brainSitePagesReadOptions({ accountApi }, SCOPE);
    const pages = await queries.query(read);
    expect(pages.items).toEqual([...unpublishedPages, otherLivePage, livePage]);
    expect(cursors).toEqual([null, 'more']);

    const observer = new MutationObserver(
      queries,
      brainActionOptions({ accountApi, brainApi: () => accountApi }, sitePageUnpublish, SCOPE),
    );
    await observer.mutate(pageId);
    expect(queries.getQueryData(read.queryKey)?.items).toEqual([
      ...unpublishedPages,
      otherLivePage,
      unpublishedPage,
    ]);
  },
);

test.each(['answered', 'timed out'] as const)(
  'a newer publication survives a late unpublish confirmation when the request %s',
  async (outcome) => {
    const pageId = '7f8e2a10-4b2c-4d3e-9f10-1a2b3c4d5e6f';
    const queries = new QueryClient();
    const key = settingsKeys(SCOPE.accountId).brainSitePages(SCOPE.brainId);
    const original = { id: pageId, status: 'published', liveSnapshotId: 'n1' };
    const republished = { ...original, liveSnapshotId: 'n2' };
    queries.setQueryData(key, { items: [original] });
    const accountApi = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'except-outputs',
      origin: 'https://app.test',
      fetch: async (_url, { method }) => {
        if (method === 'POST' && outcome === 'timed out')
          return new Response(null, { status: 504 });
        queries.setQueryData(key, { items: [republished] });
        return Response.json({ id: pageId, status: 'unpublished', liveSnapshotId: null });
      },
    });
    const observer = new MutationObserver(
      queries,
      brainActionOptions({ accountApi, brainApi: () => accountApi }, sitePageUnpublish, SCOPE),
    );
    if (outcome === 'timed out')
      await expect(observer.mutate(pageId)).rejects.toMatchObject({
        failure: { kind: 'unanswered' },
      });
    else await expect(observer.mutate(pageId)).resolves.toBeUndefined();
    expect(queries.getQueryData(key)).toEqual({ items: [republished] });
  },
);

test.each(['POST', 'GET'])(
  'a failed list refresh during the %s preserves a confirmed unpublish',
  async (refreshDuring) => {
    const pageId = '7f8e2a10-4b2c-4d3e-9f10-1a2b3c4d5e6f';
    const queryKey = settingsKeys(SCOPE.accountId).brainSitePages(SCOPE.brainId);
    const queries = new QueryClient();
    const unpublished = { id: pageId, status: 'unpublished', liveSnapshotId: null };
    queries.setQueryData(queryKey, {
      items: [{ id: pageId, status: 'published', liveSnapshotId: 'n1' }],
    });
    const requests: string[] = [];
    const accountApi = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'except-outputs',
      origin: 'https://app.test',
      fetch: async (_url, { method = 'GET' }) => {
        requests.push(method);
        if (method === 'POST' && refreshDuring === 'GET')
          return new Response(null, { status: 504 });
        const failure = new Error('The list refresh failed');
        await expect(
          queries.query({ queryKey, queryFn: () => Promise.reject(failure) }),
        ).rejects.toBe(failure);
        return Response.json(unpublished);
      },
    });
    const observer = new MutationObserver(
      queries,
      brainActionOptions({ accountApi, brainApi: () => accountApi }, sitePageUnpublish, SCOPE),
    );

    await expect(observer.mutate(pageId)).resolves.toEqual(unpublished);
    expect(requests).toEqual(refreshDuring === 'POST' ? ['POST'] : ['POST', 'GET']);
    expect(queries.getQueryData(queryKey)).toEqual({ items: [unpublished] });
  },
);

test('unpublishing stays unconfirmed when the original snapshot is still live after timeout', async () => {
  const sent = Promise.withResolvers<never>();
  const unpublish = vi.fn((_input: unknown) => sent.promise);
  const brainRead = vi.fn(() => Promise.reject(new Error('the project is not read')));
  const pageRead = vi.fn(() =>
    Promise.resolve({ id: 'page_one', status: 'published', liveSnapshotId: 'n1' }),
  );
  const host = {
    accountApi: {
      brains: { get: brainRead, site: { pages: { get: pageRead, unpublish } } },
    },
  } as unknown as SettingsWriteClients;
  const observer = new MutationObserver(
    new QueryClient(),
    brainActionOptions(host, sitePageUnpublish, SCOPE),
  );

  const outcome = observer.mutate('page_one').then(
    () => undefined,
    (error: unknown) => error,
  );
  await vi.waitFor(() => expect(unpublish).toHaveBeenCalled());
  expect(observer.getCurrentResult().isPending).toBe(true);
  expect(unpublish.mock.calls).toEqual([
    [{ brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd', pageId: 'page_one' }],
  ]);

  sent.reject(new DOMException('The request timed out.', 'TimeoutError'));
  const error = await outcome;

  expect(error).toBeInstanceOf(BrainActionError);
  expect(error).toMatchObject({ failure: { kind: 'unanswered' } });
  expect(pageRead).toHaveBeenCalledWith({ brainId: SCOPE.brainId, pageId: 'page_one' });
  expect(brainRead).not.toHaveBeenCalled();
  expect(unpublish).toHaveBeenCalledTimes(1);
});

test.each([
  { status: 'archived', liveSnapshotId: 'n2', expected: 'unanswered' },
  { status: 'published', liveSnapshotId: null, expected: 'unanswered' },
  { status: 'published', liveSnapshotId: undefined, expected: 'unanswered' },
  { status: 'published', liveSnapshotId: 'n2', expected: 'unanswered' },
  { status: 'publishing', liveSnapshotId: 'n1', expected: 'unanswered' },
  { status: 'publishing', liveSnapshotId: 'n2', expected: 'unanswered' },
  { status: 'failed', liveSnapshotId: null, expected: 'failed' },
  { status: 'publishing', liveSnapshotId: null, expected: 'publishing' },
  { status: 'taken_down', liveSnapshotId: null, expected: 'taken_down' },
])(
  'a lost unpublish followed by $status with snapshot $liveSnapshotId ends $expected',
  async ({ status, liveSnapshotId, expected }) => {
    const pageId = '7f8e2a10-4b2c-4d3e-9f10-1a2b3c4d5e6f';
    const accountApi = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'except-outputs',
      origin: 'https://app.test',
      fetch: async (_url, { method }) =>
        method === 'POST'
          ? new Response(null, { status: 504 })
          : Response.json({ id: pageId, status, liveSnapshotId }),
    });
    const observer = new MutationObserver(
      new QueryClient(),
      brainActionOptions({ accountApi, brainApi: () => accountApi }, sitePageUnpublish, SCOPE),
    );

    const outcome = await observer.mutate(pageId).then(
      (answer) => answer?.status,
      (error: unknown) => (error instanceof BrainActionError ? error.failure.kind : error),
    );
    expect(outcome).toBe(expected);
  },
);

test('an incomplete trash entry cannot confirm permanent deletion after a lost answer', async () => {
  const reads = {
    accountId: SCOPE.accountId,
    brain: async () => null,
    members: async () => null,
    sitePage: async () => {
      throw new Error('Unexpected site page read');
    },
    spaceItems: async () => ({ items: [], nextCursor: null }),
    trash: async () => ({
      items: [{ kind: 'unknown' as const, raw: { kind: 'bundle' } }],
      nextCursor: null,
      retentionDays: 7,
    }),
  };
  expect(
    await brainActions.pathDeleteForGood.landed(reads, {
      kind: 'file',
      id: 'doc',
      path: 'notes.md',
    }),
  ).toBe('unknown');
});

test('an unfamiliar trash entry holding the deleted file keeps a lost permanent deletion unconfirmed', async () => {
  const reads = {
    accountId: SCOPE.accountId,
    brain: async () => null,
    members: async () => null,
    sitePage: async () => {
      throw new Error('Unexpected site page read');
    },
    spaceItems: async () => ({ items: [], nextCursor: null }),
    trash: async () => ({
      items: [
        {
          kind: 'unknown' as const,
          raw: {
            kind: 'bundle',
            id: 'trash-bundle',
            path: 'features',
            fileCount: 2,
            bytes: null,
            createdAt: '2026-12-13T00:00:00.000Z',
            deletedAt: '2026-12-13T00:00:00.000Z',
            expiresAt: '2026-12-20T00:00:00.000Z',
          },
        },
      ],
      nextCursor: null,
      retentionDays: 7,
    }),
  };
  expect(
    await brainActions.pathDeleteForGood.landed(reads, {
      kind: 'file',
      id: 'doc',
      path: 'features/notes.md',
    }),
  ).toBe('unknown');
});

type Answer = () => Promise<Response>;

interface ActionRun {
  readonly action: BrainAction;
  readonly run: (answer: typeof fetch) => Promise<BrainActionFailure>;
}

function conflictAnswer(data?: object): Answer {
  return async () =>
    Response.json(
      {
        code: 'CONFLICT',
        message: 'Refused by the test server.',
        ...(data === undefined ? {} : { data }),
      },
      { status: 409 },
    );
}

function causeAnswer(code: string, data?: object): Answer {
  return async () =>
    Response.json(
      {
        defined: true,
        code,
        message: 'Refused by the test server.',
        ...(data === undefined ? {} : { data }),
      },
      { status: ERROR_STATUSES[code as keyof typeof ERROR_STATUSES] },
    );
}

async function failureOfAction<TInput, TResult>(
  definition: BrainActionDefinition<TInput, TResult>,
  input: TInput,
  answer: typeof fetch,
): Promise<BrainActionFailure> {
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://app.test',
    fetch: answer,
  });
  const queries = new QueryClient();
  const observer = new MutationObserver(
    queries,
    brainActionOptions({ accountApi: api, brainApi: () => api }, definition, SCOPE),
  );
  const error = await observer.mutate(input).then(
    () => undefined,
    (cause: unknown) => cause,
  );
  if (!(error instanceof BrainActionError))
    throw new Error(`${definition.action} did not end with a ProjectActionError`, { cause: error });
  return error.failure;
}

function actionRun<TInput, TResult>(
  definition: BrainActionDefinition<TInput, TResult>,
  input: TInput,
): ActionRun {
  return {
    action: definition.action,
    run: (answer) => failureOfAction(definition, input, answer),
  };
}

const deletion = actionRun(brainDeletion, undefined);
const transfer = actionRun(brainTransfer, {
  targetWorkspaceId: 'ws_target',
  audience: 'team',
  preview: 'preview_1',
});
const addition = actionRun(brainMembersAddition, [{ userId: 'user_new', role: 'editor' }]);
const roleChange = actionRun(brainMemberRoleChange, {
  userId: 'user_member',
  role: 'owner',
  memberEtag: '"role-1"',
});
const removal = actionRun(brainMemberRemoval, { userId: 'user_member', memberEtag: '"role-1"' });
const leave = actionRun(brainLeave, { audience: 'team' });
const audience = actionRun(brainAudienceChange, {
  audience: 'team',
  audienceEtag: '"audience-1"',
});
const unpublish = actionRun(sitePageUnpublish, '7f8e2a10-4b2c-4d3e-9f10-1a2b3c4d5e6f');

const ineligible = { userIds: ['user_outside'] };

test.each([
  { ...transfer, reason: 'preview_changed', code: 'PREVIEW_CHANGED' },
  { ...transfer, reason: 'alias_taken', code: 'ALIAS_TAKEN' },
  {
    ...transfer,
    reason: 'plan_limit',
    code: 'PLAN_LIMIT',
    data: { limit: 'brainCount', maximum: 3 },
  },
  { ...transfer, reason: 'workspace_read_only', code: 'WORKSPACE_READ_ONLY' },
  { ...transfer, reason: 'same_workspace', code: 'SAME_WORKSPACE' },
  { ...addition, reason: 'members_ineligible', code: 'MEMBERS_INELIGIBLE', data: ineligible },
  { ...addition, reason: 'busy', code: 'CONCURRENT_OPERATION' },
  { ...roleChange, reason: 'members_ineligible', code: 'MEMBERS_INELIGIBLE', data: ineligible },
  { ...roleChange, reason: 'last_owner', code: 'LAST_OWNER' },
  { ...roleChange, reason: 'busy', code: 'CONCURRENT_OPERATION' },
  { ...removal, reason: 'members_ineligible', code: 'MEMBERS_INELIGIBLE', data: ineligible },
  { ...removal, reason: 'last_owner', code: 'LAST_OWNER' },
  { ...removal, reason: 'busy', code: 'CONCURRENT_OPERATION' },
  { ...leave, reason: 'last_owner', code: 'LAST_OWNER' },
  { ...audience, reason: 'team_workspace_required', code: 'TEAM_WORKSPACE_REQUIRED' },
])(
  '$action: a $code refusal ends declined with its $reason refusal for its dialog',
  async ({
    run,
    reason,
    code,
    data,
  }: ActionRun & { readonly reason: string; readonly code: string; readonly data?: object }) => {
    expect(await run(causeAnswer(code, data))).toEqual({
      kind: 'declined',
      refusal: expect.objectContaining({ reason, ...data }),
    });
  },
);

test.each([deletion, transfer, addition, roleChange, removal, leave, audience, unpublish])(
  '$action: a conflict with no reason ends busy',
  async ({ run }) => {
    expect(await run(conflictAnswer())).toEqual({ kind: 'busy' });
  },
);

test.each([roleChange, removal, audience])(
  '$action: a stale access decision requires another review without replaying the write',
  async ({ run }) => {
    const stale = vi.fn(async () =>
      Response.json(
        { code: 'PRECONDITION_FAILED', message: 'Access changed.', data: { etag: '"current"' } },
        { status: 412 },
      ),
    );
    expect(await run(stale)).toEqual({ kind: 'outdated' });
    expect(stale).toHaveBeenCalledTimes(1);
  },
);

test('deletion targets the confirmed workspace once even if the brain has since moved', async () => {
  const requests: Request[] = [];
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://app.test',
    fetch: async (...args: Parameters<typeof fetch>) => {
      requests.push(new Request(...args));
      return Response.json(
        { code: 'PRECONDITION_FAILED', message: 'Brain moved.' },
        { status: 412 },
      );
    },
  });
  await expect(
    brainActions.executeBrainAction(
      new QueryClient(),
      { accountApi: api, brainApi: () => api },
      brainDeletion,
      SCOPE,
      undefined,
    ),
  ).rejects.toMatchObject({ failure: { kind: 'outdated' } });
  expect(requests.map(({ method, url }) => [method, url])).toEqual([
    [
      'DELETE',
      `https://app.test/v1/brains/${SCOPE.brainId}?expectedWorkspaceId=${SCOPE.workspaceId}`,
    ],
  ]);
});

test('removing the displayed role preserves a later grant already in the member cache', async () => {
  const requests: Request[] = [];
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://app.test',
    fetch: async (...args: Parameters<typeof fetch>) => {
      requests.push(new Request(...args));
      return Response.json({
        user: {
          userId: 'user_member',
          name: 'Member',
          email: 'member@example.test',
          image: null,
        },
        role: 'viewer',
        etag: '"original"',
        inheritedFrom: 'brain',
        createdAt: null,
        updatedAt: null,
        ...brainMemberCapabilities({
          callerRole: 'owner',
          roster: [{ userId: 'user_member', role: 'viewer' }],
          member: { userId: 'user_member', role: 'viewer' },
        }),
      });
    },
  });
  const client = new QueryClient();
  const key = settingsKeys(SCOPE.accountId).brainMembers(SCOPE.brainId);
  const newer = { items: [{ user: { userId: 'user_member' }, etag: '"new"' }] };
  client.setQueryData(key, newer);
  await brainActions.executeBrainAction(
    client,
    { accountApi: api, brainApi: () => api },
    brainMemberRemoval,
    SCOPE,
    { userId: 'user_member', memberEtag: '"original"' },
  );
  expect(requests.map((request) => [request.method, new URL(request.url).search])).toEqual([
    ['DELETE', '?ifMatch=%22original%22'],
  ]);
  expect(client.getQueryData(key)).toEqual(newer);
});

const BRAIN_PATH = `/v1/brains/${SCOPE.brainId}`;

const lostAnswer: Answer = async () => new Response('upstream timed out', { status: 504 });

test('a role visible after a lost leave response may be a new grant, so the outcome stays unknown', async () => {
  const member = { userId: SCOPE.accountId, role: 'viewer' as const };
  const send = vi
    .fn<typeof fetch>()
    .mockImplementationOnce(lostAnswer)
    .mockImplementationOnce(async () =>
      Response.json({
        items: [
          {
            user: { userId: member.userId, name: 'Test', email: 'member@example.com', image: null },
            role: member.role,
            inheritedFrom: 'brain',
            etag: '"new"',
            createdAt: null,
            updatedAt: null,
            ...brainMemberCapabilities({ callerRole: 'viewer', roster: [member], member }),
          },
        ],
        nextCursor: null,
      }),
    );
  expect(await leave.run(send)).toEqual({ kind: 'unanswered' });
  const requests = send.mock.calls.map((args) => new Request(...args));
  expect(requests).toMatchObject([
    { method: 'POST', url: `https://app.test${BRAIN_PATH}/leave`, body: null },
    { method: 'GET' },
  ]);
  const read = new URL(requests[1].url);
  expect(read.pathname).toBe(`${BRAIN_PATH}/members`);
  expect(read.searchParams.get('inheritedFrom')).toBe('brain');
});

const notFoundAnswer: Answer = async () =>
  Response.json({ code: 'NOT_FOUND', message: 'Not found by the test server.' }, { status: 404 });

test('a readable direct roster without the caller confirms a lost leave response', async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockImplementationOnce(lostAnswer)
    .mockImplementationOnce(async () => Response.json({ items: [], nextCursor: null }));
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://app.test',
    fetch: send,
  });
  await expect(
    brainActions.executeBrainAction(
      new QueryClient(),
      { accountApi: api, brainApi: () => api },
      brainLeave,
      SCOPE,
      { audience: 'team' },
    ),
  ).resolves.toBeUndefined();
  expect(send.mock.calls.map((args) => new Request(...args).method)).toEqual(['POST', 'GET']);
});

test('a leave answered 503 under a code this build does not know is checked against the roster, which confirms it', async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockImplementationOnce(async () =>
      Response.json(
        { code: 'A_CODE_THIS_BUILD_DOES_NOT_KNOW', message: 'Try again later.' },
        { status: 503 },
      ),
    )
    .mockImplementationOnce(async () => Response.json({ items: [], nextCursor: null }));
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://app.test',
    fetch: send,
  });
  await expect(
    brainActions.executeBrainAction(
      new QueryClient(),
      { accountApi: api, brainApi: () => api },
      brainLeave,
      SCOPE,
      { audience: 'team' },
    ),
  ).resolves.toBeUndefined();
  expect(send.mock.calls.map((args) => new Request(...args).method)).toEqual(['POST', 'GET']);
});

test('an ownership handover whose roster lookup is answered 503 under a code this build does not know ends busy, since nothing was written', async () => {
  const send = vi.fn<typeof fetch>(async () =>
    Response.json(
      { code: 'A_CODE_THIS_BUILD_DOES_NOT_KNOW', message: 'Try again later.' },
      { status: 503 },
    ),
  );
  const handover = brainActions.brainOwnerAssignment;
  expect(
    await failureOfAction(handover, { owner: 'user_new', leaver: SCOPE.accountId }, send),
  ).toEqual({ kind: 'busy' });
  expect(send.mock.calls.map((args) => new Request(...args).method)).toEqual(['GET']);
});

test('a hidden member list cannot confirm a lost leave response', async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockImplementationOnce(lostAnswer)
    .mockImplementationOnce(notFoundAnswer);
  expect(await leave.run(send)).toEqual({ kind: 'unanswered' });
  expect(send).toHaveBeenCalledTimes(2);
});

test('a leave response preserves a new direct role cached while the request was in flight', async () => {
  const client = new QueryClient();
  const key = settingsKeys(SCOPE.accountId).brainMembers(SCOPE.brainId);
  const renewed = { items: [{ user: { userId: SCOPE.accountId }, etag: '"new"' }] };
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://app.test',
    fetch: async () => {
      client.setQueryData(key, renewed);
      return Response.json({ brainId: SCOPE.brainId });
    },
  });
  await brainActions.executeBrainAction(
    client,
    { accountApi: api, brainApi: () => api },
    brainLeave,
    SCOPE,
    { audience: 'team' },
  );
  expect(client.getQueryData(key)).toEqual(renewed);
});

test('a page the caller cannot read does not confirm a timed-out unpublish', async () => {
  const answer = vi
    .fn<Answer>()
    .mockImplementationOnce(lostAnswer)
    .mockImplementationOnce(notFoundAnswer);
  expect(await unpublish.run(answer)).toEqual({ kind: 'unanswered' });
  expect(answer).toHaveBeenCalledTimes(2);
});

function brainAnswer(fields: { readonly workspaceId?: string; readonly audience?: 'team' }) {
  return async () =>
    Response.json({
      id: SCOPE.brainId,
      workspaceId: SCOPE.workspaceId,
      name: 'Runner docs',
      alias: 'docs',
      description: '',
      status: 'ready',
      origin: null,
      url: null,
      collabUrl: null,
      audience: 'restricted',
      createdAt: '2026-09-01T09:00:00.000Z',
      updatedAt: '2026-10-02T10:30:00.000Z',
      ...brainCapabilities({ kind: 'role', role: 'owner', workspaceReadOnly: false }),
      ...fields,
    });
}

type Settlement = BrainActionFailure | { readonly kind: 'landed' };

function settlementRun<TInput, TResult>(
  definition: BrainActionDefinition<TInput, TResult>,
  input: TInput,
) {
  return async (write: Answer, brainRead: Answer): Promise<Settlement> => {
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: 'https://app.test',
      fetch: async (...args: Parameters<typeof fetch>) => {
        const request = new Request(...args);
        const isBrainRead =
          request.method === 'GET' && new URL(request.url).pathname === BRAIN_PATH;
        return isBrainRead ? brainRead() : write();
      },
    });
    const queries = new QueryClient();
    const observer = new MutationObserver(
      queries,
      brainActionOptions({ accountApi: api, brainApi: () => api }, definition, SCOPE),
    );
    return observer.mutate(input).then(
      (): Settlement => ({ kind: 'landed' }),
      (cause: unknown): Settlement => {
        if (cause instanceof BrainActionError) return cause.failure;
        throw new Error(`${definition.action} did not end with a ProjectActionError`, { cause });
      },
    );
  };
}

test.each([
  {
    action: brainDeletion.action,
    settle: settlementRun(brainDeletion, undefined),
    write: lostAnswer,
    brainRead: notFoundAnswer,
    settlement: { kind: 'landed' },
  },
  {
    action: brainTransfer.action,
    settle: settlementRun(brainTransfer, {
      targetWorkspaceId: 'ws_target',
      audience: 'team',
      preview: 'preview_1',
    }),
    write: lostAnswer,
    brainRead: brainAnswer({ workspaceId: 'ws_target' }),
    settlement: { kind: 'landed' },
  },
  {
    action: brainTransfer.action,
    settle: settlementRun(brainTransfer, {
      targetWorkspaceId: 'ws_target',
      audience: 'team',
      preview: 'preview_1',
    }),
    write: lostAnswer,
    brainRead: brainAnswer({}),
    settlement: { kind: 'failed' },
  },
  {
    action: brainAudienceChange.action,
    settle: settlementRun(brainAudienceChange, {
      audience: 'team',
      audienceEtag: '"audience-1"',
    }),
    write: lostAnswer,
    brainRead: brainAnswer({ audience: 'team' }),
    settlement: { kind: 'landed' },
  },
  {
    action: brainMemberRoleChange.action,
    settle: settlementRun(brainMemberRoleChange, {
      userId: 'user_member',
      role: 'owner',
      memberEtag: '"role-1"',
    }),
    write: notFoundAnswer,
    brainRead: brainAnswer({}),
    settlement: { kind: 'misaddressed' },
  },
  {
    action: brainMemberRoleChange.action,
    settle: settlementRun(brainMemberRoleChange, {
      userId: 'user_member',
      role: 'owner',
      memberEtag: '"role-1"',
    }),
    write: notFoundAnswer,
    brainRead: notFoundAnswer,
    settlement: { kind: 'hidden' },
  },
])(
  '$action: ends $settlement.kind once the brain is read back',
  async ({ settle, write, brainRead, settlement }) => {
    expect(await settle(write, brainRead)).toEqual(settlement);
  },
);

function isBrainAction(value: unknown): value is BrainActionDefinition<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'action' in value &&
    'send' in value &&
    'landed' in value &&
    'staleReads' in value
  );
}

test('every brain action runs under a mutation key of its own, so a pending input is only ever its own', () => {
  const keys = Object.entries(brainActions).flatMap(([name, value]) =>
    isBrainAction(value)
      ? [[name, JSON.stringify(brainActions.brainActionKey(value, SCOPE))] as const]
      : [],
  );
  expect(keys.map(([name]) => name)).toEqual(
    expect.arrayContaining(['brainMemberRoleChange', 'brainOwnerAssignment', 'pathTrash']),
  );
  const owners = new Map<string, string[]>();
  for (const [name, key] of keys) owners.set(key, [...(owners.get(key) ?? []), name]);
  expect([...owners.values()].filter((names) => names.length > 1)).toEqual([]);
});

test('a pending input can only be read against a list its action reads again after every outcome', () => {
  const keys = settingsKeys(SCOPE.accountId);
  expect(
    brainActions.pendingBrainAction(
      brainActions.brainMemberRoleChange,
      SCOPE,
      keys.brainMembers(SCOPE.brainId),
    ).readKey,
  ).toEqual(keys.brainMembers(SCOPE.brainId));
  expect(() =>
    brainActions.pendingBrainAction(
      brainActions.brainMemberRoleChange,
      SCOPE,
      keys.workspaceCompanyDomains(SCOPE.workspaceId),
    ),
  ).toThrow(PendingActionReadError);
  expect(() =>
    brainActions.pendingBrainAction(
      brainActions.brainDeletion,
      SCOPE,
      keys.brains(SCOPE.workspaceId),
    ),
  ).toThrow(PendingActionReadError);
});

test('a pending input is refused against a list its action does not read again after a failure the section keeps it through', () => {
  const members = settingsKeys(SCOPE.accountId).brainMembers(SCOPE.brainId);
  expect(
    brainActions.pendingBrainAction(
      brainActions.brainMemberRoleChange,
      SCOPE,
      members,
      NO_FAILURE_KEPT,
    ).readKey,
  ).toEqual(members);
  expect(() =>
    brainActions.pendingBrainAction(brainActions.brainMemberRoleChange, SCOPE, members, {
      superseded: true,
    }),
  ).toThrow(PendingActionReadError);
});

test('a pending input ends at once after a failure its section does not keep it through', () => {
  const members = settingsKeys(SCOPE.accountId).brainMembers(SCOPE.brainId);
  const unanswered = new BrainActionError('brains.members.update', { kind: 'unanswered' });
  expect(
    brainActions
      .pendingBrainAction(brainActions.brainMemberRoleChange, SCOPE, members)
      .keptAfterFailure(unanswered),
  ).toBe(true);
  expect(
    brainActions
      .pendingBrainAction(brainActions.brainMemberRoleChange, SCOPE, members, NO_FAILURE_KEPT)
      .keptAfterFailure(unanswered),
  ).toBe(false);
});

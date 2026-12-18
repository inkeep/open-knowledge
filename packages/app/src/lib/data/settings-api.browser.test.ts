import {
  classifyPublicApiError,
  createPublicApiClient,
} from '@inkeep/openknowledge-core/public-api';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { publicApiFetch } from '@/lib/public-api-client';
import {
  installNotificationsApi,
  unreadNotifications,
} from '@/notifications/notifications-api.test-helper';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
} from './settings-api.test-helper';

const BRAIN_ID = '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c';

const PLANS_ID = '6e2d9b4a-1c3f-4a7e-8b5d-0f9c2e7a1d36';

const UNREPORTED_BRAIN_ONLY = {
  databaseStorage: { unit: 'bytes', used: 0, limit: 9_500_000_000, status: 'within' },
  retainedAssetStorage: { unit: 'bytes', used: 0, limit: 100_000_000_000, status: 'within' },
  historyStorage: { unit: 'bytes', used: 0, limit: null, status: 'within' },
  trashStorage: { unit: 'bytes', used: 0, limit: null, status: 'within' },
};

const ACME_AND_BETA = {
  workspaces: [
    { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' },
    { workspaceId: 'ws_beta', name: 'Beta', alias: 'beta' },
  ],
  brains: [
    { brainId: BRAIN_ID, workspaceId: 'ws_acme', name: 'Docs', alias: 'docs' },
    { brainId: PLANS_ID, workspaceId: 'ws_beta', name: 'Plans', alias: 'plans' },
  ],
};

let installed: SettingsApiFake | undefined;

function install(...args: Parameters<typeof installSettingsApi>): SettingsApiFake {
  installed = installSettingsApi(...args);
  return installed;
}

afterEach(() => {
  const fake = installed;
  installed = undefined;
  vi.unstubAllGlobals();
  fake?.uninstall();
});

function accountApi() {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: window.location.origin,
    credentials: 'same-origin',
    fetch: publicApiFetch('account', 'no-store'),
  });
}

async function failureOf(call: Promise<unknown>) {
  try {
    await call;
  } catch (error) {
    return error;
  }
  throw new Error('the call succeeded');
}

describe('the settings API fake', () => {
  test.for([
    { role: 'viewer', status: 403, reason: 'insufficient_role' },
    { role: 'editor', status: 409, reason: 'workspace_read_only' },
  ] as const)(
    'the brain settings refusal for $role matches the change capability',
    async ({ role, status, reason }) => {
      install({
        workspaces: [
          {
            ...ACME_AND_BETA.workspaces[0],
            ...(role === 'editor'
              ? { access: { state: 'read_only', readOnlyAt: '2026-10-01T00:00:00.000Z' } }
              : {}),
          },
        ],
        brains: [{ ...ACME_AND_BETA.brains[0], role }],
      });
      const api = accountApi().brains.settings;
      const read = await api.get({ brainId: BRAIN_ID });
      expect(read).not.toHaveProperty('unreadable');
      expect(read).toMatchObject({
        settings: {
          'validation.links': { capabilities: { change: { allowed: false, reasons: [reason] } } },
        },
      });
      const response = await publicApiFetch('account', 'no-store')(
        `${window.location.origin}/v1/brains/${BRAIN_ID}/settings`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ set: { 'validation.links': 'off' } }),
        },
      );
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({
        code: reason.toUpperCase(),
        data: { reasons: [reason] },
      });
    },
  );

  test('personal settings changes preserve unnamed values and reset named values without a revision', async () => {
    const fake = install({ settings: { 'appearance.theme': 'dark' } });
    const api = accountApi();
    const first = await api.me.settings.get();
    expect(first.settings['appearance.theme']).toEqual({
      value: 'dark',
      source: 'chosen',
      capabilities: { change: { allowed: true, reasons: [] } },
    });
    await fake.changeAccountSettings({ 'editor.wordWrap': false });
    const changed = await api.me.settings.update({
      set: { 'editor.previewTabs': false },
      reset: ['appearance.theme'],
    });
    expect(changed.settings).toMatchObject({
      'appearance.theme': {
        value: 'system',
        source: 'default',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
      'editor.wordWrap': {
        value: false,
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
      'editor.previewTabs': {
        value: false,
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    });
  });

  test('an answer the operation does not declare is refused and fails the test that caused it', async () => {
    const fake = install({
      workspaces: [{ workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' }],
      brains: [{ brainId: BRAIN_ID, workspaceId: 'ws_acme', name: 'Docs', alias: 'docs' }],
    });
    fake.failNext('brains.get', { status: 412 });

    const failure = await failureOf(accountApi().brains.get({ brainId: BRAIN_ID }));

    expect(classifyPublicApiError(failure).source).not.toBe('api');
    expect(fake.violations.map((violation) => violation.message)).toEqual([
      'the settings fake answered brains.get outside the contract: it declares no 412',
    ]);
    expect(() => fake.uninstall()).toThrow(fake.violations[0]);
    fake.violations.length = 0;
  });

  test.for([
    ['a repeated confirmation', '?confirmation=Acme&confirmation=Acme', undefined],
    ['a query key the operation does not declare', '?confirmation=Acme&force=true', undefined],
    ['a form body', '?confirmation=Acme', new URLSearchParams({ confirmation: 'Acme' })],
  ] as const)(
    'a workspace deletion sent with %s is outside the contract and deletes nothing',
    async ([, search, body]) => {
      const fake = install({
        workspaces: [{ workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' }],
      });

      await failureOf(
        publicApiFetch('account', 'no-store')(
          `${window.location.origin}/v1/workspaces/ws_acme${search}`,
          { method: 'DELETE', body },
        ),
      );

      expect(fake.workspaces.map((workspace) => workspace.name)).toEqual(['Acme']);
      expect(fake.violations).toHaveLength(1);
      expect(fake.violations[0]?.message).toContain('workspaces.delete input outside the contract');
      fake.violations.length = 0;
    },
  );

  test('notification reads still reach the notifications fake once the settings fake is installed', async () => {
    const notifications = installNotificationsApi();
    notifications.items = unreadNotifications(2);
    const fake = install({
      workspaces: [{ workspaceId: 'ws_acme', name: 'Acme', alias: 'acme', role: 'member' }],
    });
    const api = accountApi();

    const [counts, workspaces] = await Promise.all([
      api.me.notifications.list({ unread: true, limit: 0, includeTotalCount: true }),
      api.workspaces.list({}),
    ]);

    expect(counts.totalCount).toBe(2);
    expect(workspaces.items).toEqual([
      expect.objectContaining({
        id: 'ws_acme',
        capabilities: expect.objectContaining({
          update: expect.objectContaining({ allowed: false }),
        }),
      }),
    ]);
    expect(fake.requests.map(({ operation, scope }) => [operation, scope])).toEqual([
      ['workspaces.list', 'account'],
    ]);
  });

  test('member writes are refused as the core decisions refuse them, with their reasons', async () => {
    const me = {
      ...SETTINGS_API_ACCOUNT,
      userId: SETTINGS_API_ACCOUNT.id,
      status: 'active',
      removedAt: null,
    } as const;
    const person = (userId: string, role: string) =>
      ({
        userId,
        name: userId,
        email: `${userId}@acme.test`,
        role,
        status: 'active',
        removedAt: null,
      }) as const;
    install({
      workspaces: [
        {
          workspaceId: 'ws_admin',
          name: 'Globex',
          alias: 'globex',
          role: 'admin',
          members: [{ ...me, role: 'admin' }, person('user_owner', 'owner')],
        },
        {
          workspaceId: 'ws_owner',
          name: 'Acme',
          alias: 'acme',
          role: 'owner',
          members: [{ ...me, role: 'owner' }, person('user_admin', 'admin')],
        },
      ],
    });
    const members = accountApi().workspaces.members;

    const refusals = await Promise.all([
      failureOf(members.update({ workspaceId: 'ws_admin', userId: 'user_owner', role: 'member' })),
      failureOf(members.remove({ workspaceId: 'ws_admin', userId: 'user_owner' })),
      failureOf(members.remove({ workspaceId: 'ws_owner', userId: me.id })),
      failureOf(members.update({ workspaceId: 'ws_owner', userId: me.id, role: 'admin' })),
      failureOf(accountApi().workspaces.leave({ workspaceId: 'ws_owner' })),
    ]);

    const named = (code: string, reason: string) =>
      expect.objectContaining({ code, defined: true, data: { reasons: [reason] } });
    expect(refusals).toEqual([
      named('INSUFFICIENT_ROLE', 'insufficient_role'),
      named('INSUFFICIENT_ROLE', 'insufficient_role'),
      named('SELF', 'self'),
      named('LAST_OWNER', 'last_owner'),
      expect.objectContaining({ code: 'LAST_OWNER', defined: true }),
    ]);
  });

  test('member writes apply, and the leave decision a workspace lists is what leaving answers', async () => {
    const me = {
      ...SETTINGS_API_ACCOUNT,
      userId: SETTINGS_API_ACCOUNT.id,
      status: 'active',
      removedAt: null,
    } as const;
    const fake = install({
      workspaces: [
        {
          workspaceId: 'ws_acme',
          name: 'Acme',
          alias: 'acme',
          role: 'owner',
          members: [
            { ...me, role: 'owner' },
            {
              userId: 'user_ada',
              name: 'Ada',
              email: 'ada@acme.test',
              role: 'admin',
              status: 'active',
              removedAt: null,
            },
            {
              userId: 'user_bo',
              name: 'Bo',
              email: 'bo@acme.test',
              role: 'member',
              status: 'active',
              removedAt: null,
            },
          ],
        },
      ],
      brains: [
        {
          brainId: BRAIN_ID,
          workspaceId: 'ws_acme',
          name: 'Docs',
          alias: 'docs',
          role: 'owner',
        },
      ],
    });
    const api = accountApi();

    await api.workspaces.members.update({
      workspaceId: 'ws_acme',
      userId: 'user_ada',
      role: 'owner',
    });
    await api.workspaces.members.remove({ workspaceId: 'ws_acme', userId: 'user_bo' });
    const roster = {
      items: [
        ...(await api.workspaces.members.list({ workspaceId: 'ws_acme' })).items,
        ...(await api.workspaces.members.list({ workspaceId: 'ws_acme', status: 'removed' })).items,
      ],
    };
    const [listed] = (await api.workspaces.list({})).items;
    const leaving = await failureOf(api.workspaces.leave({ workspaceId: 'ws_acme' }));

    expect(roster.items.map(({ user, role, status }) => [user.id, role, status])).toEqual([
      [me.id, 'owner', 'active'],
      ['user_ada', 'owner', 'active'],
      ['user_bo', 'member', 'removed'],
    ]);
    const soleOwned = { brains: [{ brainId: BRAIN_ID, name: 'Docs' }] };
    expect(listed?.capabilities.leave).toEqual({ allowed: false, reasons: ['last_brain_owner'] });
    expect(leaving).toMatchObject({ code: 'LAST_BRAIN_OWNER', defined: true, data: soleOwned });

    fake.brains.delete(BRAIN_ID);
    expect((await api.workspaces.list({})).items[0]?.capabilities.leave).toEqual({
      allowed: true,
      reasons: [],
    });
    expect(await api.workspaces.leave({ workspaceId: 'ws_acme' })).toEqual({
      workspaceId: 'ws_acme',
    });
    expect((await api.workspaces.list({})).items).toEqual([]);
  });

  test.each([
    { workspaceId: 'acme', brainId: 'docs' },
    { workspaceId: 'ws_acme', brainId: 'docs' },
    { workspaceId: 'acme', brainId: BRAIN_ID },
    { workspaceId: 'ws_acme', brainId: BRAIN_ID },
  ])(
    'a brain read at /v1/workspaces/$workspaceId/brains/$brainId answers the brain those references name, as the server resolves them',
    async ({ workspaceId, brainId }) => {
      const fake = install(ACME_AND_BETA);

      const brain = await accountApi().workspaces.brains.get({ workspaceId, brainId });

      expect(brain).toMatchObject({ id: BRAIN_ID, workspaceId: 'ws_acme', name: 'Docs' });
      expect(fake.requests.map(({ operation, params }) => [operation, params.brainId])).toEqual([
        ['brains.get', brainId],
      ]);
    },
  );

  test.each([
    { workspaceId: 'beta', brainId: 'docs' },
    { workspaceId: 'beta', brainId: BRAIN_ID },
    { workspaceId: 'nowhere', brainId: 'docs' },
    { workspaceId: 'acme', brainId: 'plans' },
    { workspaceId: 'acme', brainId: 'nothing' },
  ])(
    'a brain read at /v1/workspaces/$workspaceId/brains/$brainId answers not found, as the server does for references that name no brain in that workspace',
    async ({ workspaceId, brainId }) => {
      install(ACME_AND_BETA);

      const refused = await failureOf(accountApi().workspaces.brains.get({ workspaceId, brainId }));

      expect(refused).toMatchObject({ code: 'NOT_FOUND' });
    },
  );

  test('mixed invitation pages keep newest-first order and counts after a refused document decline', async () => {
    const shared = {
      workspaceId: 'ws_acme',
      workspaceName: 'Acme',
      workspaceAlias: 'acme',
      invitedBy: { id: 'user-ada', name: 'Ada', image: null, email: 'ada@example.test' },
      email: SETTINGS_API_ACCOUNT.email,
      status: 'pending',
      acceptedByYou: false,
      expiresAt: '2027-01-01T00:00:00.000Z',
    };
    install({
      invitationsForYou: [
        {
          ...shared,
          kind: 'workspace',
          id: 'inv-acme',
          role: 'member',
          brains: [],
          member: false,
          createdAt: '2026-12-01T12:00:00.000Z',
        },
      ],
      fileInvitationsForYou: [
        {
          ...shared,
          kind: 'document',
          id: 'finv-roadmap',
          role: 'viewer',
          brainId: BRAIN_ID,
          brainAlias: 'docs',
          documentId: '3f6b8d21-9c4e-4a7b-b2d5-1e8f0c6a9d34',
          documentTitle: 'Roadmap',
          path: 'Roadmap.md',
          createdAt: '2026-12-02T12:00:00.000Z',
        },
      ],
    });
    const api = accountApi();
    const options = { kind: 'all', limit: 1, includeTotalCount: true } as const;
    const first = await api.me.invitations.list(options);
    expect(first).toMatchObject({ items: [{ kind: 'document', role: 'viewer' }], totalCount: 2 });
    if (first.nextCursor === null) throw new Error('expected a second invitation page');
    const declined = await failureOf(api.me.invitations.decline({ invitationId: 'finv-roadmap' }));
    expect(classifyPublicApiError(declined)).toMatchObject({
      cause: 'DOCUMENT_INVITATION_DECLINE_UNSUPPORTED',
      status: 409,
    });
    const second = await api.me.invitations.list({ ...options, cursor: first.nextCursor });
    expect(second).toMatchObject({
      items: [{ kind: 'workspace', role: 'member' }],
      totalCount: 2,
      nextCursor: null,
    });
  });

  test('the invitations you sent are the pending ones this account sent or last resent', async () => {
    const fake = install({
      workspaces: [
        {
          workspaceId: 'ws_acme',
          name: 'Acme',
          alias: 'acme',
          invitations: [
            {
              kind: 'workspace',
              id: 'inv_olu',
              email: 'olu@example.com',
              role: 'member',
              status: 'pending',
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
              brains: [],
            },
          ],
        },
      ],
    });
    const api = accountApi();
    const sent = async () =>
      (
        await api.workspaces.invitations.list({
          workspaceId: 'ws_acme',
          sender: 'me',
          status: 'pending',
        })
      ).items.map((invitation) => {
        if (invitation.kind !== 'workspace') throw new Error('expected a workspace invitation');
        expect(invitation.invitedBy.id).toBe(SETTINGS_API_ACCOUNT.id);
        expect(invitation).not.toHaveProperty('invitationUrl');
        expect(invitation).not.toHaveProperty('emailDelivery');
        return invitation.id;
      });

    const beforeSending = await sent();
    const created = await api.workspaces.invitations.create({
      kind: 'workspace',
      workspaceId: 'ws_acme',
      email: 'lin@example.com',
      role: 'member',
      brains: [],
    });
    if (created.kind !== 'workspace') throw new Error('expected a workspace invitation');
    const invitationId = created.id;
    const afterSending = await sent();
    const resent = await api.workspaces.invitations.resend({
      workspaceId: 'ws_acme',
      invitationId: 'inv_olu',
    });
    if (resent.kind !== 'workspace') throw new Error('expected a workspace invitation');
    for (const issued of [created, resent]) {
      expect(issued).toMatchObject({
        kind: 'workspace',
        workspaceId: 'ws_acme',
        role: 'member',
        status: 'pending',
        invitedBy: { id: SETTINGS_API_ACCOUNT.id },
        invitationUrl: expect.any(String),
        emailDelivery: 'sent',
      });
    }
    const afterResending = await sent();
    await api.workspaces.invitations.delete({ workspaceId: 'ws_acme', invitationId });
    const afterCanceling = await sent();
    fake.serverNow = () => Date.parse(resent.expiresAt);
    const onceExpired = await sent();

    expect([beforeSending, afterSending, afterResending, afterCanceling, onceExpired]).toEqual([
      [],
      [invitationId],
      [invitationId, 'inv_olu'],
      ['inv_olu'],
      [],
    ]);
  });

  test('a deleted account is refused as Cloud refuses it: 403 from the management API and 401 from a brain', async () => {
    install({
      ...ACME_AND_BETA,
      account: { ...SETTINGS_API_ACCOUNT, deactivatedAt: '2026-11-13T12:00:00.000Z' },
    });
    const api = accountApi();

    const management = await failureOf(api.workspaces.list({}));
    const brain = await failureOf(api.brains.settings.get({ brainId: BRAIN_ID }));

    expect(classifyPublicApiError(management)).toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(classifyPublicApiError(brain)).toMatchObject({ code: 'UNAUTHORIZED', status: 401 });
  });

  test('a member cancels an invitation they sent, but cannot resend it or cancel one someone else sent', async () => {
    install({
      workspaces: [
        {
          workspaceId: 'ws_acme',
          name: 'Acme',
          alias: 'acme',
          role: 'member',
          companyDomains: ['example.com'],
          invitations: [
            {
              kind: 'workspace',
              id: 'inv_from_owner',
              email: 'olu@example.com',
              role: 'member',
              status: 'pending',
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
              brains: [],
            },
          ],
        },
      ],
    });
    const api = accountApi();
    const created = await api.workspaces.invitations.create({
      kind: 'workspace',
      workspaceId: 'ws_acme',
      email: 'lin@example.com',
      role: 'member',
      brains: [],
    });

    if (created.kind !== 'workspace') throw new Error('expected a workspace invitation');
    const invitationId = created.id;
    const resend = await failureOf(
      api.workspaces.invitations.resend({ workspaceId: 'ws_acme', invitationId }),
    );
    const othersCancel = await failureOf(
      api.workspaces.invitations.delete({ workspaceId: 'ws_acme', invitationId: 'inv_from_owner' }),
    );
    const canceled = await api.workspaces.invitations.delete({
      workspaceId: 'ws_acme',
      invitationId,
    });
    const sent = await api.workspaces.invitations.list({
      workspaceId: 'ws_acme',
      sender: 'me',
      status: 'pending',
    });

    expect([
      classifyPublicApiError(resend).status,
      classifyPublicApiError(othersCancel).status,
      canceled.kind === 'workspace' ? canceled.id : null,
      sent.items,
    ]).toEqual([403, 403, invitationId, []]);
  });

  test.each([
    { session: 'signed-out', account: null, status: 401, code: 'UNAUTHORIZED' },
    {
      session: 'deleted',
      account: { ...SETTINGS_API_ACCOUNT, deactivatedAt: '2026-11-13T12:00:00.000Z' },
      status: 403,
      code: 'FORBIDDEN',
    },
  ])(
    'a $session account is refused the notification reads as Cloud refuses them, though the notifications fake beneath would answer',
    async ({ account, status, code }) => {
      installNotificationsApi().items = unreadNotifications(2);
      install({ account });
      const api = accountApi();

      const refused = await Promise.all([
        failureOf(api.me.notifications.list({ unread: true, limit: 0, includeTotalCount: true })),
        failureOf(api.me.notifications.list({})),
      ]);

      expect(refused.map((failure) => classifyPublicApiError(failure))).toEqual([
        expect.objectContaining({ status, code }),
        expect.objectContaining({ status, code }),
      ]);
    },
  );

  test('once uninstalled, the fake answers nothing and fetch reaches what was installed beneath it', async () => {
    const beneath = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', beneath);
    const fake = install();
    fake.uninstall();

    const me = await fetch('/v1/me');

    expect([me.status, fake.requests]).toEqual([204, []]);
  });
});

const UNOPENED_ID = '3c7e1a9d-2f4b-4d6e-8a1c-5b9f0e3d7a24';

describe('usage reads in the settings API fake', () => {
  test('the workspace list carries usage only when asked for, totalled over every brain in the workspace', async () => {
    install({
      workspaces: [
        {
          workspaceId: 'ws_acme',
          name: 'Acme',
          alias: 'acme',
          usageLimits: { documentStorage: 10_000, assetStorage: 50_000, brainCount: 3 },
        },
        { workspaceId: 'ws_beta', name: 'Beta', alias: 'beta' },
      ],
      brains: [
        {
          brainId: BRAIN_ID,
          workspaceId: 'ws_acme',
          name: 'Docs',
          alias: 'docs',
          storedBytes: { text: 4_000, files: 51_000 },
        },
        {
          brainId: PLANS_ID,
          workspaceId: 'ws_beta',
          name: 'Plans',
          alias: 'plans',
          storedBytes: { text: 700, files: 900 },
        },
      ],
      privateBrains: [
        { brainId: UNOPENED_ID, workspaceId: 'ws_acme', storedBytes: { text: 2_000 } },
      ],
    });
    const api = accountApi();

    const plain = await api.workspaces.list({ sortOrder: 'asc' });
    const counted = await api.workspaces.list({ includeUsage: true, sortOrder: 'asc' });

    expect(plain.items.map((workspace) => workspace.usage)).toEqual([undefined, undefined]);
    expect(counted.items.map(({ id: workspaceId, usage }) => [workspaceId, usage])).toEqual([
      [
        'ws_acme',
        {
          documentStorage: { unit: 'bytes', used: 6_000, limit: 10_000, status: 'within' },
          assetStorage: { unit: 'bytes', used: 51_000, limit: 50_000, status: 'over' },
          brainCount: { unit: 'count', used: 2, limit: 3, status: 'within' },
        },
      ],
      [
        'ws_beta',
        {
          documentStorage: { unit: 'bytes', used: 700, limit: 10_000_000_000, status: 'within' },
          assetStorage: { unit: 'bytes', used: 900, limit: 50_000_000_000, status: 'within' },
          brainCount: { unit: 'count', used: 1, limit: null, status: 'within' },
        },
      ],
    ]);
  });

  test('while one workspace’s usage cannot be read, the usage list answers 500 and the plain list still answers', async () => {
    const fake = install(ACME_AND_BETA);
    const api = accountApi();
    fake.setUsageUnavailable('ws_beta', true);

    const refused = await failureOf(api.workspaces.list({ includeUsage: true }));
    const plain = await api.workspaces.list({ sortOrder: 'asc' });
    fake.setUsageUnavailable('ws_beta', false);
    const recovered = await api.workspaces.list({ includeUsage: true, sortOrder: 'asc' });

    expect(classifyPublicApiError(refused)).toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      status: 500,
    });
    expect(plain.items.map(({ id: workspaceId }) => workspaceId)).toEqual(['ws_acme', 'ws_beta']);
    expect(recovered.items.map(({ usage }) => usage && Object.keys(usage))).toEqual([
      ['documentStorage', 'assetStorage', 'brainCount'],
      ['documentStorage', 'assetStorage', 'brainCount'],
    ]);
  });

  test('one workspace reads by ID or alias as the list shows it, is not found outside the account’s workspaces, and refuses usage only while its own billing cannot be read', async () => {
    const fake = install({
      ...ACME_AND_BETA,
      companyWorkspaces: [
        {
          id: 'ws_corp',
          name: 'Corp',
          alias: 'corp',
          domain: 'example.com',
        },
      ],
    });
    const api = accountApi();

    const listed = await api.workspaces.list({ includeUsage: true });
    const byId = await api.workspaces.get({ workspaceId: 'ws_acme', includeUsage: true });
    const byAlias = await api.workspaces.get({ workspaceId: 'acme', includeUsage: true });
    const plain = await api.workspaces.get({ workspaceId: 'acme' });
    const joinable = await failureOf(api.workspaces.get({ workspaceId: 'corp' }));
    const unknown = await failureOf(api.workspaces.get({ workspaceId: 'nobody' }));
    fake.setUsageUnavailable('ws_beta', true);
    const readable = await api.workspaces.get({ workspaceId: 'ws_acme', includeUsage: true });
    const unreadable = await failureOf(
      api.workspaces.get({ workspaceId: 'ws_beta', includeUsage: true }),
    );
    const unreadableWithoutUsage = await api.workspaces.get({ workspaceId: 'beta' });

    expect(byId).toEqual(listed.items.find(({ id: workspaceId }) => workspaceId === 'ws_acme'));
    expect(byId.usage?.brainCount.used).toBe(1);
    expect(byAlias).toEqual(byId);
    expect(plain).toEqual({ ...byId, usage: undefined });
    expect(classifyPublicApiError(joinable)).toMatchObject({ code: 'NOT_FOUND', status: 404 });
    expect(classifyPublicApiError(unknown)).toMatchObject({ code: 'NOT_FOUND', status: 404 });
    expect(readable).toEqual(byId);
    expect(classifyPublicApiError(unreadable)).toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      status: 500,
    });
    expect(unreadableWithoutUsage.id).toBe('ws_beta');
    expect(unreadableWithoutUsage.usage).toBeUndefined();
    expect(fake.violations).toEqual([]);
  });

  test('the brain list pages by cursor and limit, newest first and brains made at the same moment by brain ID descending', async () => {
    install({
      workspaces: [{ workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' }],
      brains: [
        {
          brainId: 'b4000003-0000-4000-8000-000000000000',
          workspaceId: 'ws_acme',
          name: 'Gamma',
          alias: 'gamma',
        },
        {
          brainId: 'b4000001-0000-4000-8000-000000000000',
          workspaceId: 'ws_acme',
          name: 'Alpha',
          alias: 'alpha',
        },
        {
          brainId: 'b4000002-0000-4000-8000-000000000000',
          workspaceId: 'ws_acme',
          name: 'Beta',
          alias: 'beta',
        },
      ],
    });
    const api = accountApi();

    const first = await api.brains.list({ workspaceId: 'ws_acme', limit: 2 });
    const second = await api.brains.list({
      workspaceId: 'ws_acme',
      limit: 2,
      cursor: first.nextCursor ?? undefined,
    });

    expect(first.items.map(({ id: brainId }) => brainId)).toEqual([
      'b4000003-0000-4000-8000-000000000000',
      'b4000002-0000-4000-8000-000000000000',
    ]);
    expect(first.nextCursor).not.toBeNull();
    expect([second.items.map(({ id: brainId }) => brainId), second.nextCursor]).toEqual([
      ['b4000001-0000-4000-8000-000000000000'],
      null,
    ]);
  });

  test('open brain rows carry their Owners, sorted by name, and their usage only when usage is asked for', async () => {
    install({
      workspaces: [{ workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' }],
      brains: [
        {
          brainId: BRAIN_ID,
          workspaceId: 'ws_acme',
          name: 'Docs',
          alias: 'docs',
          role: 'owner',
          storedBytes: { text: 1_200, files: 3_400 },
          people: [
            {
              userId: 'user_ada',
              name: 'Ada',
              email: 'ada@acme.test',
              role: 'owner',
              workspaceIds: ['ws_acme'],
            },
            {
              userId: 'user_ed',
              name: 'Ed',
              email: 'ed@acme.test',
              role: 'editor',
              workspaceIds: ['ws_acme'],
            },
          ],
        },
        { brainId: PLANS_ID, workspaceId: 'ws_acme', name: 'Plans', alias: 'plans' },
      ],
    });
    const api = accountApi();

    const plain = await api.brains.list({ workspaceId: 'ws_acme' });
    const counted = await api.brains.list({ workspaceId: 'ws_acme', includeUsage: true });

    const expectedOwners = [
      { id: 'user_ada', name: 'Ada', image: null, email: 'ada@acme.test' },
      { id: SETTINGS_API_ACCOUNT.id, name: 'Sam', image: null, email: 'sam@example.com' },
    ];
    const shown = ({ items }: typeof plain) =>
      items.map(({ id: brainId, owners, usage }) => ({ brainId, owners, usage }));
    expect(shown(plain)).toEqual([
      { brainId: PLANS_ID, owners: [], usage: undefined },
      {
        brainId: BRAIN_ID,
        owners: expectedOwners,
        usage: undefined,
      },
    ]);
    expect(shown(counted)).toEqual([
      {
        brainId: PLANS_ID,
        owners: [],
        usage: {
          documentStorage: { unit: 'bytes', used: 0, limit: null, status: 'within' },
          assetStorage: { unit: 'bytes', used: 0, limit: null, status: 'within' },
          ...UNREPORTED_BRAIN_ONLY,
        },
      },
      {
        brainId: BRAIN_ID,
        owners: expectedOwners,
        usage: {
          documentStorage: { unit: 'bytes', used: 1_200, limit: null, status: 'within' },
          assetStorage: { unit: 'bytes', used: 3_400, limit: null, status: 'within' },
          ...UNREPORTED_BRAIN_ONLY,
        },
      },
    ]);
  });

  test('owners, administrators and members list only the brains they can open, while those they cannot open count in the workspace total', async () => {
    install({
      workspaces: [
        { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' },
        { workspaceId: 'ws_beta', name: 'Beta', alias: 'beta', role: 'admin' },
        { workspaceId: 'ws_gamma', name: 'Gamma', alias: 'gamma', role: 'member' },
      ],
      brains: [{ brainId: BRAIN_ID, workspaceId: 'ws_acme', name: 'Docs', alias: 'docs' }],
      privateBrains: [
        { brainId: UNOPENED_ID, workspaceId: 'ws_acme', storedBytes: { files: 8_000 } },
        { brainId: PLANS_ID, workspaceId: 'ws_beta' },
        { brainId: 'brain-gamma', workspaceId: 'ws_gamma' },
      ],
    });
    const api = accountApi();

    const listed = await Promise.all(
      ['ws_acme', 'ws_beta', 'ws_gamma'].map(async (workspaceId) =>
        (await api.brains.list({ workspaceId, includeUsage: true })).items.map(
          ({ id: brainId }) => brainId,
        ),
      ),
    );
    const totals = await api.workspaces.list({ includeUsage: true });

    expect(listed).toEqual([[BRAIN_ID], [], []]);
    expect(
      totals.items.find(({ id: workspaceId }) => workspaceId === 'ws_acme')?.usage?.assetStorage
        .used,
    ).toBe(8_000);
  });

  test('both brain reads carry the brain’s usage only when usage is asked for', async () => {
    install({
      workspaces: [{ workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' }],
      brains: [
        {
          brainId: BRAIN_ID,
          workspaceId: 'ws_acme',
          name: 'Docs',
          alias: 'docs',
          storedBytes: { text: 1_500 },
        },
      ],
    });
    const api = accountApi();

    const plain = await api.brains.get({ brainId: BRAIN_ID });
    const byId = await api.brains.get({ brainId: BRAIN_ID, includeUsage: true });
    const byAlias = await api.workspaces.brains.get({
      workspaceId: 'acme',
      brainId: 'docs',
      includeUsage: true,
    });

    const counted = {
      documentStorage: { unit: 'bytes', used: 1_500, limit: null, status: 'within' },
      assetStorage: { unit: 'bytes', used: 0, limit: null, status: 'within' },
      ...UNREPORTED_BRAIN_ONLY,
    };
    expect([plain.usage, byId.usage, byAlias.usage]).toEqual([undefined, counted, counted]);
  });
});

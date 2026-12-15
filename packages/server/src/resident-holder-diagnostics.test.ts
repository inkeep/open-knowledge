import type { onAuthenticatePayload } from '@hocuspocus/server';
import { expect, test } from 'vitest';
import {
  createFolderSyncAdmission,
  type FolderSyncConnectionEvidence,
} from './folder-sync/admission.ts';
import { createFolderSyncSocketAdmission } from './folder-sync/socket-admission.ts';
import { residentHolderIdentity, residentHolderSnapshot } from './resident-holder-diagnostics.ts';

async function authenticatedContext(
  evidence: FolderSyncConnectionEvidence,
  context: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { authenticate } = createFolderSyncSocketAdmission({
    admission: createFolderSyncAdmission({}),
    provided: () => evidence,
  });
  const payload = {
    documentName: 'page',
    context,
    requestHeaders: new Headers(),
    connectionConfig: { readOnly: false, isAuthenticated: false },
  } as unknown as onAuthenticatePayload;
  return { ...context, ...(await authenticate.onAuthenticate?.(payload)) };
}

const BINDING = {
  protocol: 1,
  bindingId: '0f6c2b8e-4b1d-4c8a-9e2f-1a2b3c4d5e6f',
  incarnationId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
} as const;

test('holder identity normalizes valid UUIDs without including private context', () => {
  const id = 'ABCDEFAB-1234-4567-89AB-ABCDEFABCDEF';
  expect(
    residentHolderIdentity(
      {
        principalId: 'usr_abcdef123456',
        tabSessionId: id,
        collaborationRoleHint: 'page',
        token: 'private-token',
        documentName: 'private-document',
      },
      id,
      'page',
    ),
  ).toEqual({
    principal_id: 'usr_abcdef123456',
    tab_id: id.toLowerCase(),
    tab_trace_id: 'abcdefab1234456789ababcdefabcdef',
    socket_id: id.toLowerCase(),
    role: 'page',
  });
});

test('holder identity retains a canonical local principal', () => {
  const principalId = 'local-abcdefab-1234-4567-89ab-abcdefabcdef';
  expect(residentHolderIdentity({ principalId }, undefined, 'page').principal_id).toBe(principalId);
});

test.each([
  null,
  undefined,
  'private-context',
  {
    principalId: 'private-principal',
    tabSessionId: 'private-tab',
    collaborationRoleHint: { secret: 'private-hint' },
    token: 'private-token',
  },
])('holder identity excludes malformed identity and private context: %j', (context) => {
  expect(residentHolderIdentity(context, 'private-socket', 'page')).toEqual({
    principal_id: undefined,
    tab_id: undefined,
    tab_trace_id: undefined,
    socket_id: undefined,
    role: 'unknown',
  });
});

test.each(['page', 'live-embed'] as const)(
  'holder identity retains the bounded %s role',
  (role) => {
    expect(residentHolderIdentity({ collaborationRoleHint: role }, undefined, 'page').role).toBe(
      role === 'live-embed' ? 'live_embed' : role,
    );
  },
);

test.each(
  [undefined, null, 'private-role', 'system', 'unknown', 7, ['page']].map(
    (collaborationRoleHint) => ({
      collaborationRoleHint,
    }),
  ),
)('legacy or malformed role hints become unknown: %j', ({ collaborationRoleHint }) => {
  expect(residentHolderIdentity({ collaborationRoleHint }, undefined, 'page').role).toBe('unknown');
});

test.each([
  { purpose: 'daemon-folder-sync', ...BINDING },
  { purpose: 'daemon-legacy', reason: 'protocol-missing' },
] as const)(
  'a connection verified as folder sync reports the folder_sync role: $purpose',
  async (evidence) => {
    for (const collaborationRoleHint of [undefined, 'page', 'live-embed'])
      expect(
        residentHolderIdentity(
          await authenticatedContext(evidence, { collaborationRoleHint }),
          undefined,
        ).role,
      ).toBe('folder_sync');
  },
);

test.each([
  { evidence: { purpose: 'other' }, hint: 'page', role: 'page' },
  { evidence: { purpose: 'unverified' }, hint: 'live-embed', role: 'live_embed' },
  { evidence: { purpose: 'other' }, hint: undefined, role: 'unknown' },
] as const)(
  'a connection not verified as folder sync keeps its hinted role: $evidence.purpose with hint $hint',
  async ({ evidence, hint, role }) => {
    expect(
      residentHolderIdentity(
        await authenticatedContext(evidence, { collaborationRoleHint: hint }),
        undefined,
      ).role,
    ).toBe(role);
  },
);

test('folder sync holders are counted under their own role in the census', async () => {
  const folderSync = await authenticatedContext(
    { purpose: 'daemon-legacy', reason: 'protocol-missing' },
    {},
  );
  const census = residentHolderSnapshot([
    {
      getText: () => ({ toString: () => 'abc' }),
      getConnections: () => [
        { context: folderSync, socketId: '11111111-1111-4111-8111-111111111111' },
        {
          context: { collaborationRoleHint: 'page' },
          socketId: '22222222-2222-4222-8222-222222222222',
        },
      ],
      getConnectionsCount: () => 2,
    },
  ]);
  expect(census.roles).toEqual({ page: 1, live_embed: 0, folder_sync: 1, unknown: 0 });
});

test('unknown identities and sockets remain in totals', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const connections = [
    { context: { principalId: 'usr_abcdef123456', collaborationRoleHint: 'page' }, socketId: id },
    {
      context: { principalId: 'usr_abcdef123456', tabSessionId: id },
      socketId: 'private-invalid-socket',
    },
  ];
  const document = {
    getConnections: () => connections,
    getConnectionsCount: () => 4,
    getText: () => ({ toString: () => 'café' }),
  };
  const census = residentHolderSnapshot([document]);
  expect(census).toMatchObject({
    websocket_connections: 2,
    physical_sockets: 1,
    direct_connections: 2,
    unknown_identity_connections: 1,
    unknown_socket_connections: 1,
    known_source_bytes: 5,
    clients: 1,
    principals: 1,
    shared_documents: 0,
    roles: { page: 1, live_embed: 0, folder_sync: 0, unknown: 1 },
    omitted_clients: 0,
    omitted_connections: 0,
    sample: [
      {
        principal_id: 'usr_abcdef123456',
        tab_id: id,
        documents: 1,
        connections: 1,
        source_bytes: 5,
      },
    ],
  });
  expect(JSON.stringify(census)).not.toContain('private-');
});

test('duplicate subscriptions count once per client source while shared client totals remain nonadditive', () => {
  const first = {
    principalId: 'usr_abcdef123456',
    tabSessionId: '11111111-1111-4111-8111-111111111111',
  };
  const second = {
    principalId: 'usr_abcdef654321',
    tabSessionId: '22222222-2222-4222-8222-222222222222',
  };
  const census = residentHolderSnapshot([
    {
      getText: () => ({ toString: () => 'abc' }),
      getConnections: () =>
        [first, first, second].map((context) => ({ context, socketId: context.tabSessionId })),
      getConnectionsCount: () => 3,
    },
  ]);
  expect(census).toMatchObject({
    known_source_bytes: 3,
    clients: 2,
    principals: 2,
    shared_documents: 1,
    websocket_connections: 3,
    physical_sockets: 2,
    unknown_identity_connections: 0,
    sample: [
      { principal_id: first.principalId, documents: 1, connections: 2, source_bytes: 3 },
      { principal_id: second.principalId, documents: 1, connections: 1, source_bytes: 3 },
    ],
  });
});

test('holder sample ranks the heaviest canonical clients and bounds omissions', () => {
  const principalId = 'usr_abcdef123456';
  const tabId = (weight: number) => `00000000-0000-4000-8000-${String(weight).padStart(12, '0')}`;
  const documents = Array.from({ length: 10 }, (_, index) => {
    const weight = index + 1;
    const tabSessionId = tabId(weight);
    return {
      getText: () => ({ toString: () => 'x'.repeat(weight) }),
      getConnections: () => [
        {
          context: { principalId, tabSessionId, collaborationRoleHint: 'page' },
          socketId: tabSessionId,
        },
      ],
      getConnectionsCount: () => 1,
    };
  });

  const census = residentHolderSnapshot(documents);
  expect(census).toMatchObject({ clients: 10, omitted_clients: 2, omitted_connections: 2 });
  expect(census.sample.map(({ tab_id, source_bytes }) => ({ tab_id, source_bytes }))).toEqual([
    { tab_id: tabId(10), source_bytes: 10 },
    { tab_id: tabId(9), source_bytes: 9 },
    { tab_id: tabId(8), source_bytes: 8 },
    { tab_id: tabId(7), source_bytes: 7 },
    { tab_id: tabId(6), source_bytes: 6 },
    { tab_id: tabId(5), source_bytes: 5 },
    { tab_id: tabId(4), source_bytes: 4 },
    { tab_id: tabId(3), source_bytes: 3 },
  ]);
});

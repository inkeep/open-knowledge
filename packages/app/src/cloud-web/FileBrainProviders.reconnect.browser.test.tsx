import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  brainCapabilities,
  createPublicApiClient,
  documentCapabilities,
  type PublicApiOutputs,
} from '@inkeep/openknowledge-core/public-api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { type ReactNode, useLayoutEffect } from 'react';
import { afterEach, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import { DocumentProvider, useDocumentContext } from '@/editor/DocumentContext';
import type { ReadOnlyDocument } from '@/editor/read-only-document';
import { holdBrainAdmission } from '@/lib/brain-admission';
import { switchBrainScope } from '@/lib/brain-scope';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients, pageCloudServer } from '@/lib/data/clients/web-clients';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BrainAccessBoundary } from './BrainAccessBoundary';
import type { BrainAccessClassification } from './brain-access';
import type { FileAccess } from './file-access';

const rig = vi.hoisted(() => ({
  me: vi.fn(),
  resolve: vi.fn(),
  get: vi.fn(),
  navigate: vi.fn(),
  href: '/workspace/project/~/shared.md',
}));
vi.mock('@tanstack/react-router', () => ({
  useRouterState: () => rig.href,
  useMatch: () => null,
  useRouter: () => ({ navigate: rig.navigate }),
}));
vi.mock('./shell-data', () => ({
  accountApiOf: () => ({
    me: { get: rig.me },
    brains: { documents: { get: rig.get } },
  }),
  workspaceBrainApiOf: () => ({ brains: { documents: { lookup: rig.resolve } } }),
  knownSignedInAccount: () => undefined,
}));
vi.mock('./BrainConnecting', () => ({ BrainConnecting: () => null }));
vi.mock('./BrainSkeleton', () => ({ BrainSkeleton: () => <span>Connecting</span> }));
vi.mock('./BrainUnavailable', () => ({
  BrainUnavailable: ({ reason }: { reason: string }) => <span>Unavailable: {reason}</span>,
}));
vi.mock('@/App', () => ({
  BrainProviders: ({ file, children }: { file: ReadOnlyDocument; children: ReactNode }) => (
    <DocumentProvider readOnlyDocument={file}>{children}</DocumentProvider>
  ),
}));

import { FileBrainProviders } from './FileBrainProviders';

const access: FileAccess = {
  kind: 'file',
  workspaceId: 'review-crew',
  brainId: '11111111-2222-4333-8444-555555555555',
  documentId: '22222222-2222-4333-8444-555555555555',
  path: storedDocumentPath('shared.md'),
  docName: 'shared.md',
  docExt: '.md',
  principalId: 'guest-id',
  capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
};
const fileAnswer = {
  kind: 'document',
  id: access.documentId,
  brainId: access.brainId,
  path: 'shared.md',
  createdAt: '2026-09-01T09:00:00.000Z',
  updatedAt: '2026-10-02T10:30:00.000Z',
  title: 'Shared',
  documentType: 'markdown',
  size: 12,
  version: '1.4',
  executable: false,
  capabilities: access.capabilities,
};
const clients: QueryClient[] = [];
beforeAll(() => {
  installClients(
    createWebClients({
      cloudServer: pageCloudServer(),
      onSignedIn: () => {},
    }),
  );
});

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  vi.clearAllMocks();
  switchBrainScope({ brainPath: null });
  rig.href = '/workspace/project/~/shared.md';
});

async function mount(fromMember = false) {
  let context: ReturnType<typeof useDocumentContext> | undefined;
  function Document() {
    const current = useDocumentContext();
    useLayoutEffect(() => {
      context = current;
    }, [current]);
    return <span>Shared document content</span>;
  }
  rig.me.mockResolvedValue({
    userId: access.principalId,
    name: 'Guest',
    email: 'guest@example.test',
  });
  rig.resolve.mockResolvedValue(fileAnswer);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  const fileView = () => (
    <FileBrainProviders access={access} workspace="workspace" brain="project">
      <Document />
    </FileBrainProviders>
  );
  const member: BrainAccessClassification = {
    kind: 'member',
    principalId: access.principalId,
    brain: {
      id: access.brainId,
      workspaceId: access.workspaceId,
      name: 'Project',
      alias: 'project',
      description: '',
      audience: 'team',
      status: 'ready',
      origin: null,
      url: null,
      collabUrl: null,
      createdAt: '2026-09-01T09:00:00.000Z',
      updatedAt: '2026-10-02T10:30:00.000Z',
      ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
    },
  };
  const view = (classification: BrainAccessClassification = access) => (
    <QueryClientProvider client={client}>
      {fromMember ? (
        <BrainAccessBoundary access={classification} brainPath="/team/project">
          {(shown) => (shown.kind === 'member' ? <span>Project member</span> : fileView())}
        </BrainAccessBoundary>
      ) : (
        fileView()
      )}
    </QueryClientProvider>
  );
  const rendered = renderWithI18n(view(fromMember ? member : access));
  if (fromMember) {
    await screen.findByText('Project member');
    act(() => holdBrainAdmission());
    rendered.rerender(view(access));
  }
  await waitFor(() => expect(context?.collaborationSession).toBeTruthy());
  const session = context?.collaborationSession;
  if (!session) throw new Error('Guest collaboration session missing');
  expect(screen.getByText('Shared document content')).toBeTruthy();
  const pool = context?.providerPool;
  if (!pool) throw new Error('Guest provider pool missing');
  return {
    session,
    pool,
    refresh: () => rendered.rerender(view()),
    currentPool: () => context?.providerPool,
  };
}

test('a removed member enters its retained file grant and brain refusals cannot detach that file', async () => {
  switchBrainScope({ brainPath: '/workspace/project' });
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase() === 'POST' &&
    new URL(input instanceof Request ? input.url : String(input), location.href).pathname ===
      `/v1/me/brains/${access.brainId}/mark-opened`
      ? Promise.resolve(
          Response.json({
            brainId: access.brainId,
            lastOpenedAt: new Date().toISOString(),
          } satisfies PublicApiOutputs['me']['brains']['markOpened']),
        )
      : beneath(input, init),
  );
  onTestFinished(() => vi.stubGlobal('fetch', beneath));
  installClients(
    createWebClients({
      cloudServer: pageCloudServer(),
      onSignedIn: () => {},
    }),
  );
  const { pool } = await mount(true);
  const entry = pool.open(access.docName);
  if (!entry) throw new Error('Guest provider missing');
  await waitFor(() => expect(entry.provider.isAttached).toBe(true));
  act(() => holdBrainAdmission());
  expect(entry.provider.isAttached).toBe(true);
  expect(screen.getByText('Shared document content')).toBeTruthy();
  expect(screen.queryByText('Project member')).toBeNull();
});

test.each([
  { code: 1006, reason: '' },
  { code: 1008, reason: 'Project authorization changed' },
])(
  'a $code close clears the shared file when stable-ID HTTP revalidation refuses access',
  async (event) => {
    const requests: string[] = [];
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://app.example.test',
      validation: 'full',
      fetch: async (input) => {
        requests.push(String(input));
        return Response.json(
          {
            defined: true,
            code: 'NOT_FOUND',
            message: 'File not found',
            data: { resource: 'brain' },
          },
          { status: 404 },
        );
      },
    });
    rig.get.mockImplementation((input, options) => api.brains.documents.get(input, options));
    const { session } = await mount();
    act(() => session.websocket.emit('close', { event }));
    await screen.findByText('Unavailable: refused');
    expect(screen.queryByText('Shared document content')).toBeNull();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain(access.documentId);
  },
);

test('an authorization-change close keeps the shared file when its stable-ID permission remains valid', async () => {
  rig.get.mockResolvedValue(fileAnswer);
  const { session } = await mount();
  act(() =>
    session.websocket.emit('close', {
      event: { code: 1008, reason: 'Project authorization changed' },
    }),
  );
  await waitFor(() =>
    expect(rig.get).toHaveBeenCalledWith(
      { brainId: access.brainId, documentId: access.documentId },
      { signal: expect.any(AbortSignal) },
    ),
  );
  expect(screen.getByText('Shared document content')).toBeTruthy();
  expect(screen.queryByText('Unavailable: refused')).toBeNull();
});

test('an authorization-change close follows an extension-only rename to the path the stable ID answers', async () => {
  rig.get.mockResolvedValue({
    ...fileAnswer,
    path: 'shared.mdx',
  });
  const { session } = await mount();
  act(() =>
    session.websocket.emit('close', {
      event: { code: 1008, reason: 'Project authorization changed' },
    }),
  );
  await waitFor(() =>
    expect(rig.navigate).toHaveBeenCalledWith({
      href: '/workspace/project/~/shared.mdx',
      replace: true,
    }),
  );
});

test.each([
  [404, 'NOT_FOUND', 'refused'],
  [503, 'SERVICE_UNAVAILABLE', 'could-not-connect'],
] as const)(
  'a protocol permission denial uses stable-ID HTTP %s to determine the screen',
  async (status, code, failure) => {
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://app.example.test',
      validation: 'full',
      fetch: async () =>
        Response.json(
          {
            defined: true,
            code,
            message: 'File unavailable',
            ...(status === 404 ? { data: { resource: 'brain' } } : {}),
          },
          { status },
        ),
    });
    rig.get.mockImplementation((input, options) => api.brains.documents.get(input, options));
    const { pool } = await mount();
    const entry = pool.open(access.docName);
    if (!entry) throw new Error('Guest provider missing');
    act(() => entry.provider.permissionDeniedHandler('permission-denied'));
    await screen.findByText(`Unavailable: ${failure}`);
    expect(screen.queryByText('Shared document content')).toBeNull();
    expect(rig.get).toHaveBeenCalledWith(
      { brainId: access.brainId, documentId: access.documentId },
      { signal: expect.any(AbortSignal) },
    );
  },
);

test('a stale-name protocol denial follows the still-shared stable ID instead of refusing the Guest', async () => {
  rig.get.mockResolvedValue({
    ...fileAnswer,
    path: 'renamed.md',
  });
  const { pool, refresh, currentPool } = await mount();
  const entry = pool.open(access.docName);
  if (!entry) throw new Error('Guest provider missing');
  act(() => entry.provider.permissionDeniedHandler('permission-denied'));
  await waitFor(() =>
    expect(rig.navigate).toHaveBeenCalledWith({
      href: '/workspace/project/~/renamed.md',
      replace: true,
    }),
  );
  rig.href = '/workspace/project/~/renamed.md';
  refresh();
  await waitFor(() => expect(currentPool()?.readOnlyDocument?.docName).toBe('renamed.md'));
  expect(currentPool()?.readOnlyDocument?.collaborationUrl).toContain(
    `documentId=${access.documentId}`,
  );
  expect(screen.getByText('Shared document content')).toBeTruthy();
  expect(screen.queryByText('Unavailable: refused')).toBeNull();
});

test('a denied subscription with still-valid unchanged file access offers a retry instead of staying detached', async () => {
  rig.get.mockResolvedValue(fileAnswer);
  const { pool } = await mount();
  const entry = pool.open(access.docName);
  if (!entry) throw new Error('Guest provider missing');
  act(() => entry.provider.permissionDeniedHandler('permission-denied'));
  await screen.findByText('Unavailable: could-not-connect');
  expect(screen.queryByText('Shared document content')).toBeNull();
});

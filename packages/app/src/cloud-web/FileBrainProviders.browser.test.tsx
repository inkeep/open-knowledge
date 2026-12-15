import { PRODUCT_NAME } from '@inkeep/openknowledge-core/constants/product';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { CloudServer } from '@inkeep/openknowledge-core/names';
import { createPublicApiClient, documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import {
  focusManager,
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { type ReactNode, useEffect } from 'react';
import { afterEach, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { ReadOnlyDocument } from '@/editor/read-only-document';
import { switchBrainScope } from '@/lib/brain-scope';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients, pageCloudServer } from '@/lib/data/clients/web-clients';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { type FileAccess, presentedFileStateAt, setPresentedBrainAccess } from './file-access';

const rig = vi.hoisted(() => ({
  href: '/workspace/project/~/shared.md',
  ended: false,
  mounts: 0,
  sync: 'synced',
  activeDocName: undefined as string | undefined,
  navigate: vi.fn(),
  live: undefined as ReadOnlyDocument | undefined,
  me: vi.fn(),
  resolve: vi.fn(),
  get: vi.fn(),
  known: undefined as Record<string, unknown> | undefined,
  reconnect: undefined as (() => void) | undefined,
}));
vi.mock('@tanstack/react-router', () => ({
  useRouterState: () => rig.href,
  useMatch: () => null,
  useRouter: () => rig,
}));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activeDocName: rig.activeDocName ?? rig.live?.docName,
    activeProvider: null,
  }),
}));
vi.mock('@/presence/use-sync-status', () => ({ useSyncStatus: () => rig.sync }));
vi.mock('@/lib/brain-session-ended', () => ({ useAccountSessionEnded: () => rig.ended }));
vi.mock('./shell-data', () => ({
  accountApiOf: () => ({
    me: { get: rig.me },
    brains: { documents: { get: rig.get } },
  }),
  workspaceBrainApiOf: () => ({ brains: { documents: { lookup: rig.resolve } } }),
  knownSignedInAccount: () => rig.known,
}));
vi.mock('./BrainConnecting', () => ({ BrainConnecting: () => null }));
vi.mock('./BrainSkeleton', () => ({ BrainSkeleton: () => <span>Connecting</span> }));
vi.mock('./BrainUnavailable', () => ({
  BrainUnavailable: ({
    onRetry,
    reason,
    retryPending,
  }: {
    onRetry?: (source: 'manual' | 'reconnect') => void;
    reason: string;
    retryPending?: boolean;
  }) => {
    const retry = reason === 'could-not-connect' ? onRetry : undefined;
    rig.reconnect = () => retry?.('reconnect');
    return (
      <button
        type="button"
        onClick={() => retry?.('manual')}
        data-reason={reason}
        data-pending={retryPending}
      >
        Unavailable
      </button>
    );
  },
}));
vi.mock('@/App', () => ({
  BrainProviders: ({ file, children }: { file: ReadOnlyDocument; children: ReactNode }) => {
    rig.live = file;
    useEffect(() => {
      rig.mounts++;
    }, []);
    return <div>{children}</div>;
  },
}));

import { FileBrainProviders } from './FileBrainProviders';

const access: FileAccess = {
  kind: 'file',
  workspaceId: 'review-crew',
  brainId: 'project-id',
  documentId: 'file-id',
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
  focusManager.setFocused(undefined);
  onlineManager.setOnline(true);
  vi.clearAllMocks();
  rig.href = '/workspace/project/~/shared.md';
  rig.ended = false;
  rig.mounts = 0;
  rig.sync = 'synced';
  rig.activeDocName = undefined;
  rig.reconnect = undefined;
  rig.live = undefined;
  rig.known = undefined;
});

function mount(image: string | null = null) {
  rig.me.mockResolvedValue({
    userId: access.principalId,
    name: 'Guest',
    email: 'guest@example.test',
    image,
  });
  rig.get.mockResolvedValue({ ...fileAnswer, id: 'shared-id' });
  rig.resolve.mockImplementation(async ({ path }: { path: string }) => ({
    ...fileAnswer,
    path,
    id: `${path.slice(0, -'.md'.length)}-id`,
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = () => (
    <QueryClientProvider client={client}>
      <FileBrainProviders access={access} workspace="workspace" brain="project">
        <span>Document</span>
      </FileBrainProviders>
    </QueryClientProvider>
  );
  focusManager.setFocused(false);
  const result = renderWithI18n(view());
  return { ...result, refresh: () => result.rerender(view()), client };
}

async function focusWindow(client: QueryClient) {
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  await waitFor(() => expect(client.isFetching()).toBe(0));
}

function refusedFileRequest(status = 404) {
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://app.example.test',
    validation: 'full',
    fetch: async () =>
      Response.json(
        {
          defined: true,
          code: status === 404 ? 'NOT_FOUND' : 'FORBIDDEN',
          message: 'File not found',
          ...(status === 404 ? { data: { resource: 'brain' } } : {}),
        },
        { status },
      ),
  });
  return client.brains.documents.get({
    brainId: '11111111-2222-4333-8444-555555555555',
    documentId: '22222222-2222-4333-8444-555555555555',
  });
}

test('a page served from another origin than the Cloud, as a desktop window is, connects the file to the Cloud', async () => {
  installClients(
    createWebClients({
      cloudServer: 'https://cloud.example.test' as CloudServer,
      onSignedIn: () => {},
    }),
  );
  onTestFinished(() =>
    installClients(createWebClients({ cloudServer: pageCloudServer(), onSignedIn: () => {} })),
  );
  mount();
  await screen.findByText('Document');
  expect(rig.live?.collaborationUrl).toBe(
    'wss://cloud.example.test/v1/brains/project-id/collab?documentId=shared-id',
  );
});

test('a page the entry check already found opens with no further request', async () => {
  rig.known = {
    userId: access.principalId,
    name: 'Guest',
    email: 'guest@example.test',
    image: null,
  };
  mount();
  await screen.findByText('Document');
  expect(rig.resolve).not.toHaveBeenCalled();
  expect(rig.get).not.toHaveBeenCalled();
  expect(rig.me).not.toHaveBeenCalled();
  expect(rig.live?.collaborationUrl).toContain('/v1/brains/project-id/collab?documentId=file-id');
  expect(rig.live?.principal).toHaveProperty('displayName', 'Guest');
});

test('a page the entry check found revalidates on focus by its document ID', async () => {
  rig.known = {
    userId: access.principalId,
    name: 'Guest',
    email: 'guest@example.test',
    image: null,
  };
  const { client } = mount();
  await screen.findByText('Document');
  await focusWindow(client);
  expect(rig.get).toHaveBeenCalledWith(
    { brainId: 'project-id', documentId: 'file-id' },
    expect.anything(),
  );
  expect(rig.resolve).not.toHaveBeenCalled();
});

test('a page the entry check found is read again after the reader opens another page and comes back', async () => {
  rig.known = {
    userId: access.principalId,
    name: 'Guest',
    email: 'guest@example.test',
    image: null,
  };
  const { refresh } = mount();
  await screen.findByText('Document');
  rig.href = '/workspace/project/~/another.md';
  refresh();
  await waitFor(() => expect(rig.live?.docName).toBe('another.md'));
  rig.href = '/workspace/project/~/shared.md';
  refresh();
  await waitFor(() =>
    expect(rig.resolve).toHaveBeenCalledWith(
      { brainId: 'project', path: 'shared.md' },
      expect.anything(),
    ),
  );
  await waitFor(() => expect(rig.live?.docName).toBe('shared.md'));
});

test('a page the entry check found is read again when the connection comes back', async () => {
  rig.known = {
    userId: access.principalId,
    name: 'Guest',
    email: 'guest@example.test',
    image: null,
  };
  mount();
  await screen.findByText('Document');
  expect(rig.get).not.toHaveBeenCalled();
  await act(async () => {
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
  });
  await waitFor(() =>
    expect(rig.get).toHaveBeenCalledWith(
      { brainId: 'project-id', documentId: 'file-id' },
      expect.anything(),
    ),
  );
});

test('revalidating the same file keeps its live editor mounted without downloading Markdown', async () => {
  const { client } = mount();
  await screen.findByText('Document');
  expect(rig.mounts).toBe(1);
  expect(rig.live?.collaborationUrl).toContain('/v1/brains/project-id/collab?documentId=shared-id');
  expect(rig.live?.principal.id).toBe(access.principalId);
  const first = rig.live;
  await focusWindow(client);
  expect(rig.get).toHaveBeenCalledTimes(1);
  expect(rig.mounts).toBe(1);
  expect(rig.live?.principal).toBe(first?.principal);
  expect(rig.live?.onRejected).toBe(first?.onRejected);
  expect(screen.queryByText('Connecting')).toBeNull();
});

test.each([
  [
    'the account has a picture',
    'https://images.example/guest.png',
    'https://images.example/guest.png',
  ],
  ['the account has none', null, undefined],
] as const)('the live principal carries the picture when %s', async (_case, image, shown) => {
  mount(image);
  await screen.findByText('Document');
  expect(rig.live?.principal.displayImage).toBe(shown);
  expect(rig.live?.principal).toHaveProperty('displayName', 'Guest');
});

test('refusal clears the current document but cannot poison a different authorized file', async () => {
  const { refresh } = mount();
  await screen.findByText('Document');
  expect(document.title).toBe(`shared · ${PRODUCT_NAME}`);
  const old = rig.live;
  act(() => old?.onRejected('doc-deleted'));
  expect(document.title).toBe(PRODUCT_NAME);
  expect(screen.queryByText('Document')).toBeNull();
  expect(screen.getByText('Unavailable')).toBeTruthy();
  rig.href = '/workspace/project/~/another.md';
  refresh();
  await screen.findByText('Document');
  act(() => old?.onRejected('doc-deleted'));
  expect(screen.queryByText('Unavailable')).toBeNull();
  expect(rig.live?.docName).toBe('another.md');
  expect(document.title).toBe(`another · ${PRODUCT_NAME}`);
});

test('a disconnected viewer rechecks account identity and removes content after an account change', async () => {
  mount();
  await screen.findByText('Document');
  rig.me.mockResolvedValue({
    userId: 'different-account',
    name: 'Other',
    email: 'other@example.test',
  });
  await act(async () => {
    await rig.live?.onDisconnected();
  });
  await waitFor(() => expect(screen.queryByText('Document')).toBeNull());
  expect(screen.getByText('Unavailable')).toBeTruthy();
});

test('transient failures retry only after revalidating access', async () => {
  mount();
  await screen.findByText('Document');
  act(() => rig.live?.onRejected('resident-limit'));
  expect(screen.queryByText('Document')).toBeNull();
  act(() => screen.getByText('Unavailable').click());
  await screen.findByText('Document');
  await waitFor(() => expect(rig.mounts).toBe(2));
  act(() => rig.live?.onRejected('resident-limit'));
  rig.me.mockResolvedValue({ userId: 'other', name: 'Other', email: 'other@example.test' });
  act(() => screen.getByText('Unavailable').click());
  await waitFor(() =>
    expect(screen.getByText('Unavailable').getAttribute('data-reason')).toBe('refused'),
  );
  expect(screen.queryByText('Document')).toBeNull();
  await waitFor(() => expect(rig.mounts).toBe(2));
});

test('a differently encoded address to a shared file is replaced with the canonical one once it opens', async () => {
  rig.href = '/workspace/project/~/notes/Caf%c3%a9.md#launch%2dsteps';
  mount();
  await screen.findByText('Document');
  expect(rig.resolve).toHaveBeenCalledWith(
    { brainId: 'project', path: 'notes/Café.md' },
    expect.anything(),
  );
  await waitFor(() =>
    expect(rig.navigate).toHaveBeenCalledWith({
      href: '/workspace/project/~/notes/Caf%C3%A9.md#launch-steps',
      replace: true,
    }),
  );
  expect(rig.navigate).toHaveBeenCalledTimes(1);
});

test('a differently encoded address visited again is replaced with the canonical one again', async () => {
  rig.href = '/workspace/project/~/notes/Caf%c3%a9.md';
  const view = mount();
  await screen.findByText('Document');
  await waitFor(() => expect(rig.navigate).toHaveBeenCalledTimes(1));
  rig.href = '/workspace/project/~/notes/Caf%C3%A9.md';
  view.refresh();
  rig.href = '/workspace/project/~/notes/Caf%c3%a9.md';
  view.refresh();
  await waitFor(() => expect(rig.navigate).toHaveBeenCalledTimes(2));
  expect(rig.navigate).toHaveBeenLastCalledWith({
    href: '/workspace/project/~/notes/Caf%C3%A9.md',
    replace: true,
  });
});

test('a canonical address to a shared file is left as it is', async () => {
  rig.href = '/workspace/project/~/notes/Caf%C3%A9.md#launch-steps';
  mount();
  await screen.findByText('Document');
  expect(rig.navigate).not.toHaveBeenCalled();
});

test('a guest at a page address asks for the file at that exact path, extension included', async () => {
  rig.href = '/workspace/project/~/Q4%20roadmap.md';
  mount();
  await screen.findByText('Document');
  expect(rig.resolve).toHaveBeenCalledWith(
    { brainId: 'project', path: 'Q4 roadmap.md' },
    expect.anything(),
  );
});

test('a guest at an address without the extension asks for that literal path once and sees the refused page', async () => {
  rig.href = '/workspace/project/~/Q4%20roadmap';
  rig.resolve.mockImplementationOnce(() => refusedFileRequest());
  mount();
  await waitFor(() =>
    expect(screen.getByText('Unavailable').getAttribute('data-reason')).toBe('refused'),
  );
  expect(rig.resolve.mock.calls.map(([input]) => input)).toEqual([
    { brainId: 'project', path: 'Q4 roadmap' },
  ]);
  expect(screen.queryByText('Document')).toBeNull();
});

test('an authenticated socket rename replaces the URL without changing file identity', async () => {
  mount();
  await screen.findByText('Document');
  rig.get.mockResolvedValue({
    ...fileAnswer,
    id: 'shared-id',
    path: 'renamed.md',
  });
  act(() => rig.live?.onRenameRedirect('renamed.md'));
  await waitFor(() =>
    expect(rig.navigate).toHaveBeenCalledWith({
      href: '/workspace/project/~/renamed.md',
      replace: true,
    }),
  );
  expect(screen.queryByText('Unavailable')).toBeNull();
});

test('a rename whose file lookup fails shows the file as unavailable with a retry instead of staying on the detached editor', async () => {
  mount();
  await screen.findByText('Document');
  rig.get.mockRejectedValue(new Error('file service unavailable'));

  act(() => rig.live?.onRenameRedirect('renamed.md'));

  expect((await screen.findByText('Unavailable')).getAttribute('data-reason')).toBe(
    'could-not-connect',
  );
});

test('a rename whose file lookup still shows the page path offers retry and remounts the editor after it', async () => {
  mount();
  await screen.findByText('Document');

  act(() => rig.live?.onRenameRedirect('renamed.md'));

  expect((await screen.findByText('Unavailable')).getAttribute('data-reason')).toBe(
    'could-not-connect',
  );
  expect(screen.queryByText('Document')).toBeNull();
  expect(rig.navigate).not.toHaveBeenCalled();
  act(() => screen.getByText('Unavailable').click());
  await screen.findByText('Document');
  await waitFor(() => expect(rig.mounts).toBe(2));
});

test('a rename keeps the authorized stable ID and never resolves a replacement by name', async () => {
  const { refresh } = mount();
  await screen.findByText('Document');
  rig.resolve.mockResolvedValue({
    ...fileAnswer,
    path: 'renamed.md',
    id: 'other-id',
  });
  rig.get.mockResolvedValue({
    ...fileAnswer,
    path: 'renamed.md',
    id: 'shared-id',
  });
  act(() => rig.live?.onRenameRedirect('renamed.md'));
  await waitFor(() =>
    expect(rig.navigate).toHaveBeenLastCalledWith({
      href: '/workspace/project/~/renamed.md',
      replace: true,
    }),
  );
  rig.href = '/workspace/project/~/renamed.md';
  refresh();
  await screen.findByText('Document');
  expect(rig.live?.collaborationUrl).toContain('documentId=shared-id');
  expect(rig.resolve).toHaveBeenCalledTimes(1);
  expect(document.title).toBe(`renamed · ${PRODUCT_NAME}`);
});

test('disposed file callbacks cannot redirect another active file', async () => {
  const { refresh } = mount();
  await screen.findByText('Document');
  const old = rig.live;
  rig.href = '/workspace/project/~/another.md';
  refresh();
  await waitFor(() => expect(rig.live?.docName).toBe('another.md'));
  act(() => old?.onRenameRedirect('renamed.md'));
  expect(rig.navigate).not.toHaveBeenCalled();
});

test('focus and disconnect recheck the stable ID without resolving a stale name', async () => {
  const { client } = mount();
  await screen.findByText('Document');
  rig.resolve.mockImplementation(() => refusedFileRequest());
  await focusWindow(client);
  await act(async () => rig.live?.onDisconnected());
  expect(screen.getByText('Document')).toBeTruthy();
  expect(rig.resolve).toHaveBeenCalledTimes(1);
  expect(rig.mounts).toBe(1);
});

test('a transient focus check keeps the editor and an account change removes it', async () => {
  const { client } = mount();
  await screen.findByText('Document');
  rig.me.mockRejectedValueOnce(new Error('offline'));
  await focusWindow(client);
  expect(screen.getByText('Document')).toBeTruthy();
  expect(rig.mounts).toBe(1);
  rig.me.mockResolvedValue({ userId: 'other', name: 'Other', email: 'other@example.test' });
  await focusWindow(client);
  await waitFor(() => expect(screen.queryByText('Document')).toBeNull());
  expect(screen.getByText('Unavailable').getAttribute('data-reason')).toBe('refused');
});

test('chained rename events retain the stable ID at each replacement URL', async () => {
  const { refresh } = mount();
  await screen.findByText('Document');
  rig.get.mockResolvedValue({
    ...fileAnswer,
    id: 'shared-id',
    path: 'intermediate.md',
  });
  act(() => rig.live?.onRenameRedirect('intermediate.md'));
  await waitFor(() =>
    expect(rig.navigate).toHaveBeenLastCalledWith({
      href: '/workspace/project/~/intermediate.md',
      replace: true,
    }),
  );
  rig.href = '/workspace/project/~/intermediate.md';
  refresh();
  await waitFor(() => expect(rig.live?.docName).toBe('intermediate.md'));
  rig.get.mockResolvedValue({ ...fileAnswer, id: 'shared-id', path: 'final.md' });
  act(() => rig.live?.onRenameRedirect('final.md'));
  await waitFor(() =>
    expect(rig.navigate).toHaveBeenLastCalledWith({
      href: '/workspace/project/~/final.md',
      replace: true,
    }),
  );
  rig.href = '/workspace/project/~/final.md';
  refresh();
  await waitFor(() => expect(rig.live?.docName).toBe('final.md'));
  expect(rig.navigate).toHaveBeenLastCalledWith({
    href: '/workspace/project/~/final.md',
    replace: true,
  });
  expect(rig.live?.collaborationUrl).toContain('documentId=shared-id');
  expect(rig.resolve).toHaveBeenCalledTimes(1);
});

test('a terminal refusal cannot be cleared by an already-running retry', async () => {
  mount();
  await screen.findByText('Document');
  act(() => rig.live?.onRejected('resident-limit'));
  const account = Promise.withResolvers<object>();
  rig.me.mockReturnValue(account.promise);
  act(() => screen.getByText('Unavailable').click());
  act(() => rig.live?.onRejected('doc-deleted'));
  await act(async () =>
    account.resolve({ userId: access.principalId, name: 'Guest', email: 'guest@example.test' }),
  );
  expect(screen.queryByText('Document')).toBeNull();
  expect(screen.getByText('Unavailable').getAttribute('data-reason')).toBe('refused');
});

test('a refusal that arrives while a retry runs ends the retry and leaves the refused page', async () => {
  mount();
  await screen.findByText('Document');
  act(() => rig.live?.onRejected('resident-limit'));
  const account = Promise.withResolvers<object>();
  rig.me.mockReturnValue(account.promise);
  await userEvent.click(screen.getByText('Unavailable'));
  expect(screen.getByText('Unavailable').getAttribute('data-pending')).toBe('true');
  act(() => rig.live?.onRejected('doc-deleted'));
  const page = screen.getByText('Unavailable');
  expect(page.getAttribute('data-reason')).toBe('refused');
  expect(page.getAttribute('data-pending')).toBe('false');
  await act(async () =>
    account.resolve({ userId: access.principalId, name: 'Guest', email: 'guest@example.test' }),
  );
  expect(screen.getByText('Unavailable').getAttribute('data-pending')).toBe('false');
  expect(screen.getByText('Unavailable').getAttribute('data-reason')).toBe('refused');
  expect(screen.queryByText('Document')).toBeNull();
});

test('a terminal refusal synchronously rejects a stale rename callback', async () => {
  mount();
  await screen.findByText('Document');
  const old = rig.live;
  act(() => {
    old?.onRejected('doc-deleted');
    old?.onRejected('resident-limit');
    old?.onRenameRedirect('renamed.md');
  });
  expect(rig.navigate).not.toHaveBeenCalled();
  expect(screen.queryByText('Document')).toBeNull();
  expect(screen.getByText('Unavailable').getAttribute('data-reason')).toBe('refused');
});

test.each(['disconnect', 'focus'] as const)(
  'revocation during %s clears the document from an observable stable-ID refusal',
  async (event) => {
    const { client } = mount();
    await screen.findByText('Document');
    rig.get.mockImplementation(() => refusedFileRequest(event === 'focus' ? 403 : 404));
    if (event === 'disconnect')
      await act(async () => {
        await rig.live?.onDisconnected();
      });
    else await focusWindow(client);
    await screen.findByText('Unavailable');
    expect(screen.queryByText('Document')).toBeNull();
    expect(screen.getByText('Unavailable').getAttribute('data-reason')).toBe('refused');
    expect(rig.get).toHaveBeenCalledWith(
      { brainId: 'project-id', documentId: 'shared-id' },
      expect.anything(),
    );
  },
);

test('an HTTP stable-ID check follows a rename missed while disconnected', async () => {
  const { refresh } = mount();
  await screen.findByText('Document');
  rig.get.mockResolvedValue({
    ...fileAnswer,
    id: 'shared-id',
    path: 'latest.md',
  });
  await act(async () => {
    await rig.live?.onDisconnected();
  });
  await waitFor(() =>
    expect(rig.navigate).toHaveBeenCalledWith({
      href: '/workspace/project/~/latest.md',
      replace: true,
    }),
  );
  rig.href = '/workspace/project/~/latest.md';
  refresh();
  await waitFor(() => expect(rig.live?.docName).toBe('latest.md'));
  expect(rig.live?.collaborationUrl).toContain('documentId=shared-id');
});

test('an ended account session clears the document', async () => {
  const { refresh } = mount();
  await screen.findByText('Document');
  rig.ended = true;
  refresh();
  expect(screen.queryByText('Document')).toBeNull();
  expect(screen.getByText('Unavailable').getAttribute('data-reason')).toBe('refused');
});

test('a transient stable-ID outage keeps an admitted editor mounted', async () => {
  const { client } = mount();
  await screen.findByText('Document');
  rig.get.mockRejectedValue(new Error('network unavailable'));
  await focusWindow(client);
  await act(async () => {
    await rig.live?.onDisconnected();
  });
  expect(screen.getByText('Document')).toBeTruthy();
  expect(rig.mounts).toBe(1);
});

test('a definitive focus refusal stays refused across a later outage without retrying the revoked file', async () => {
  const { client, refresh } = mount();
  await screen.findByText('Document');
  rig.get.mockImplementation(() => refusedFileRequest());
  await focusWindow(client);
  await screen.findByText('Unavailable');
  const probes = rig.get.mock.calls.length;
  rig.get.mockRejectedValue(new Error('network unavailable'));
  await focusWindow(client);
  expect(screen.queryByText('Document')).toBeNull();
  expect(screen.getByText('Unavailable').getAttribute('data-reason')).toBe('refused');
  expect(rig.get).toHaveBeenCalledTimes(probes);
  expect(rig.mounts).toBe(1);
  rig.href = '/workspace/project/~/another.md';
  refresh();
  await screen.findByText('Document');
  expect(rig.live?.docName).toBe('another.md');
});

test('account and file probes run concurrently and account mismatch wins over a file outage', async () => {
  mount();
  await screen.findByText('Document');
  const account = Promise.withResolvers<object>();
  rig.me.mockReturnValue(account.promise);
  rig.get.mockRejectedValue(new Error('file service unavailable'));
  let pending: void | Promise<void>;
  act(() => {
    pending = rig.live?.onDisconnected();
  });
  expect(rig.get).toHaveBeenCalledTimes(1);
  await act(async () => {
    account.resolve({ userId: 'other', name: 'Other', email: 'other@example.test' });
    await pending;
  });
  expect(screen.getByText('Unavailable').getAttribute('data-reason')).toBe('refused');
});

test('focus-detected rename carries its locator without a skeleton or an extra provider before navigation', async () => {
  const { client, refresh } = mount();
  await screen.findByText('Document');
  rig.get.mockResolvedValueOnce({
    ...fileAnswer,
    id: 'shared-id',
    path: 'renamed.md',
  });
  await focusWindow(client);
  await waitFor(() =>
    expect(rig.navigate).toHaveBeenCalledWith({
      href: '/workspace/project/~/renamed.md',
      replace: true,
    }),
  );
  expect(rig.mounts).toBe(1);
  expect(rig.live?.docName).toBe('shared.md');
  const refreshAnswer = Promise.withResolvers<object>();
  rig.get.mockReturnValue(refreshAnswer.promise);
  rig.href = '/workspace/project/~/renamed.md';
  refresh();
  expect(screen.getByText('Document')).toBeTruthy();
  expect(screen.queryByText('Connecting')).toBeNull();
  expect(rig.live?.docName).toBe('renamed.md');
  await waitFor(() => expect(rig.mounts).toBe(2));
  await act(async () =>
    refreshAnswer.resolve({
      ...fileAnswer,
      id: 'shared-id',
      path: 'renamed.md',
    }),
  );
  await waitFor(() => expect(rig.mounts).toBe(2));
});

test('a settled transient admission probe presents retry instead of claiming access was revoked', async () => {
  mount();
  await screen.findByText('Document');
  rig.get.mockRejectedValue(new Error('file service unavailable'));
  await act(async () => {
    await rig.live?.onRejected('permission-denied');
  });
  expect(screen.getByText('Unavailable').getAttribute('data-reason')).toBe('could-not-connect');
});

test('a same-path admission denial offers retry and remounts only after a fresh successful probe', async () => {
  mount();
  await screen.findByText('Document');
  await act(async () => {
    await rig.live?.onRejected('permission-denied');
  });
  expect(screen.getByText('Unavailable').getAttribute('data-reason')).toBe('could-not-connect');
  expect(screen.queryByText('Document')).toBeNull();
  const before = rig.get.mock.calls.length;
  act(() => screen.getByText('Unavailable').click());
  await screen.findByText('Document');
  expect(rig.get.mock.calls.length).toBe(before + 1);
  await waitFor(() => expect(rig.mounts).toBe(2));
});

test('a definitive file denial wins over a simultaneous account-service outage', async () => {
  mount();
  await screen.findByText('Document');
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://app.example.test',
    validation: 'full',
    fetch: async () =>
      Response.json(
        { defined: true, code: 'SERVICE_UNAVAILABLE', message: 'Service unavailable' },
        { status: 503 },
      ),
  });
  rig.me.mockImplementation(() => client.me.get());
  rig.get.mockImplementation(() => refusedFileRequest());
  await act(async () => {
    await rig.live?.onDisconnected();
  });
  expect(screen.queryByText('Document')).toBeNull();
  expect(screen.getByText('Unavailable').getAttribute('data-reason')).toBe('refused');
});

test('initial file lookup retries the failed query and keeps failure feedback until it settles', async () => {
  rig.resolve.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  mount();
  const button = await screen.findByText('Unavailable');
  const attempt = Promise.withResolvers<typeof access>();
  rig.resolve.mockReturnValueOnce(attempt.promise);
  await userEvent.click(button);
  await waitFor(() => expect(rig.resolve).toHaveBeenCalledTimes(2));
  expect(button.getAttribute('data-pending')).toBe('true');
  expect(screen.queryByText('Connecting')).toBeNull();
  await act(async () => attempt.reject(new TypeError('Failed to fetch')));
  await waitFor(() => expect(button.getAttribute('data-pending')).toBe('false'));
  await userEvent.click(button);
  await screen.findByText('Document');
  expect(rig.resolve).toHaveBeenCalledTimes(3);
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Opened shared.md'));
});

function refuseFirstLoad(failure: 'refused' | 'account-changed') {
  if (failure === 'refused') rig.resolve.mockImplementationOnce(() => refusedFileRequest());
  else rig.me.mockResolvedValueOnce({ userId: 'another-account' });
}

function presentAccess() {
  setPresentedBrainAccess('/workspace/project', access);
  onTestFinished(() => switchBrainScope({ brainPath: null }));
}

test('the shared file counts as shown for the window report only once its document is synced, and as failed once refused', async () => {
  presentAccess();
  rig.sync = 'connecting';
  rig.activeDocName = 'shared.md';
  const { refresh } = mount();
  await screen.findByText('Document');
  expect(presentedFileStateAt('/workspace/project')).toBe('opening');

  rig.sync = 'synced';
  refresh();
  await waitFor(() => expect(presentedFileStateAt('/workspace/project')).toBe('shown'));

  act(() => rig.live?.onRejected('doc-deleted'));
  await waitFor(() => expect(presentedFileStateAt('/workspace/project')).toBe('failed'));
});

test('a shown shared file stays shown for the window report through a disconnect, until another document replaces it', async () => {
  presentAccess();
  rig.sync = 'synced';
  rig.activeDocName = 'shared.md';
  const { refresh } = mount();
  await screen.findByText('Document');
  await waitFor(() => expect(presentedFileStateAt('/workspace/project')).toBe('shown'));

  rig.sync = 'disconnected';
  refresh();
  await act(async () => {});
  expect(presentedFileStateAt('/workspace/project')).toBe('shown');

  rig.activeDocName = 'another.md';
  refresh();
  await waitFor(() => expect(presentedFileStateAt('/workspace/project')).toBe('opening'));
});

test('a shared file whose first lookup runs again counts as opening for the window report until that attempt fails', async () => {
  presentAccess();
  rig.resolve.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  mount();
  const button = await screen.findByText('Unavailable');
  await waitFor(() => expect(presentedFileStateAt('/workspace/project')).toBe('failed'));
  const attempt = Promise.withResolvers<typeof access>();
  rig.resolve.mockReturnValueOnce(attempt.promise);

  await userEvent.click(button);
  await waitFor(() => expect(presentedFileStateAt('/workspace/project')).toBe('opening'));

  await act(async () => attempt.reject(new TypeError('Failed to fetch')));
  await waitFor(() => expect(presentedFileStateAt('/workspace/project')).toBe('failed'));
});

test('a shared file whose lookup waits for the network to come back counts as opening for the window report', async () => {
  presentAccess();
  rig.resolve.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  mount();
  const button = await screen.findByText('Unavailable');
  await waitFor(() => expect(presentedFileStateAt('/workspace/project')).toBe('failed'));
  onlineManager.setOnline(false);
  onTestFinished(() => onlineManager.setOnline(true));

  await userEvent.click(button);

  await waitFor(() => expect(presentedFileStateAt('/workspace/project')).toBe('opening'));
  expect(button.getAttribute('data-pending')).toBe('true');
  expect(rig.resolve).toHaveBeenCalledTimes(1);
});

test('a shared file whose connection is tried again counts as opening for the window report until that attempt fails', async () => {
  presentAccess();
  mount();
  await screen.findByText('Document');
  rig.get.mockRejectedValueOnce(new Error('file service unavailable'));
  await act(async () => {
    await rig.live?.onRejected('permission-denied');
  });
  await waitFor(() => expect(presentedFileStateAt('/workspace/project')).toBe('failed'));
  const attempt = Promise.withResolvers<never>();
  rig.get.mockReturnValueOnce(attempt.promise);

  act(() => screen.getByText('Unavailable').click());
  await waitFor(() => expect(presentedFileStateAt('/workspace/project')).toBe('opening'));

  await act(async () => attempt.reject(new Error('file service unavailable')));
  await waitFor(() => expect(presentedFileStateAt('/workspace/project')).toBe('failed'));
});

test('a shared file whose first lookup is refused counts as failed for the window report', async () => {
  presentAccess();
  refuseFirstLoad('refused');
  mount();
  await screen.findByText('Unavailable');

  expect(presentedFileStateAt('/workspace/project')).toBe('failed');
});

test.each(['refused', 'account-changed'] as const)(
  'initial %s shows the refused page and does not look the file up again on focus',
  async (failure) => {
    refuseFirstLoad(failure);
    const { client } = mount();
    const button = await screen.findByText('Unavailable');
    expect(button.getAttribute('data-reason')).toBe('refused');
    await focusWindow(client);
    expect(rig.resolve).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Document')).toBeNull();
  },
);

test('an open file refused on focus shows the refused page, never the old content', async () => {
  const { client } = mount();
  await screen.findByText('Document');
  rig.get.mockImplementation(() => refusedFileRequest());
  await focusWindow(client);
  const page = await screen.findByText('Unavailable');
  expect(page.getAttribute('data-reason')).toBe('refused');
  expect(screen.queryByText('Document')).toBeNull();
});

test('an ended session shows the refused file page without looking the file up', async () => {
  rig.ended = true;
  mount();
  const button = await screen.findByText('Unavailable');
  expect(button.getAttribute('data-reason')).toBe('refused');
  expect(rig.resolve).not.toHaveBeenCalled();
});

test.each(['focus', 'reconnect'])(
  'initial failure keeps Retry mounted during automatic %s recovery',
  async (trigger) => {
    rig.resolve.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    mount();
    const button = await screen.findByText('Unavailable');
    button.focus();
    const attempt = Promise.withResolvers<typeof access>();
    rig.resolve.mockReturnValueOnce(attempt.promise);
    act(() => {
      if (trigger === 'focus') focusManager.setFocused(true);
      else {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
      }
    });
    await waitFor(() => expect(rig.resolve).toHaveBeenCalledTimes(2));
    expect(screen.getByText('Unavailable')).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute('data-pending')).toBe('true');
    expect(screen.queryByText('Connecting')).toBeNull();
    await act(async () => attempt.reject(new TypeError('Failed to fetch')));
    await waitFor(() => expect(button.getAttribute('data-pending')).toBe('false'));
    expect(document.activeElement).toBe(button);
  },
);

test('a manual live retry announces only after the document is ready, without moving focus', async () => {
  const { refresh } = mount();
  await screen.findByText('Document');
  const status = screen.getByRole('status');
  expect(status.textContent).toBe('');
  act(() => rig.live?.onRejected('resident-limit'));
  rig.sync = 'connecting';
  const attempt = Promise.withResolvers<typeof fileAnswer>();
  rig.get.mockReturnValueOnce(attempt.promise);
  await userEvent.click(screen.getByText('Unavailable'));
  await act(async () => rig.reconnect?.());
  await act(async () => attempt.resolve({ ...fileAnswer, id: 'shared-id' }));
  await waitFor(() => expect(screen.queryByText('Unavailable')).toBeNull());
  expect(status.textContent).toBe('');
  const focus = document.activeElement;
  rig.sync = 'synced';
  rig.activeDocName = 'another.md';
  refresh();
  expect(status.textContent).toBe('');
  rig.activeDocName = 'shared.md';
  refresh();
  await waitFor(() => expect(status.textContent).toBe('Opened shared.md'));
  expect(document.activeElement).toBe(focus);
  act(() => rig.live?.onRejected('resident-limit'));
  expect(status.textContent).toBe('');
  rig.sync = 'connecting';
  await userEvent.click(screen.getByText('Unavailable'));
  await waitFor(() => expect(screen.queryByText('Unavailable')).toBeNull());
  expect(status.textContent).toBe('');
  rig.sync = 'synced';
  refresh();
  await waitFor(() => expect(status.textContent).toBe('Opened shared.md'));
  act(() => rig.live?.onRejected('resident-limit'));
  await act(async () => rig.reconnect?.());
  await screen.findByText('Document');
  expect(status.textContent).toBe('');
});

test('automatic initial recovery after a failed manual retry stays silent', async () => {
  rig.resolve.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  const { client } = mount();
  const button = await screen.findByText('Unavailable');
  rig.resolve.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  await userEvent.click(button);
  await waitFor(() => expect(button.getAttribute('data-pending')).toBe('false'));
  await focusWindow(client);
  await screen.findByText('Document');
  expect(screen.getByRole('status').textContent).toBe('');
});

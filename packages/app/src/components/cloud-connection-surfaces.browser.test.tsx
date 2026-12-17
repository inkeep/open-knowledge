import { HocuspocusProvider } from '@hocuspocus/provider';
import { DocumentListEntrySchema } from '@inkeep/openknowledge-core';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { ShellListStatus } from '@/cloud-web/ShellListStatus';
import { followCloudConnectionInQueries } from '@/cloud-web/shell-data';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { OfflineStatusProvider } from '@/hooks/use-offline-status';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import {
  OFFLINE_GRACE_MS,
  RECONNECTING_GRACE_MS,
  SLOW_ANSWER_GRACE_MS,
  useCloudConnection,
} from '@/lib/cloud-connection';
import { type FakeCloudSocket, fakeCloudSocket } from '@/lib/cloud-connection.test-helper';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { createQueryClient } from '@/lib/data/query-client';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';

const BRAIN = '0195ca00-0000-7000-8000-0000000000c5';
const CLOUD_SERVER = 'https://cloud.example';
const listing = DocumentListEntrySchema.array().parse([
  {
    kind: 'asset',
    path: 'remote.pdf',
    assetExt: 'pdf',
    mediaKind: 'pdf',
    size: 10,
    modified: '2026-11-18T08:00:00.000Z',
    referencedBy: [],
  },
  {
    kind: 'document',
    documentPath: 'welcome.md',
    docExt: '.md',
    path: 'welcome.md',
    size: 10,
    modified: '2026-11-18T08:00:00.000Z',
  },
  {
    kind: 'document',
    documentPath: 'notes.md',
    docExt: '.md',
    path: 'notes.md',
    size: 10,
    modified: '2026-11-18T08:00:00.000Z',
  },
]);
let listingGate: Promise<void> | null = null;
const docContext: {
  activeProvider: HocuspocusProvider | null;
  collaborationSession: {
    readonly websocket: FakeCloudSocket;
    readonly closedOnPurpose: boolean;
  } | null;
} & Record<string, unknown> = {
  activeProvider: null,
  collaborationSession: null,
  activePath: null,
  activeTarget: null,
  isNewTabActive: false,
  closeTabs() {},
  closeDocument() {},
  openTarget() {},
  prewarm() {},
  async reconcileLocalRemoval() {},
  async reconcileLocalRename() {},
  poolEntries: [],
  providerPool: {
    async listLocalCopies() {
      return new Set(['welcome.md', 'notes.md']);
    },
    addUnsyncedWorkListener() {
      return () => {};
    },
  },
};

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('@/editor/DocumentContext', () => ({ useDocumentContext: () => docContext }));
vi.mock('@/components/PageListContext', () => ({ usePageList: () => pageListDouble() }));
vi.mock('./FileSidebarProvider', () => ({
  useFileSidebar: () => ({ notifySidebarFileSelected() {} }),
}));
vi.mock('./handoff/useInstalledAgents', () => ({ useInstalledAgents: () => ({ states: {} }) }));
vi.mock('./handoff/useHandoffDispatch', () => ({
  buildFolderHandoffInput: () => null,
  buildHandoffInput: () => null,
  useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true as const }) }),
}));
vi.mock('./sidebar-hover-prewarm', () => ({ cancelHoverPrewarm() {}, scheduleHoverPrewarm() {} }));

const { FileTree } = await import('./FileTree');

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function showCloudBrainInDesktopWindow(): void {
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: issued(parseCloudServer(CLOUD_SERVER)),
      ...endpoint.inputs,
    }),
  );
  const answerListing = async (request: Request) => {
    if (listingGate !== null) await listingGate;
    const body = request.method === 'GET' ? undefined : await request.text();
    const parsed = issued(parseNamespaceRequest(request.url, { body }));
    return namespaceListingResponse(parsed, listing, { revision: 1 });
  };
  endpoint.answerCloud('brains.files.list', answerListing);
  endpoint.answerCloud('brains.folders.revisions.get', answerListing);
  endpoint.answerCloud('brains.server.get', async () => new Response(null, { status: 503 }));
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { platform: 'linux', config: {} },
  });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer(CLOUD_SERVER)), accountId: 'usr_ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(BRAIN)),
    },
    name: 'Cloud brain',
  });
}

function ConnectionState() {
  return <output aria-label="connection state">{useCloudConnection()}</output>;
}

function Surfaces() {
  const [queryClient] = useState(createQueryClient);
  return (
    <QueryClientProvider client={queryClient}>
      <OfflineStatusProvider>
        <TooltipProvider>
          <ConnectionState />
          <section aria-label="shell">
            <ShellListStatus refreshing={false} />
          </section>
          <div className="flex h-96 w-80 flex-col">
            <FileTree />
          </div>
        </TooltipProvider>
      </OfflineStatusProvider>
    </QueryClientProvider>
  );
}

function treeRoot() {
  const root = document.querySelector('file-tree-container')?.shadowRoot;
  if (!root) throw new Error('FileTree shadow root missing');
  return root;
}

function row(path: string) {
  const element = treeRoot().querySelector<HTMLElement>(
    `[data-type="item"][data-item-path="${path}"]`,
  );
  if (!element) throw new Error(`FileTree row missing: ${path}`);
  return element;
}

interface Reported {
  readonly state: string | null;
  readonly shell: string;
  readonly treeMarks: readonly string[];
}

function reported(): Reported {
  const shell = screen.getByRole('region', { name: 'shell' }).textContent ?? '';
  return {
    state: screen.getByRole('status', { name: 'connection state' }).textContent,
    shell,
    treeMarks: ['notes.md', 'remote.pdf', 'welcome.md'].filter(
      (path) => row(path).querySelector('[data-ok-status-mark="offline"] svg') !== null,
    ),
  };
}

const CONNECTED: Reported = { state: 'synced', shell: '', treeMarks: [] };
const RECONNECTING: Reported = { state: 'reconnecting', shell: '', treeMarks: [] };
const OFFLINE: Reported = { state: 'offline', shell: 'Offline', treeMarks: ['remote.pdf'] };

let socket: FakeCloudSocket;
let browserOnline = true;

function setBrowserOnline(online: boolean): void {
  browserOnline = online;
  window.dispatchEvent(new Event(online ? 'online' : 'offline'));
}

beforeEach(() => {
  listingGate = null;
  docContext.activeProvider = null;
  browserOnline = true;
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => browserOnline);
  showCloudBrainInDesktopWindow();
  followCloudConnectionInQueries();
  const current = fakeCloudSocket('connecting');
  socket = current;
  docContext.collaborationSession = {
    websocket: current,
    get closedOnPurpose() {
      return current.closedOnPurpose();
    },
  };
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  docContext.collaborationSession = null;
  vi.restoreAllMocks();
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
  switchBrainScope({ brainPath: null });
});

test('the shell list status and the file tree report the same connection through connect, drop, reconnect and browser offline', async () => {
  renderWithI18n(<Surfaces />);
  await waitFor(() => expect(row('remote.pdf')).toBeTruthy());
  expect(screen.getByRole('status', { name: 'connection state' }).textContent).toBe('connecting');

  act(() => socket.set('connected'));
  await waitFor(() => expect(reported()).toEqual(CONNECTED));

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  act(() => socket.set('disconnected'));
  await act(async () => vi.advanceTimersByTimeAsync(RECONNECTING_GRACE_MS - 1));
  expect(reported()).toEqual(CONNECTED);
  await act(async () => vi.advanceTimersByTimeAsync(1_000));
  expect(reported()).toEqual(RECONNECTING);
  await act(async () => vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS - RECONNECTING_GRACE_MS));
  vi.useRealTimers();
  await waitFor(() => expect(reported()).toEqual(OFFLINE));
  expect(row('remote.pdf').getAttribute('aria-description')).toBe(
    'It opens once the cloud can be reached.',
  );

  act(() => socket.set('connected'));
  await waitFor(() => expect(reported()).toEqual(CONNECTED));

  act(() => setBrowserOnline(false));
  await waitFor(() => expect(reported()).toEqual(OFFLINE));

  act(() => setBrowserOnline(true));
  await waitFor(() => expect(reported()).toEqual(CONNECTED));
});

test('a socket the session closes on purpose leaves every surface synced, and a reopened socket that reconnects stays synced', async () => {
  renderWithI18n(<Surfaces />);
  await waitFor(() => expect(row('remote.pdf')).toBeTruthy());
  act(() => socket.set('connected'));
  await waitFor(() => expect(reported()).toEqual(CONNECTED));

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  act(() => socket.closeOnPurpose());
  await act(async () => vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS * 3));
  expect(reported()).toEqual(CONNECTED);
  act(() => socket.reopen());
  await act(async () => vi.advanceTimersByTimeAsync(RECONNECTING_GRACE_MS - 1_000));
  act(() => socket.set('connected'));
  vi.useRealTimers();

  await waitFor(() => expect(reported()).toEqual(CONNECTED));
});

test('an open page that has not answered keeps the one state slow after the listing answers, and synced once it syncs', async () => {
  const listing = Promise.withResolvers<void>();
  listingGate = listing.promise;
  const provider = new HocuspocusProvider({
    url: 'ws://localhost:1/collab',
    name: 'welcome',
    autoConnect: false,
  });
  onTestFinished(() => provider.destroy());
  docContext.activeProvider = provider;
  renderWithI18n(<Surfaces />);
  const state = () => screen.getByRole('status', { name: 'connection state' }).textContent;
  act(() => socket.set('connected'));
  expect(state()).toBe('connecting');
  await waitFor(() => expect(state()).toBe('slow'), { timeout: SLOW_ANSWER_GRACE_MS + 2_000 });

  listing.resolve();
  await waitFor(() => expect(row('remote.pdf')).toBeTruthy());
  expect(state()).toBe('slow');
  act(() => {
    provider.synced = true;
  });

  expect(state()).toBe('synced');
});

test('a file tree listing that has not answered makes the one state slow, and synced once it answers', async () => {
  const listing = Promise.withResolvers<void>();
  listingGate = listing.promise;
  renderWithI18n(<Surfaces />);
  const state = () => screen.getByRole('status', { name: 'connection state' }).textContent;
  act(() => socket.set('connected'));
  expect(state()).toBe('connecting');
  await waitFor(() => expect(state()).toBe('slow'), { timeout: SLOW_ANSWER_GRACE_MS + 2_000 });

  listing.resolve();

  await waitFor(() => expect(state()).toBe('synced'));
});

import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import type { ServerInfoSuccess } from '@inkeep/openknowledge-core/schemas/api';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { cdp } from 'vitest/browser';
import type * as Y from 'yjs';
import { TooltipProvider as BaseTooltipProvider } from '@/components/ui/base-tooltip';
import { TooltipProvider } from '@/components/ui/tooltip';
import { fetchApiConfig } from '@/lib/api-config';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  accountAnswerFor,
  brainAnswerFor,
  brainPrincipalFor,
} from '@/lib/brain-role-principal.test-helper';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { filePageAnswer } from '@/test-utils/file-items.test-helper';
import { __test_waitForIndexedDbIdle } from '../../tests/foundation/browser-storage-lifecycle';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { docTabId } from './editor-tabs';
import { retentionUnderProductionReact } from './heap-reachability.test-helper';
import { MAX_POOL } from './provider-pool';

let collabUrl: string | null = null;

vi.doMock('@/lib/use-collab-url', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-collab-url')>();
  return {
    ...actual,
    useCollabUrl: () => ({
      collabUrl,
      attempts: 0,
      terminal: false,
      lastError: null,
      retry: () => {},
    }),
  };
});

const listing = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let generation = 0;
  return {
    generation: () => generation,
    refresh() {
      generation += 1;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
});

vi.mock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  const { pageListDouble } = await import('@/components/page-list-double.test-helper');
  const { useSyncExternalStore } = await import('react');
  let listed = { generation: -1, pages: pageListDouble() };
  const readListing = () => {
    if (listed.generation !== listing.generation()) {
      listed = { generation: listing.generation(), pages: pageListDouble() };
    }
    return listed.pages;
  };
  const useListedPages = () => useSyncExternalStore(listing.subscribe, readListing);
  return {
    ...actual,
    usePageList: useListedPages,
    useOptionalPageList: useListedPages,
  };
});

const { useDocumentContext } = await import('./DocumentContext');
const { BrainProviders } = await import('@/App');
const { CommandPalette } = await import('@/components/CommandPalette');
const { EditorTabs } = await import('@/components/EditorTabs');
const { LazyOverlay } = await import('@/components/LazySurface');

type DocumentContextValue = ReturnType<typeof useDocumentContext>;

const RAW_BRAIN_ID = 'b1058f9d-ef68-4ce4-88f1-02eab6d09ae4';
const ACCOUNT_ID = 'memory-account';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const CLOUD_SERVER_INFO = {
  serverInstanceId: 'memory-server',
  runtimeProfile: 'store-backed',
  protocolVersion: 2,
  runtimeVersion: '0.0.0-unknown',
  historyCapability: 'checkpoint-history',
  storeOwnsDocIdentity: true,
  documentCreation: { initialContent: true, editorOpenByteLimit: 524288 },
  fileOps: {
    createPage: true,
    createFolder: true,
    rename: true,
    delete: true,
    duplicate: true,
    upload: true,
    assetRename: true,
    assetDelete: true,
    assetDuplicate: true,
  },
  brainCapabilities: { localFs: false, localGit: false },
  linkGraph: true,
  agentThreads: false,
  search: { query: true },
  currentDiskAckSVs: {},
  deleteUndo: true,
  uploadLimits: {
    maxSize: 104857600,
    singlePartMaxSize: 20971520,
    partSize: 8388608,
    maxConcurrentParts: 2,
  },
} satisfies ServerInfoSuccess;

const SERVER = issued(parseCloudServer(location.origin));
const BRAIN_ID = issued(parseCloudBrainId(RAW_BRAIN_ID));
const testerLocation = `${location.pathname}${location.search}${location.hash}`;

let latest: DocumentContextValue | null = null;

function current(): DocumentContextValue {
  if (latest === null) throw new Error('the project page has not rendered its documents yet');
  return latest;
}

function ContextReader() {
  latest = useDocumentContext();
  return null;
}

function TabStrip() {
  const { focusedPaneId } = useDocumentContext();
  return <EditorTabs paneId={focusedPaneId} />;
}

type Surfaces = { paletteOpen: boolean; palette: boolean; tabs: boolean };

function BrainPage({ paletteOpen, palette, tabs }: Surfaces) {
  return (
    <TooltipProvider>
      <BaseTooltipProvider>
        <BrainProviders>
          <ContextReader />
          {tabs ? <TabStrip /> : null}
          {palette ? (
            <LazyOverlay open={paletteOpen} onDismiss={() => {}}>
              <CommandPalette bridge={null} open={paletteOpen} onOpenChange={() => {}} />
            </LazyOverlay>
          ) : null}
        </BrainProviders>
      </BaseTooltipProvider>
    </TooltipProvider>
  );
}

async function openCloudBrain(surfaces: Surfaces) {
  window.history.replaceState(null, '', `/projects/${RAW_BRAIN_ID}/`);
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: `/projects/${RAW_BRAIN_ID}` });
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    const { pathname } = new URL(
      input instanceof Request ? input.url : String(input),
      location.href,
    );
    if (method === 'GET' && pathname === '/api/config')
      return Promise.resolve(
        Response.json({
          projectId: RAW_BRAIN_ID,
          runtimeProfile: 'store-backed',
          collabUrl: 'ws://localhost:1/collab',
        }),
      );
    if (method === 'GET' && pathname === '/api/server-info')
      return Promise.resolve(Response.json(CLOUD_SERVER_INFO));
    if (method === 'GET' && pathname === '/v1/me')
      return Promise.resolve(
        Response.json(accountAnswerFor(brainPrincipalFor('editor', ACCOUNT_ID))),
      );
    if (method === 'GET' && pathname === `/v1/brains/${RAW_BRAIN_ID}`)
      return Promise.resolve(
        Response.json(brainAnswerFor(RAW_BRAIN_ID, brainPrincipalFor('editor', ACCOUNT_ID))),
      );
    if (method === 'GET' && pathname.endsWith(`/v1/brains/${RAW_BRAIN_ID}/server`))
      return Promise.resolve(
        Response.json({
          serverInstanceId: 'memory-server',
          runtimeVersion: '0.0.0-unknown',
          protocolVersion: 1,
          serves: {
            history: false,
            comments: false,
            search: false,
            uploads: false,
            trash: false,
            deleteUndo: false,
            linkGraph: false,
            agentThreads: false,
            skillMoves: false,
          },
          uploadLimits: null,
          trashRetentionDays: null,
          collaborationKeepAlive: null,
          editorOpenByteLimit: null,
        } satisfies PublicApiOutputs['brains']['server']['get']),
      );
    if (method === 'GET' && pathname.endsWith(`/v1/brains/${RAW_BRAIN_ID}/files`))
      return Promise.resolve(filePageAnswer([]));
    if (method === 'GET' && pathname.endsWith(`/v1/brains/${RAW_BRAIN_ID}/skills`))
      return Promise.resolve(
        Response.json({
          skills: [],
          truncated: false,
        } satisfies PublicApiOutputs['brains']['skills']['list']),
      );
    return beneath(input, init);
  });
  expect((await fetchApiConfig()).status).toBe('ok');
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: SERVER, accountId: ACCOUNT_ID },
      workspaceId: 'acme',
      brainId: BRAIN_ID,
    },
    name: 'Shared',
  });
  collabUrl = 'ws://localhost:1/collab';
  const view = renderWithI18n(<BrainPage {...surfaces} />);
  await waitFor(() => expect(current().tabSessionLoaded).toBe(true));
  return view;
}

const destroyedPages = new Set<string>();
const documentGuids = new Map<string, string>();

function pooledPages(): string[] {
  return current().poolEntries.map((entry) => entry.docName);
}

async function openPage(docName: string): Promise<WeakRef<Y.Doc>> {
  act(() => current().openDocument(docName));
  await waitFor(() => {
    expect(current().activeDocName).toBe(docName);
    expect(pooledPages()).toContain(docName);
  });
  const entry = current().poolEntries.find((candidate) => candidate.docName === docName);
  if (entry === undefined) throw new Error(`${docName} has no entry in the pool`);
  entry.provider.on('destroy', () => destroyedPages.add(docName));
  documentGuids.set(docName, entry.provider.document.guid);
  return new WeakRef(entry.provider.document);
}

async function closePage(docName: string): Promise<void> {
  act(() => current().closeDocument(docName));
  await waitFor(() => expect(pooledPages()).not.toContain(docName));
}

async function dropAndRecoverTheConnection(docName: string): Promise<void> {
  const provider = current().poolEntries.find((entry) => entry.docName === docName)?.provider;
  if (provider === undefined) throw new Error(`${docName} has no provider in the pool`);
  act(() => {
    provider.onClose();
    provider.configuration.websocketProvider.emit('status', { status: 'disconnected' });
  });
  await waitFor(() => expect(current().syncState).toBe('disconnected'));
  act(() => {
    provider.synced = true;
  });
  await waitFor(() => expect(current().syncState).toBe('synced'));
  act(() => listing.refresh());
}

async function openAndCloseThePalette(view: Awaited<ReturnType<typeof openCloudBrain>>) {
  view.rerender(<BrainPage palette paletteOpen tabs={false} />);
  await waitFor(() => expect(screen.getByRole('dialog')).not.toBeNull());
  view.rerender(<BrainPage palette paletteOpen={false} tabs={false} />);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.pointerMove(view.container);
}

function guidOf(docName: string): string {
  const guid = documentGuids.get(docName);
  if (guid === undefined) throw new Error(`${docName} was never opened`);
  return guid;
}

async function stillReachable(pages: ReadonlyMap<string, WeakRef<Y.Doc>>): Promise<string[]> {
  await __test_waitForIndexedDbIdle();
  await cdp().send('HeapProfiler.collectGarbage');
  return [...pages].filter(([, document]) => document.deref() !== undefined).map(([name]) => name);
}

beforeAll(() => {
  installClients(createWebClients({ cloudServer: SERVER, onSignedIn: () => {} }));
});

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  window.localStorage.clear();
  window.history.replaceState(null, '', testerLocation);
  collabUrl = null;
  latest = null;
  destroyedPages.clear();
  documentGuids.clear();
});

const CLOSED_PAGE_COUNT = 6;
const DROPS_PER_OPEN_PAGE = 3;

async function openAndClosePages(prefix: string): Promise<Map<string, WeakRef<Y.Doc>>> {
  await openPage(`${prefix}/home`);
  const closed = new Map<string, WeakRef<Y.Doc>>();
  for (let index = 1; index <= CLOSED_PAGE_COUNT; index++) {
    const docName = `${prefix}/closed-${index}`;
    closed.set(docName, await openPage(docName));
    for (let drop = 0; drop < DROPS_PER_OPEN_PAGE; drop++)
      await dropAndRecoverTheConnection(docName);
    await closePage(docName);
  }
  await openPage(`${prefix}/after-1`);
  await openPage(`${prefix}/after-2`);
  await waitFor(() =>
    expect([...destroyedPages].filter((name) => closed.has(name)).sort()).toEqual(
      [...closed.keys()].sort(),
    ),
  );
  return closed;
}

async function openPagesPastThePool(prefix: string): Promise<Map<string, WeakRef<Y.Doc>>> {
  const opened = new Map<string, WeakRef<Y.Doc>>();
  const overflow = 4;
  for (let index = 1; index <= MAX_POOL + overflow; index++) {
    const docName = `${prefix}/tab-${index}`;
    opened.set(docName, await openPage(docName));
  }
  const evicted = new Map([...opened].filter(([docName]) => !pooledPages().includes(docName)));
  expect(evicted.size).toBeGreaterThanOrEqual(overflow);
  await openPage(`${prefix}/after-1`);
  await openPage(`${prefix}/after-2`);
  await waitFor(() => {
    for (const docName of evicted.keys()) expect(destroyedPages).toContain(docName);
  });
  for (const docName of evicted.keys()) expect(current().openTabs).toContain(docTabId(docName));
  return evicted;
}

test('pages the pool destroyed are released when neither the palette nor the tab strip is mounted', async () => {
  await openCloudBrain({ palette: false, paletteOpen: false, tabs: false });
  const closed = await openAndClosePages('plain');
  const evicted = await openPagesPastThePool('plain');

  expect(await stillReachable(new Map([...closed, ...evicted]))).toEqual([]);
});

test('pages closed after the command palette was opened once and closed are released', async () => {
  const view = await openCloudBrain({ palette: true, paletteOpen: false, tabs: false });
  const openWithThePalette = 'palette/open-with-the-palette';
  const readByThePalette = await openPage(openWithThePalette);
  await openAndCloseThePalette(view);
  await openPage('palette/home');
  await closePage(openWithThePalette);
  const closed = await openAndClosePages('palette');
  await waitFor(() => expect(destroyedPages).toContain(openWithThePalette));

  expect(
    await stillReachable(new Map([...closed, [openWithThePalette, readByThePalette]])),
  ).toEqual([]);
});

test('pages the pool evicted while their tabs stay open are released', async () => {
  await openCloudBrain({ palette: false, paletteOpen: false, tabs: true });
  await waitFor(() => expect(current().panes.length).toBeGreaterThan(0));
  const evicted = await openPagesPastThePool('tabs');
  const pooled = 'tabs/after-2';
  expect(pooledPages()).toContain(pooled);
  const renderedTabIds = new Set(
    [...document.querySelectorAll<HTMLElement>('[data-editor-tab-sortable]')].map(
      (row) => row.dataset.editorTabId,
    ),
  );
  for (const docName of [...evicted.keys(), pooled])
    expect(renderedTabIds).toContain(docTabId(docName));
  await __test_waitForIndexedDbIdle();
  const retention = await retentionUnderProductionReact(
    new Map([...evicted.keys(), pooled].map((docName) => [docName, guidOf(docName)])),
  );

  expect([...retention].filter(([, held]) => held === 'reachable').map(([page]) => page)).toEqual([
    pooled,
  ]);
});

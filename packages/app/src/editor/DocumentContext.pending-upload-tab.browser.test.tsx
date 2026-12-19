import type { CloudAssetRoot } from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { PendingUploadRows } from '@/components/file-tree-pending-uploads';
import type { FileEntry } from '@/components/file-tree-utils';
import { resetArrivingAssetLinks, useSettledAssetRows } from '@/lib/arriving-asset-links';
import { useAssetUploadStatuses } from '@/lib/asset-upload-status';
import { bindPendingBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, getBrainScopeSignal, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import {
  answerAsAnEmptyCloudBrain,
  DESKTOP_CLOUD_BRAIN_ID,
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import {
  assetBytes,
  installOfflineCloudUploadQueue,
  lifecycleCloud,
  testUploadClient,
  uploadRefusal,
} from './image-upload/cloud-lifecycle.test-helper';

vi.mock('@/lib/use-collab-url', () => ({
  useCollabUrl: () => ({
    collabUrl: 'ws://localhost:1/collab',
    attempts: 0,
    terminal: false,
    lastError: null,
    retry: () => {},
  }),
}));

const { DocumentProvider, useDocumentContext } = await import('./DocumentContext');
const { assetTabId, docTabId } = await import('./editor-tabs');
const { __resetCloudUploadQueueForTests, createCloudUploadQueue } = await import(
  './image-upload/cloud-upload-queue'
);
const { cloudUploadWaitingPaths, createdUploadOf } = await import(
  './image-upload/cloud-upload-queue-state'
);
const { startCloudSidebarUpload } = await import('@/components/file-tree-cloud-upload');
const { withPendingUploadRows } = await import('@/components/file-tree-pending-uploads');
const { resolveFileTreeSelectionAction } = await import('@/components/file-tree-selection');
const { brainCapabilities } = await import('@/lib/brain-capabilities');

type CloudUploadQueue = ReturnType<typeof createCloudUploadQueue>;
type AssetUploadStatuses = ReturnType<typeof useAssetUploadStatuses>;

const PREVIOUS_PAGE = 'docs/note';
const PENDING_UPLOAD = 'docs/slow.png';
const OTHER_UPLOAD = 'docs/other.png';
const UNRELATED_FILE = 'docs/unrelated.png';
const WEB_BRAIN_PAGE = '/projects/12345678-1234-4234-8234-123456789012#/docs/note';
const VISIBILITY = { showHiddenFiles: false };

let previousUrl = '';

afterEach(() => {
  cleanup();
  __resetCloudUploadQueueForTests();
  resetArrivingAssetLinks();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  window.localStorage.clear();
  window.history.replaceState(null, '', previousUrl);
});

function enterCloudWeb(): void {
  previousUrl = window.location.href;
  window.history.replaceState(null, '', WEB_BRAIN_PAGE);
  expect(brainCapabilities().cloudFolderMirror).toBe(false);
}

function enterDesktopCloud(root: CloudAssetRoot): DesktopCloudHost {
  previousUrl = window.location.href;
  window.history.replaceState(null, '', '/#/docs/note');
  const server = parseCloudServer('https://cloud.example') ?? expect.unreachable();
  const endpoint = answerAsAnEmptyCloudBrain(createLocalEndpointStandIn());
  endpoint.answerCloud('brains.server.get', () => ({
    serverInstanceId: 'pending-upload-brain',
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
  }));
  installClients(createDesktopClients({ cloudServer: server, ...endpoint.inputs }));
  const host = installDesktopCloudHost({ bound: root === 'folder', endpoint });
  onTestFinished(() => {
    host.uninstall();
  });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: 'account-a' },
      workspaceId: 'workspace-a',
      brainId: parseCloudBrainId(DESKTOP_CLOUD_BRAIN_ID) ?? expect.unreachable(),
    },
    name: 'Cloud notes',
  });
  setBrowserBrainId(DESKTOP_CLOUD_BRAIN_ID);
  bindPendingBrainPrincipal({
    id: 'account-a',
    display_name: 'A',
    display_email: '',
    displayName: 'A',
    displayEmail: '',
    source: 'authenticated',
    createdAt: '2026-11-24T00:00:00.000Z',
  });
  expect(brainCapabilities().cloudFolderMirror).toBe(true);
  return host;
}

function installRetryingQueue(): CloudUploadQueue {
  const cloud = lifecycleCloud({
    refuseCreate: () =>
      uploadRefusal('urn:openknowledge:error:rate-limited', {
        retryAfterSeconds: 60,
      }),
  });
  const queue = createCloudUploadQueue({
    client: testUploadClient(cloud.fetch),
    sleep: (_ms, signal) =>
      new Promise<void>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
  });
  __resetCloudUploadQueueForTests(queue);
  return queue;
}

type DocumentContextValue = ReturnType<typeof useDocumentContext>;
let context: DocumentContextValue | null = null;
let assetStatuses: AssetUploadStatuses = new Map();
let settledRows: ReadonlySet<string> = new Set();

function TabsProbe() {
  context = useDocumentContext();
  assetStatuses = useAssetUploadStatuses();
  settledRows = useSettledAssetRows();
  return (
    <>
      <span data-testid="open-tabs">{context.openTabs.join('|')}</span>
      <span data-testid="active-tab">{context.activeTabId ?? ''}</span>
    </>
  );
}

function liveContext(): DocumentContextValue {
  if (context === null) throw new Error('the document context is not mounted');
  return context;
}

function listedEntries(assetPaths: readonly string[]): FileEntry[] {
  return [
    { kind: 'document', documentPath: PREVIOUS_PAGE, size: 1, modified: '' },
    ...assetPaths.map(
      (path): FileEntry => ({
        kind: 'asset',
        path,
        assetExt: 'png',
        mediaKind: 'image',
        size: 0,
        modified: '',
        uploadState: path === OTHER_UPLOAD ? 'uploading' : undefined,
      }),
    ),
  ];
}

async function syncListing(assetPaths: readonly string[]): Promise<void> {
  await act(async () => {
    liveContext().syncOpenTabsWithKnownTargets({
      pages: new Set([PREVIOUS_PAGE]),
      folderPaths: new Set(['docs']),
      assetPaths: new Set(assetPaths),
      filePaths: new Set<string>(),
      pageExtensions: new Map([[PREVIOUS_PAGE, '.md']]),
    });
  });
}

function openTabs(): string {
  return screen.getByTestId('open-tabs').textContent ?? '';
}

function activeTab(): string {
  return screen.getByTestId('active-tab').textContent ?? '';
}

function pendingFile(): File {
  return new File([assetBytes('png')], 'slow.png', { type: 'image/png' });
}

async function uploadFromSidebar(queue: CloudUploadQueue): Promise<void> {
  onTestFinished(() => {
    queue.stopAll();
  });
  void startCloudSidebarUpload(pendingFile(), 'docs', getBrainScopeSignal()).then(({ settled }) =>
    settled.catch(() => undefined),
  );
  await vi.waitFor(() => {
    expect([...cloudUploadWaitingPaths(queue.jobs())]).toEqual([PENDING_UPLOAD]);
  });
  const [job] = [...queue.jobs().values()];
  if (job === undefined) throw new Error('the sidebar upload left no queue job');
  expect(createdUploadOf(job.phase)).toBeUndefined();
}

async function mountTabs(): Promise<void> {
  render(
    <DocumentProvider>
      <TabsProbe />
    </DocumentProvider>,
  );
  await act(async () => {});
}

async function openRowTab(rows: PendingUploadRows): Promise<void> {
  expect([...rows.pendingPaths]).toEqual([PENDING_UPLOAD]);
  const action = resolveFileTreeSelectionAction(PENDING_UPLOAD, rows.documents);
  if (action.kind !== 'asset') throw new Error(`the pending row opened as ${action.kind}`);
  await act(async () => {
    liveContext().openTarget(
      { kind: 'doc', target: PREVIOUS_PAGE, documentPath: PREVIOUS_PAGE },
      { disposition: 'permanent', consumeActiveNewTab: false },
    );
  });
  await syncListing([OTHER_UPLOAD]);
  await act(async () => {
    liveContext().openTarget(
      { kind: 'asset', target: action.path, assetPath: action.path, mediaKind: action.mediaKind },
      { disposition: 'permanent', consumeActiveNewTab: false },
    );
  });
  expect(openTabs()).toBe([docTabId(PREVIOUS_PAGE), assetTabId(PENDING_UPLOAD)].join('|'));
  expect(activeTab()).toBe(assetTabId(PENDING_UPLOAD));
}

async function openPendingRowTab(queue: CloudUploadQueue): Promise<void> {
  const rows = withPendingUploadRows(
    listedEntries([OTHER_UPLOAD]),
    new Map(),
    cloudUploadWaitingPaths(queue.jobs()),
    VISIBILITY,
  );
  await mountTabs();
  await openRowTab(rows);
}

function expectPendingTabOpenAndActive(): void {
  expect(openTabs()).toBe([docTabId(PREVIOUS_PAGE), assetTabId(PENDING_UPLOAD)].join('|'));
  expect(activeTab()).toBe(assetTabId(PENDING_UPLOAD));
}

describe('a tab opened from a Retrying sidebar upload on Cloud web', () => {
  async function openRetryingUploadTab(): Promise<CloudUploadQueue> {
    enterCloudWeb();
    const queue = installRetryingQueue();
    await uploadFromSidebar(queue);
    await openPendingRowTab(queue);
    return queue;
  }

  test('stays open and active when another upload leaves the listing', async () => {
    await openRetryingUploadTab();

    await syncListing([]);

    expectPendingTabOpenAndActive();
  });

  test('stays open and active when an unrelated file joins the listing', async () => {
    await openRetryingUploadTab();

    await syncListing([OTHER_UPLOAD, UNRELATED_FILE]);

    expectPendingTabOpenAndActive();
  });

  test('stays open once the upload is in the listing', async () => {
    await openRetryingUploadTab();

    await syncListing([PENDING_UPLOAD]);

    expectPendingTabOpenAndActive();
  });

  test('closes on the next listing change after the upload is cancelled', async () => {
    const queue = await openRetryingUploadTab();
    const [job] = [...queue.jobs().values()];
    if (job === undefined) throw new Error('the sidebar upload left no queue job');

    queue.cancel(job.id);
    await vi.waitFor(() => {
      expect([...cloudUploadWaitingPaths(queue.jobs())]).toEqual([]);
    });
    await syncListing([OTHER_UPLOAD, UNRELATED_FILE]);

    expect(openTabs()).toBe(docTabId(PREVIOUS_PAGE));
    expect(activeTab()).toBe(docTabId(PREVIOUS_PAGE));
  });
});

describe('a tab opened from a Retrying sidebar upload that then finishes on Cloud web', () => {
  test('stays open through a listing requested before the finish, then closes on the next listing change after a newer listing retires the upload', async () => {
    enterCloudWeb();
    let refusing = true;
    const retries: Array<() => void> = [];
    const cloud = lifecycleCloud({
      refuseCreate: () =>
        refusing
          ? uploadRefusal('urn:openknowledge:error:rate-limited', {
              retryAfterSeconds: 60,
            })
          : undefined,
    });
    const listingAtFinish = 7;
    const queue = createCloudUploadQueue({
      client: testUploadClient(cloud.fetch),
      latestListingRequest: () => listingAtFinish,
      sleep: (_ms, signal) =>
        new Promise<void>((resolve, reject) => {
          retries.push(resolve);
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    });
    __resetCloudUploadQueueForTests(queue);
    await uploadFromSidebar(queue);
    await openPendingRowTab(queue);

    refusing = false;
    for (const retry of retries.splice(0)) retry();
    await vi.waitFor(() => {
      expect([...queue.jobs().values()].map((job) => job.phase.kind)).toEqual(['done']);
    });
    expect([...cloudUploadWaitingPaths(queue.jobs())]).toEqual([]);
    await syncListing([OTHER_UPLOAD, UNRELATED_FILE]);

    expectPendingTabOpenAndActive();

    await act(async () => {
      queue.listingApplied(listingAtFinish + 1);
    });
    expect([...queue.jobs().values()]).toEqual([]);
    await syncListing([UNRELATED_FILE]);

    expect(openTabs()).toBe(docTabId(PREVIOUS_PAGE));
    expect(activeTab()).toBe(docTabId(PREVIOUS_PAGE));
  });
});

describe('a tab opened from a sidebar upload waiting for the connection on Cloud web', () => {
  test('stays open and active when another upload leaves the listing', async () => {
    enterCloudWeb();
    const { queue } = installOfflineCloudUploadQueue();
    await uploadFromSidebar(queue);
    const [job] = [...queue.jobs().values()];
    expect(job?.phase.kind).toBe('waiting');
    await openPendingRowTab(queue);

    await syncListing([]);

    expectPendingTabOpenAndActive();
  });
});

async function openDesktopUploadTab(root: CloudAssetRoot): Promise<DesktopCloudHost> {
  const host = enterDesktopCloud(root);
  host.answer({ ok: true, path: PENDING_UPLOAD, deduped: false });
  await mountTabs();
  await startCloudSidebarUpload(pendingFile(), 'docs', getBrainScopeSignal());
  expect(host.writes).toHaveLength(1);
  await act(async () => {
    host.emit({
      kind: 'status',
      relPath: PENDING_UPLOAD,
      root,
      status: { kind: 'waiting-for-connection' },
    });
  });
  expect(assetStatuses.has(PENDING_UPLOAD)).toBe(true);
  await openRowTab(
    withPendingUploadRows(
      listedEntries([OTHER_UPLOAD]),
      assetStatuses,
      new Set(),
      VISIBILITY,
      settledRows,
    ),
  );
  return host;
}

describe('a tab opened from a sidebar upload the Desktop staged for a brain with no synced folder', () => {
  const openStagedUploadTab = () => openDesktopUploadTab('staging');

  test('stays open and active when another upload leaves the listing', async () => {
    await openStagedUploadTab();

    await syncListing([]);

    expectPendingTabOpenAndActive();
  });

  test('stays open and active after the upload settles and before the listing names it', async () => {
    const host = await openStagedUploadTab();
    await act(async () => {
      host.emit({ kind: 'settled', relPath: PENDING_UPLOAD, finalPath: PENDING_UPLOAD });
    });
    expect(assetStatuses.has(PENDING_UPLOAD)).toBe(false);
    expect([...settledRows]).toEqual([PENDING_UPLOAD]);

    await syncListing([OTHER_UPLOAD, UNRELATED_FILE]);

    expectPendingTabOpenAndActive();
  });

  test('stays open once the upload is in the listing', async () => {
    await openStagedUploadTab();

    await syncListing([PENDING_UPLOAD]);

    expectPendingTabOpenAndActive();
  });

  test('closes on the next listing change after the Desktop removes the upload', async () => {
    const host = await openStagedUploadTab();
    await act(async () => {
      host.emit({ kind: 'removed', relPath: PENDING_UPLOAD });
    });
    expect(assetStatuses.has(PENDING_UPLOAD)).toBe(false);
    expect(settledRows.has(PENDING_UPLOAD)).toBe(false);

    await syncListing([OTHER_UPLOAD, UNRELATED_FILE]);

    expect(openTabs()).toBe(docTabId(PREVIOUS_PAGE));
    expect(activeTab()).toBe(docTabId(PREVIOUS_PAGE));
  });
});

describe('a tab opened from a sidebar upload in a brain’s synced folder on Desktop', () => {
  test('stays open and active when another upload leaves the listing', async () => {
    await openDesktopUploadTab('folder');

    await syncListing([]);

    expectPendingTabOpenAndActive();
  });
});

import type {
  CloudAssetFileStatus,
  CloudAssetStatusEntry,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import {
  createElement,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import type { Notice } from '@/lib/toast';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';

const CLOUD_BRAIN_PATHNAME = '/acme/knowledge-base';
const CLOUD_BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';
const MODIFIED = '2026-10-01T00:00:00.000Z';
const UPLOADING_MESSAGE = 'This file is still uploading. Try again once it finishes.';

let listedDocuments: readonly Record<string, unknown>[] = [];

interface RecordedRequest {
  readonly url: string;
  readonly body: unknown;
}

const mutationRequests: RecordedRequest[] = [];

function makeFetchMock() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === 'brain:duplicateItem') {
      mutationRequests.push({ url, body: JSON.parse(String(init?.body)) });
      return Response.json({
        kind: 'file',
        path: 'README copy.md',
        duplicatedDocNames: ['README copy.md'],
      });
    }
    if (url === '/api/rename-path' || url === '/api/delete-path') {
      const body = JSON.parse(String(init?.body)) as { path: string };
      mutationRequests.push({ url, body });
      if (url === '/api/delete-path')
        listedDocuments = listedDocuments.filter(
          (entry) => (entry.path ?? entry.docName) !== body.path,
        );
      return Response.json(
        url === '/api/delete-path'
          ? { deletedDocNames: [], trashEntryId: null }
          : { renamed: [], renamedAssets: [] },
      );
    }
    const namespaceRequest = parseNamespaceRequest(url, init);
    if (namespaceRequest)
      return namespaceListingResponse(namespaceRequest, listedDocuments as never);
    if (/\/v1\/brains\/[^/]+$/.test(url))
      return Response.json({
        kind: 'local',
        id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
        name: 'Notes',
        folder: '/tmp/ok',
      });
    return Response.json({ ok: true });
  });
}

class StubItem {
  expanded = false;
  selected = false;
  readonly path: string;
  private readonly directory: boolean;

  constructor(path: string, directory: boolean) {
    this.path = path;
    this.directory = directory;
  }
  getPath() {
    return this.path;
  }
  isDirectory() {
    return this.directory;
  }
  isExpanded() {
    return this.expanded;
  }
  expand() {
    this.expanded = true;
  }
  collapse() {
    this.expanded = false;
  }
  isSelected() {
    return this.selected;
  }
  select() {
    this.selected = true;
  }
  deselect() {
    this.selected = false;
  }
  focus() {}
}

class StubModel {
  focusedPath: string | null = null;
  selectedPaths: string[] = [];
  items = new Map<string, StubItem>();
  listeners = new Set<() => void>();
  startRenaming = vi.fn(() => {});
  notify() {
    for (const listener of this.listeners) listener();
  }
  getFocusedPath() {
    return this.focusedPath;
  }
  getFocusedIndex() {
    return -1;
  }
  getItemHeight() {
    return 24;
  }
  getSelectedPaths() {
    return this.selectedPaths;
  }
  getItem(path: string) {
    return this.items.get(path) ?? null;
  }
  resetPaths(paths: string[]) {
    this.items.clear();
    for (const path of paths) this.items.set(path, new StubItem(path, path.endsWith('/')));
    this.notify();
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  onMutation() {
    return () => {};
  }
  isSearchOpen() {
    return false;
  }
  add(path: string) {
    this.items.set(path, new StubItem(path, path.endsWith('/')));
    this.notify();
  }
  move(from: string, to: string) {
    const item = this.items.get(from);
    if (!item) return;
    this.items.delete(from);
    this.items.set(to, new StubItem(to, item.isDirectory()));
    this.notify();
  }
  remove(path: string) {
    this.items.delete(path);
    this.notify();
  }
}

const model = new StubModel();

interface RenameEvent {
  sourcePath: string;
  destinationPath: string;
  isFolder: boolean;
}

interface DropEvent {
  draggedPaths: string[];
  target: { kind: 'directory'; directoryPath: string; flattenedSegmentPath: null };
}

let capturedOptions: {
  renaming?: { onRename?: (event: RenameEvent) => void };
  dragAndDrop?: { onDropComplete?: (event: DropEvent) => void };
} | null = null;

type ContextItem = { kind: 'file' | 'directory'; path: string };

const contextMenu = {
  item: null as ContextItem | null,
  listeners: new Set<() => void>(),
  open(item: ContextItem | null) {
    this.item = item;
    for (const listener of this.listeners) listener();
  },
};

function useContextMenuItem(): ContextItem | null {
  return useSyncExternalStore(
    (listener) => {
      contextMenu.listeners.add(listener);
      return () => contextMenu.listeners.delete(listener);
    },
    () => contextMenu.item,
  );
}

const errorNotices = vi.fn<(notice: Notice) => void>();
const infoNotices = vi.fn<(notice: Notice) => void>();
vi.doMock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  callBrainFiles: (await import('@/test-utils/brain-api-fetch.test-helper')).callBrainFilesByFetch,
}));

vi.doMock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,

      show: (notice: Notice) => {
        if (notice.tone === 'error') errorNotices(notice);
        if (notice.tone === 'info') infoNotices(notice);
        return actual.toast.show(notice);
      },
    },
  };
});
vi.doMock('next-themes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next-themes')>();
  return { ...actual, useTheme: () => ({ resolvedTheme: 'light' }) };
});
vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({
      activeDocName: null,
      activeTarget: null,
      closeTabs: vi.fn(() => {}),
      closeDocument: vi.fn(() => {}),
      isNewTabActive: false,
      openTarget: vi.fn(() => {}),
      prewarm: () => {},
      reconcileLocalRemoval: vi.fn(async () => {}),
      reconcileLocalRename: vi.fn(async () => {}),
    }),
  };
});
vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    usePageList: () => pageListDouble({ addPage: vi.fn(() => {}) }),
    useOptionalPageList: () => null,
  };
});
vi.doMock('./FileSidebarProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./FileSidebarProvider')>();
  return { ...actual, useFileSidebar: () => ({ notifySidebarFileSelected: vi.fn(() => {}) }) };
});
vi.doMock('./handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/useInstalledAgents')>();
  return { ...actual, useInstalledAgents: () => ({ states: {} }) };
});
vi.doMock('./handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/useHandoffDispatch')>();
  return {
    ...actual,
    buildFolderHandoffInput: () => null,
    buildHandoffInput: () => null,
    useHandoffDispatch: () => ({ dispatch: vi.fn(async () => ({ ok: true as const })) }),
  };
});
vi.doMock('./handoff/OpenInAgentContextSubmenu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/OpenInAgentContextSubmenu')>();
  return { ...actual, OpenInAgentContextSubmenu: () => null };
});
vi.doMock('./sidebar-hover-prewarm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./sidebar-hover-prewarm')>();
  return { ...actual, cancelHoverPrewarm: () => {}, scheduleHoverPrewarm: () => {} };
});
vi.doMock('@/components/ui/skeleton', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/skeleton')>();
  return {
    ...actual,
    Skeleton: ({ className }: { className?: string }) => <span className={className} />,
  };
});
vi.doMock('@/components/DeleteConfirmationDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/DeleteConfirmationDialog')>();
  return {
    ...actual,
    DeleteConfirmationDialog: ({ onDelete }: { onDelete: () => void }) => (
      <button type="button" onClick={onDelete}>
        Confirm delete
      </button>
    ),
  };
});
vi.doMock('@/components/use-selection-mirror', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/use-selection-mirror')>();
  return {
    ...actual,
    asDirectoryHandle: (item: StubItem | null) => (item?.isDirectory() ? item : null),
    useSelectionMirror: () => {},
  };
});
vi.doMock('@pierre/trees', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/trees')>();
  return { ...actual, FILE_TREE_TAG_NAME: 'ok-file-tree', themeToTreeStyles: () => ({}) };
});

function PierreTreeShadowRows() {
  const hostRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
    const renderRows = () => {
      shadow.replaceChildren(
        ...[...model.items.keys()].map((path) => {
          const row = document.createElement('div');
          row.dataset.type = 'item';
          row.dataset.itemPath = path;
          row.tabIndex = -1;
          row.setAttribute('role', 'treeitem');
          row.setAttribute('aria-label', path.slice(path.lastIndexOf('/') + 1));
          const content = document.createElement('div');
          content.dataset.itemSection = 'content';
          content.textContent = path;
          row.append(content);
          return row;
        }),
      );
    };
    renderRows();
    return model.subscribe(renderRows);
  }, []);
  return createElement('ok-file-tree', { ref: hostRef });
}

function FakeTree({
  header,
  renderContextMenu,
}: {
  header?: ReactNode;
  renderContextMenu?: (item: ContextItem, context: { close: () => void }) => ReactNode;
}) {
  const item = useContextMenuItem();
  return (
    <div data-testid="fake-pierre-tree" role="tree">
      {header}
      <PierreTreeShadowRows />
      {item === null ? null : renderContextMenu?.(item, { close: () => contextMenu.open(null) })}
    </div>
  );
}

vi.doMock('@pierre/trees/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/trees/react')>();
  return {
    ...actual,
    useFileTree: (options: typeof capturedOptions) => {
      capturedOptions = options;
      return { model };
    },
    FileTree: FakeTree,
  };
});

const { FileTree } = await import('./FileTree');
const { setBrowserBrainId, setBrowserBrainEntryAccess } = await import('@/lib/brain-capabilities');
const { answerAsAnEmptyCloudBrain, installDesktopCloudHost: installHost } = await import(
  '@/lib/desktop-cloud-host.test-helper'
);
const { createLocalEndpointStandIn } = await import(
  '@/lib/data/clients/local-endpoint-stand-in.test-helper'
);

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function installDesktopCloudHost(options: Omit<Parameters<typeof installHost>[0], 'endpoint'>) {
  const endpoint = answerAsAnEmptyCloudBrain(createLocalEndpointStandIn());
  const listing = async (request: Request) => {
    const body = request.method === 'GET' ? undefined : await request.text();
    const parsed = issued(parseNamespaceRequest(request.url, { body }));
    return namespaceListingResponse(parsed, listedDocuments as never);
  };
  endpoint.answerCloud('brains.files.list', listing);
  endpoint.answerCloud('brains.folders.revisions.get', listing);
  return installHost({ ...options, endpoint });
}
const { __resetCloudUploadQueueForTests, createCloudUploadQueue } = await import(
  '@/editor/image-upload/cloud-upload-queue'
);
const {
  assetBytes,
  installOfflineCloudUploadQueue,
  lifecycleCloud,
  testUploadClient,
  uploadRefusal,
} = await import('@/editor/image-upload/cloud-lifecycle.test-helper');

const { __resetFileOpsCapabilityStoreForTests } = await import('@/lib/file-ops-capability-store');
const { resetArrivingAssetLinks } = await import('@/lib/arriving-asset-links');

type DesktopCloudHost = ReturnType<typeof installDesktopCloudHost>;

function shadowRow(path: string): HTMLElement | null {
  return (
    document
      .querySelector('ok-file-tree')
      ?.shadowRoot?.querySelector<HTMLElement>(`[data-item-path="${path}"]`) ?? null
  );
}

function rowOf(path: string): HTMLElement {
  const row = shadowRow(path);
  if (!row) throw new Error(`row ${path} not rendered`);
  return row;
}

function markOf(path: string) {
  return shadowRow(path)
    ?.querySelector('[data-ok-status-mark]')
    ?.getAttribute('data-ok-status-mark');
}

function treeItemNamed(name: string | RegExp): HTMLElement | null {
  const shadow = document.querySelector('ok-file-tree')?.shadowRoot;
  if (!shadow) return null;
  return within(shadow as unknown as HTMLElement).queryByRole('treeitem', { name });
}

function status(relPath: string, fileStatus: CloudAssetFileStatus): CloudAssetStatusEntry {
  return { kind: 'status', root: 'folder', relPath, status: fileStatus };
}

function staged(relPath: string, fileStatus: CloudAssetFileStatus): CloudAssetStatusEntry {
  return { kind: 'status', relPath, root: 'staging', status: fileStatus };
}

function commitInlineRename({
  sourcePath,
  destinationPath,
}: {
  sourcePath: string;
  destinationPath: string;
}): void {
  capturedOptions?.renaming?.onRename?.({ sourcePath, destinationPath, isFolder: false });
  model.move(sourcePath, destinationPath);
}

async function renderTreeWith(rowPath: string): Promise<void> {
  renderWithI18n(<FileTree />);
  await waitFor(() => {
    if (!shadowRow(rowPath)) throw new Error(`row ${rowPath} not rendered`);
  });
}

let host: DesktopCloudHost | null = null;
let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  mutationRequests.length = 0;
  model.items.clear();
  model.listeners.clear();
  model.focusedPath = null;
  model.selectedPaths = [];
  capturedOptions = null;
  contextMenu.item = null;
  listedDocuments = [
    { kind: 'folder', path: 'assets', modified: MODIFIED },
    { kind: 'asset', path: 'logo.png', assetExt: 'png', size: 4, modified: MODIFIED },
  ];
  window.location.hash = '';
  globalThis.fetch = makeFetchMock() as unknown as typeof fetch;
  errorNotices.mockClear();
  infoNotices.mockClear();
  consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  host?.uninstall();
  host = null;
  window.history.replaceState(null, '', '/');
  setBrowserBrainId(null);
  __resetFileOpsCapabilityStoreForTests();
  resetArrivingAssetLinks();
  consoleWarnSpy.mockRestore();
});

describe('FileTree rows for Desktop drops the listing does not know yet', () => {
  test.for<[string, CloudAssetStatusEntry, { mark: string; state: string }]>([
    [
      'cloud storage full',
      status('shot.png', { kind: 'leg-paused', cause: 'storage-full' }),
      {
        mark: 'gray',
        state: 'storage-full',
      },
    ],
    [
      'the project storage limit',
      status('shot.png', { kind: 'leg-paused', cause: 'storage-quota' }),
      {
        mark: 'gray',
        state: 'storage-quota',
      },
    ],
    [
      'a failed attempt about to go out again',
      status('shot.png', { kind: 'retrying' }),
      { mark: 'spinner', state: 'retrying' },
    ],
    [
      'a rate limit',
      status('shot.png', { kind: 'leg-paused', cause: 'rate-limited' }),
      { mark: 'spinner', state: 'retrying' },
    ],
    [
      'settling before its create',
      status('shot.png', { kind: 'settling' }),
      { mark: 'spinner', state: 'uploading' },
    ],
    [
      'a create the listing has not caught up with',
      {
        kind: 'created',
        root: 'folder',
        relPath: 'shot.png',
        reservedPath: 'shot.png',
        uploadId: 'upload-1',
        deduped: false,
      },
      { mark: 'spinner', state: 'uploading' },
    ],
    [
      'a removal from the cloud',
      status('shot.png', { kind: 'held', reason: 'cloud-removed-by-member' }),
      {
        mark: 'red',
        state: 'failed',
      },
    ],
  ])('a pending file shows its state for %s', async ([, entry, expected]) => {
    host = installDesktopCloudHost({ bound: true });
    host.seed([entry]);

    await renderTreeWith('shot.png');

    await waitFor(() => expect(markOf('shot.png')).toBe(expected.mark));
    expect(shadowRow('shot.png')?.getAttribute('data-ok-upload-state')).toBe(expected.state);
  });

  test.for<[string, CloudAssetStatusEntry, string, string]>([
    [
      'waiting for a connection',
      status('assets/shot.png', { kind: 'waiting-for-connection' }),
      'assets/shot.png',
      'shot.png, Waiting to upload',
    ],
    ['uploading', status('shot.png', { kind: 'settling' }), 'shot.png', 'shot.png, Uploading'],
    [
      'failed',
      status('shot.png', { kind: 'held', reason: 'cloud-removed-by-member' }),
      'shot.png',
      "shot.png, Couldn't sync shot.png",
    ],
  ])('a pending row %s is announced with its state', async ([, entry, rowPath, name]) => {
    host = installDesktopCloudHost({ bound: true });
    host.seed([entry]);

    await renderTreeWith(rowPath);

    await waitFor(() => expect(treeItemNamed(name)).toBe(shadowRow(rowPath)));
    expect(within(shadowRow(rowPath) as HTMLElement).queryByRole('img')).toBeNull();
    expect(shadowRow('logo.png')).not.toBeNull();
    expect(treeItemNamed('logo.png')).toBe(shadowRow('logo.png'));
  });

  test('a pending row held as too large names the upload limit once the window learns it', async () => {
    const { CLOUD_UPLOAD_LIMITS } = await import('@inkeep/openknowledge-core/uploads');
    const { setUploadLimits, __resetUploadLimitsForTests } = await import(
      '@/lib/upload-limits-store'
    );
    host = installDesktopCloudHost({ bound: true });
    host.seed([status('shot.png', { kind: 'held', reason: 'too-large' })]);
    try {
      await renderTreeWith('shot.png');
      await waitFor(() =>
        expect(rowOf('shot.png').getAttribute('aria-description')).toBe(
          'This file is too large to upload',
        ),
      );

      act(() => setUploadLimits({ ...CLOUD_UPLOAD_LIMITS, maxSize: 6 * 1024 * 1024 * 1024 }));

      await waitFor(() =>
        expect(rowOf('shot.png').getAttribute('aria-description')).toBe(
          'This file is larger than the 6 GiB upload limit.',
        ),
      );
      expect(treeItemNamed("shot.png, Couldn't sync shot.png")).toBe(shadowRow('shot.png'));
    } finally {
      __resetUploadLimitsForTests();
    }
  });

  test.for<[string, CloudAssetStatusEntry, boolean, string]>([
    [
      'a staged file whose name the cloud refused says to remove it and add it again',
      {
        kind: 'status',
        relPath: 'refused.png',
        root: 'staging',
        status: { kind: 'held', reason: 'name-refused' },
      },
      false,
      "The cloud won't accept this file's name. Remove it and add it again with a different name.",
    ],
    [
      'a synced-folder file whose name the cloud refused still says to rename it',
      {
        kind: 'status',
        relPath: 'refused.png',
        root: 'folder',
        status: { kind: 'held', reason: 'name-refused' },
      },
      true,
      "The cloud won't accept this file's name. Rename it to sync it",
    ],
  ])('%s, in its row description', async ([, entry, bound, state]) => {
    host = installDesktopCloudHost({ bound });
    host.seed([entry]);

    await renderTreeWith('refused.png');

    await waitFor(() => expect(rowOf('refused.png').getAttribute('aria-description')).toBe(state));
    expect(treeItemNamed("refused.png, Couldn't sync refused.png")).toBe(shadowRow('refused.png'));
  });

  test('a file listed by the cloud gets one row whose status follows the daemon', async () => {
    listedDocuments = [
      {
        kind: 'asset',
        path: 'draft.pdf',
        assetExt: 'pdf',
        state: 'incomplete',
        modified: MODIFIED,
      },
    ];
    host = installDesktopCloudHost({ bound: true });
    host.seed([status('draft.pdf', { kind: 'held', reason: 'unsupported-file' })]);

    await renderTreeWith('draft.pdf');

    await waitFor(() =>
      expect(treeItemNamed("draft.pdf, Couldn't sync draft.pdf")).toBe(rowOf('draft.pdf')),
    );
    expect(markOf('draft.pdf')).toBe('red');
    expect([...model.items.keys()].filter((path) => path === 'draft.pdf')).toHaveLength(1);
  });

  test('a failed row offers Upload again, Remove and Show in folder through the Desktop bridge', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.seed([status('assets/shot.png', { kind: 'held', reason: 'cloud-folder-deleted' })]);
    host.stick([
      {
        incidentId: 'incident-1',
        docName: 'asset:assets/shot.png',
        relPath: 'assets/shot.png',
        reason: 'cloud-folder-deleted',
        owner: 'user',
        shape: null,
        detail: null,
        attempts: 1,
        since: 0,
        nextRetryAt: null,
      },
    ]);
    await renderTreeWith('assets/shot.png');

    act(() => contextMenu.open({ kind: 'file', path: 'assets/shot.png' }));
    const group = await screen.findByRole('group', { name: "Couldn't sync shot.png" });
    const retry = within(group).getByRole('menuitem', { name: 'Upload again' });
    expect(retry.getAttribute('aria-describedby')).toBe(
      within(group).getByText('Its folder was deleted in the cloud').id,
    );
    await userEvent.click(retry);
    await waitFor(() => expect(host?.retries).toEqual(['asset:assets/shot.png']));

    act(() => contextMenu.open({ kind: 'file', path: 'assets/shot.png' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Reveal in Finder' }));
    await waitFor(() => expect(host?.reveals).toEqual(['assets/shot.png']));

    act(() => contextMenu.open({ kind: 'file', path: 'assets/shot.png' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Remove' }));
    await waitFor(() => expect(host?.removes).toEqual(['assets/shot.png']));
    await waitFor(() => expect(shadowRow('assets/shot.png')).toBeNull());
    expect(errorNotices).not.toHaveBeenCalled();
  });

  test('a pending row offers Remove and Show in folder but no Retry', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.seed([status('shot.png', { kind: 'waiting-for-connection' })]);
    await renderTreeWith('shot.png');

    act(() => contextMenu.open({ kind: 'file', path: 'shot.png' }));

    expect(await screen.findByRole('menuitem', { name: 'Remove' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Reveal in Finder' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Try again' })).toBeNull();
  });

  test('renaming a pending row is refused and the row keeps its name and state', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.seed([status('shot.png', { kind: 'waiting-for-connection' })]);
    await renderTreeWith('shot.png');

    act(() => commitInlineRename({ sourcePath: 'shot.png', destinationPath: 'renamed.png' }));

    await waitFor(() =>
      expect(errorNotices).toHaveBeenCalledWith(
        expect.objectContaining({ title: UPLOADING_MESSAGE }),
      ),
    );
    await waitFor(() => expect(shadowRow('shot.png')).not.toBeNull());
    expect(shadowRow('renamed.png')).toBeNull();
    await waitFor(() => expect(markOf('shot.png')).toBe('gray'));
    expect(mutationRequests).toEqual([]);
  });

  test('moving a pending row is refused with the still-uploading message', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.seed([status('shot.png', { kind: 'waiting-for-connection' })]);
    await renderTreeWith('shot.png');

    capturedOptions?.dragAndDrop?.onDropComplete?.({
      draggedPaths: ['shot.png'],
      target: { kind: 'directory', directoryPath: 'assets/', flattenedSegmentPath: null },
    });

    await waitFor(() =>
      expect(errorNotices).toHaveBeenCalledWith(
        expect.objectContaining({ title: UPLOADING_MESSAGE }),
      ),
    );
    expect(mutationRequests).toEqual([]);
  });

  test('a staged pending row offers Remove but never Show in folder, and Retry only once held', async () => {
    host = installDesktopCloudHost({ bound: false });
    host.seed([
      { ...status('waiting.png', { kind: 'waiting-for-connection' }), root: 'staging' },
      { ...status('refused.png', { kind: 'held', reason: 'lost-access' }), root: 'staging' },
    ]);
    await renderTreeWith('refused.png');

    act(() => contextMenu.open({ kind: 'file', path: 'waiting.png' }));
    expect(await screen.findByRole('menuitem', { name: 'Remove' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Reveal in Finder' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Try again' })).toBeNull();

    act(() => contextMenu.open({ kind: 'file', path: 'refused.png' }));
    expect(await screen.findByRole('menuitem', { name: 'Try again' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Remove' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Reveal in Finder' })).toBeNull();
  });

  test('a pending row offers Remove and no Delete that could only be refused', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.seed([status('shot.png', { kind: 'held', reason: 'name-refused' })]);
    await renderTreeWith('shot.png');

    act(() => contextMenu.open({ kind: 'file', path: 'shot.png' }));

    expect(await screen.findByRole('menuitem', { name: 'Remove' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Delete' })).toBeNull();
    expect(mutationRequests).toEqual([]);
  });

  test('deleting a pending row from the keyboard is refused the same way', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.seed([status('shot.png', { kind: 'waiting-for-connection' })]);
    await renderTreeWith('shot.png');
    model.selectedPaths = ['shot.png'];
    await userEvent.click(rowOf('shot.png'));

    await userEvent.keyboard('{Delete}');

    await waitFor(() =>
      expect(errorNotices).toHaveBeenCalledWith(
        expect.objectContaining({ title: UPLOADING_MESSAGE }),
      ),
    );
    expect(screen.queryByRole('button', { name: 'Confirm delete' })).toBeNull();
  });

  test('a Web brain shows only what the listing has', async () => {
    window.history.replaceState(null, '', CLOUD_BRAIN_PATHNAME);
    setBrowserBrainId(CLOUD_BRAIN_ID);
    setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
    listedDocuments = [
      ...listedDocuments,
      { kind: 'asset', path: 'clip.mp4', assetExt: 'mp4', state: 'uploading', modified: MODIFIED },
    ];

    await renderTreeWith('clip.mp4');

    await waitFor(() => expect(markOf('clip.mp4')).toBe('spinner'));
    expect([...model.items.keys()].sort()).toEqual(['assets/', 'clip.mp4', 'logo.png']);
    act(() => contextMenu.open({ kind: 'file', path: 'clip.mp4' }));
    expect(await screen.findByRole('menuitem', { name: 'Delete' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Remove' })).toBeNull();
  });

  test.for<[string, File]>([
    ['a file upload', new File([assetBytes('png')], 'shot.png', { type: 'image/png' })],
    ['a Markdown import', new File(['# Notes\n'], 'notes.md', { type: 'text/markdown' })],
  ])(
    'a Web drop the cloud answers busy shows a working mark in its folder while it waits out Retry-After (%s)',
    async ([, file]) => {
      window.history.replaceState(null, '', CLOUD_BRAIN_PATHNAME);
      setBrowserBrainId(CLOUD_BRAIN_ID);
      setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
      let busyAnswers = 0;
      const cloud = lifecycleCloud({
        folder: 'assets',
        refuseCreate: () =>
          busyAnswers++ === 0
            ? uploadRefusal('urn:openknowledge:error:rate-limited', {
                retryAfterSeconds: 8,
              })
            : undefined,
      });
      const waits: number[] = [];
      let endWait = () => {};
      const imports: string[] = [];
      const queue = createCloudUploadQueue({
        client: testUploadClient(cloud.fetch),
        sleep: (ms) =>
          new Promise<void>((resolve) => {
            waits.push(ms);
            endWait = resolve;
          }),
        markdown: {
          attachmentFolderPath: async () => 'assets',
          importDocument: async (path) => {
            imports.push(path);
            return imports.length === 1
              ? {
                  ok: false,
                  kind: 'problem',
                  status: 429,
                  problem: {
                    type: 'urn:openknowledge:error:rate-limited',
                    title: 'busy',
                    status: 429,
                  },
                  retryAfterMs: 8_000,
                }
              : {
                  ok: true,
                  status: 201,
                  value: documentItem(path),
                };
          },
        },
      });
      __resetCloudUploadQueueForTests(queue);
      const rowPath = `assets/${file.name}`;
      try {
        const handle = queue.enqueue(file, {
          parentDocName: rowPath,
          placement: 'parent_dir',
          folder: 'assets',
        });
        await renderTreeWith(rowPath);
        await waitFor(() => expect(markOf(rowPath)).toBe('spinner'));
        expect(waits).toHaveLength(1);

        act(() => endWait());

        expect((await handle.settled).kind).toBe('done');
        await waitFor(() => expect(markOf(rowPath)).toBeUndefined());
      } finally {
        __resetCloudUploadQueueForTests();
      }
    },
  );

  test('a Web drop waiting for the connection shows as a row in its folder that refuses rename until it uploads', async () => {
    window.history.replaceState(null, '', CLOUD_BRAIN_PATHNAME);
    setBrowserBrainId(CLOUD_BRAIN_ID);
    setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
    const { queue } = installOfflineCloudUploadQueue();
    try {
      const handle = queue.enqueue(
        new File([assetBytes('png')], 'shot.png', { type: 'image/png' }),
        { parentDocName: 'assets/shot.png', placement: 'parent_dir', folder: 'assets' },
      );
      await renderTreeWith('assets/shot.png');
      await waitFor(() => expect(markOf('assets/shot.png')).toBe('gray'));

      act(() =>
        commitInlineRename({ sourcePath: 'assets/shot.png', destinationPath: 'assets/new.png' }),
      );
      await waitFor(() =>
        expect(errorNotices).toHaveBeenCalledWith(
          expect.objectContaining({ title: UPLOADING_MESSAGE }),
        ),
      );
      expect(mutationRequests).toEqual([]);

      act(() => handle.cancel());
      await waitFor(() => expect(shadowRow('assets/shot.png')).toBeNull());
    } finally {
      __resetCloudUploadQueueForTests();
    }
  });

  test('a held staged file under a name no cloud file uses shows a Failed row with Retry and Remove', async () => {
    host = installDesktopCloudHost({ bound: false });
    host.seed([staged('assets/refused.png', { kind: 'held', reason: 'name-refused' })]);
    await renderTreeWith('assets/refused.png');

    await waitFor(() => expect(markOf('assets/refused.png')).toBe('red'));
    expect(shadowRow('assets/refused.png')?.getAttribute('data-ok-upload-state')).toBe('failed');
    act(() => contextMenu.open({ kind: 'file', path: 'assets/refused.png' }));
    expect(await screen.findByRole('menuitem', { name: 'Try again' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Remove' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Reveal in Finder' })).toBeNull();
  });
});

expectPageListDoublesToConform('useOptionalPageList', 'usePageList');

describe('FileTree upload rows in a cloud window whose folder sync is on and its sync agent running', () => {
  function revealEntries(): HTMLElement[] {
    return screen.queryAllByRole('menuitem', { name: /^(Reveal in Finder|Show in folder)$/ });
  }

  test('a pending row offers one Reveal in Finder entry that shows its file as Show in folder did', async () => {
    host = installDesktopCloudHost({ bound: true, agent: 'running', platform: 'darwin' });
    host.seed([status('shot.png', { kind: 'waiting-for-connection' })]);
    await renderTreeWith('shot.png');

    act(() => contextMenu.open({ kind: 'file', path: 'shot.png' }));
    expect(await screen.findByRole('menuitem', { name: 'Remove' })).toBeTruthy();
    await waitFor(() =>
      expect(revealEntries().map((entry) => entry.textContent)).toEqual(['Reveal in Finder']),
    );

    await userEvent.click(screen.getByRole('menuitem', { name: 'Reveal in Finder' }));

    await waitFor(() => expect(host?.reveals).toEqual(['shot.png']));
    expect(host.syncedReveals).toEqual([]);
  });

  test('a failed row offers Upload again, Remove and one Linux reveal entry', async () => {
    host = installDesktopCloudHost({ bound: true, agent: 'running', platform: 'linux' });
    host.seed([status('assets/shot.png', { kind: 'held', reason: 'cloud-folder-deleted' })]);
    await renderTreeWith('assets/shot.png');

    act(() => contextMenu.open({ kind: 'file', path: 'assets/shot.png' }));
    expect(await screen.findByRole('menuitem', { name: 'Upload again' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Remove' })).toBeTruthy();
    await waitFor(() =>
      expect(
        screen
          .queryAllByRole('menuitem', { name: /^(Open containing folder|Show in folder)$/ })
          .map((entry) => entry.textContent),
      ).toEqual(['Open containing folder']),
    );

    await userEvent.click(screen.getByRole('menuitem', { name: 'Open containing folder' }));

    await waitFor(() => expect(host?.reveals).toEqual(['assets/shot.png']));
    expect(host.syncedReveals).toEqual([]);
  });

  test('a pending row keeps one Reveal in Finder entry before and after the sync agent starts', async () => {
    host = installDesktopCloudHost({ bound: true, agent: 'could-not-start', platform: 'darwin' });
    host.seed([status('shot.png', { kind: 'waiting-for-connection' })]);
    await renderTreeWith('shot.png');

    act(() => contextMenu.open({ kind: 'file', path: 'shot.png' }));
    expect(await screen.findByRole('menuitem', { name: 'Reveal in Finder' })).toBeTruthy();
    expect(revealEntries().map((entry) => entry.textContent)).toEqual(['Reveal in Finder']);

    act(() => host?.setAgent('running'));
    await waitFor(() =>
      expect(revealEntries().map((entry) => entry.textContent)).toEqual(['Reveal in Finder']),
    );
  });
});

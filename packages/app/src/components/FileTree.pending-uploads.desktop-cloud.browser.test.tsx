import type {
  CloudAssetFileStatus,
  CloudAssetStatusEntry,
  CloudAssetStatusEvent,
  CloudSyncedItem,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import {
  createElement,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import type { Notice } from '@/lib/toast';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import {
  fileDeletedAnswer,
  fileDuplicatedAnswer,
  fileMovedAnswer,
  fixtureId,
  namespaceListingResponse,
  parseNamespaceRequest,
} from './file-tree-namespace.test-helper';

function PassThrough({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

interface MenuItemProps {
  children?: ReactNode;
  disabled?: boolean;
  onClick?: () => void;
  variant?: string;
  [key: string]: unknown;
}

function MenuItem({ children, disabled, onClick, variant: _variant, ...props }: MenuItemProps) {
  return (
    <button type="button" role="menuitem" disabled={disabled} onClick={onClick} {...props}>
      {children}
    </button>
  );
}

function MenuContent({ children }: { children?: ReactNode }) {
  return <div role="menu">{children}</div>;
}

const MODIFIED = '2026-10-01T00:00:00.000Z';
const UPLOADING_MESSAGE = 'This file is still uploading. Try again once it finishes.';

let listedDocuments: readonly Record<string, unknown>[] = [];

interface RecordedRequest {
  readonly operation: string;
  readonly path: string;
  readonly body: unknown;
}

const mutationRequests: RecordedRequest[] = [];

function makeFetchMock() {
  return vi.fn(async () => Response.json({ ok: true }));
}

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

async function recordMutation(operation: string, request: Request): Promise<{ path?: string }> {
  const text = await request.text();
  const url = new URL(request.url);
  const body = text === '' ? Object.fromEntries(url.searchParams) : JSON.parse(text);
  mutationRequests.push({ operation, path: url.pathname, body });
  return body;
}

function idInRoute(request: Request): string {
  return issued(new URL(request.url).pathname.split('/').at(-1));
}

let served: LocalEndpointStandIn;

function serveCloudBrain(): void {
  const endpoint = createLocalEndpointStandIn();
  served = endpoint;
  installClients(
    createDesktopClients({
      cloudServer: issued(parseCloudServer('https://cloud.example')),
      ...endpoint.inputs,
    }),
  );
  const listing = async (request: Request) => {
    const body = request.method === 'GET' ? undefined : await request.text();
    const parsed = issued(parseNamespaceRequest(request.url, { body }));
    return namespaceListingResponse(parsed, listedDocuments as never);
  };
  endpoint.answerCloud('brains.files.list', listing);
  endpoint.answerCloud('brains.folders.revisions.get', listing);
  endpoint.answerCloud('brains.folders.move', async (request) => {
    const body = await recordMutation('brains.folders.move', request);
    return fileMovedAnswer({ kind: 'folder', id: idInRoute(request) }, issued(body.path), {
      moved: [],
    });
  });
  endpoint.answerCloud('brains.assets.delete', async (request) => {
    await recordMutation('brains.assets.delete', request);
    const assetId = idInRoute(request);
    const deleted = issued(
      listedDocuments.find(
        (entry) => entry.kind === 'asset' && fixtureId('asset', String(entry.path)) === assetId,
      ),
    );
    listedDocuments = listedDocuments.filter((entry) => entry !== deleted);
    return fileDeletedAnswer({ kind: 'asset', id: assetId, path: String(deleted.path) }, null);
  });
  endpoint.answerCloud('brains.documents.duplicate', async (request) => {
    await recordMutation('brains.documents.duplicate', request);
    return fileDuplicatedAnswer('document', 'README copy.md');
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

const successNotices = vi.fn<(notice: Notice) => void>();
const errorNotices = vi.fn<(notice: Notice) => void>();
const infoNotices = vi.fn<(notice: Notice) => void>();
vi.doMock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,

      show: (notice: Notice) => {
        if (notice.tone === 'success')
          successNotices({
            ...notice,
            title: renderedMessageText(notice.title),
            description: renderedMessageText(notice.description),
          });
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
      openTabs: [],
      providerPool: null,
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
vi.doMock('@/components/ui/dialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/dialog')>();
  return { ...actual, Dialog: PassThrough };
});
vi.doMock('@/components/ui/base-dropdown-menu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/base-dropdown-menu')>();
  return {
    ...actual,
    DropdownMenu: PassThrough,
    DropdownMenuCheckboxItem: MenuItem,
    DropdownMenuContent: MenuContent,
    DropdownMenuItem: MenuItem,
    DropdownMenuSeparator: () => <hr />,
    DropdownMenuSub: PassThrough,
    DropdownMenuSubContent: MenuContent,
    DropdownMenuSubTrigger: MenuItem,
    DropdownMenuTrigger: PassThrough,
  };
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
vi.doMock('@/components/NewItemDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/NewItemDialog')>();
  return { ...actual, NewItemDialog: () => null };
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
const { DESKTOP_CLOUD_BRAIN_ID, installDesktopCloudHost: installHost } = await import(
  '@/lib/desktop-cloud-host.test-helper'
);
const installDesktopCloudHost = (options: Parameters<typeof installHost>[0]) =>
  installHost({ ...options, endpoint: served });
const { emitDocumentsChanged } = await import('@/lib/documents-events');

const {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} = await import('@/lib/file-ops-capability-store');
const { resetArrivingAssetLinks } = await import('@/lib/arriving-asset-links');

const { syncedFolderActive } = await import('@/lib/synced-folder');

type DesktopCloudHost = ReturnType<typeof installDesktopCloudHost>;
type DesktopCloudHostOptions = Parameters<typeof installDesktopCloudHost>[0];

function shadowRow(path: string): HTMLElement | null {
  return (
    document
      .querySelector('ok-file-tree')
      ?.shadowRoot?.querySelector<HTMLElement>(`[data-item-path="${path}"]`) ?? null
  );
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

function shownName(treePath: string): string {
  return treePath.replace(/\p{Cf}/gu, '');
}

function rowPathsNamed(name: string): string[] {
  return [...model.items.keys()].filter((path) => shownName(path) === name);
}

function stagedRowNamed(name: string): string {
  const rows = rowPathsNamed(name).filter((path) => path !== name);
  if (rows.length !== 1) throw new Error(`expected one staged row named ${name}, got ${rows}`);
  return rows[0] ?? '';
}

const COLLABORATOR_DIAGRAM = {
  kind: 'asset',
  path: 'diagram.png',
  assetExt: 'png',
  size: 4,
  modified: MODIFIED,
} as const;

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
  renderWithPersonalSettings(<FileTree />);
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
  serveCloudBrain();
});

afterEach(() => {
  cleanup();
  host?.uninstall();
  host = null;
  window.history.replaceState(null, '', '/');
  __resetFileOpsCapabilityStoreForTests();
  resetArrivingAssetLinks();
  consoleWarnSpy.mockRestore();
});

const README = {
  kind: 'document',
  docName: 'README.md',
  docExt: '.md',
  size: 1,
  modified: MODIFIED,
};
const GUIDE = {
  kind: 'document',
  docName: 'guide.mdx',
  docExt: '.mdx',
  size: 1,
  modified: MODIFIED,
};

describe('FileTree rows for Desktop drops the listing does not know yet', () => {
  test('a file waiting for a connection shows a waiting mark in its folder', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.seed([status('assets/shot.png', { kind: 'waiting-for-connection' })]);

    await renderTreeWith('assets/shot.png');

    await waitFor(() => expect(markOf('assets/shot.png')).toBe('gray'));
    expect(shadowRow('assets/shot.png')?.getAttribute('data-ok-upload-state')).toBe(
      'waiting-for-connection',
    );
    expect(shadowRow('logo.png')).not.toBeNull();
    expect(markOf('logo.png')).toBeUndefined();
  });

  test('a pending file paused because the cloud does not serve the /v1 uploads family explains that the cloud needs an update', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.seed([status('shot.png', { kind: 'leg-paused', cause: 'cloud-outdated' })]);

    await renderTreeWith('logo.png');

    await waitFor(() => expect(markOf('shot.png')).toBe('gray'));
    expect(shadowRow('shot.png')?.getAttribute('aria-description')).toBe(
      'The cloud needs an update first.',
    );
    expect(shadowRow('shot.png')?.getAttribute('data-ok-upload-state')).toBe('cloud-outdated');
  });

  test('a held staged file beside a teammate’s file of its name is announced by the file’s own name and its state', async () => {
    listedDocuments = [...listedDocuments, COLLABORATOR_DIAGRAM];
    host = installDesktopCloudHost({ bound: false });
    host.seed([staged('diagram.png', { kind: 'held', reason: 'name-refused' })]);
    await renderTreeWith('diagram.png');
    await waitFor(() => expect(rowPathsNamed('diagram.png')).toHaveLength(2));
    const own = stagedRowNamed('diagram.png');

    await waitFor(() =>
      expect(treeItemNamed("diagram.png, Couldn't sync diagram.png")).toBe(shadowRow(own)),
    );
    expect(treeItemNamed('diagram.png')).toBe(shadowRow('diagram.png'));
  });

  test('a row whose upload finishes is announced by its name alone again', async () => {
    listedDocuments = [
      ...listedDocuments,
      { kind: 'asset', path: 'draft.pdf', assetExt: 'pdf', state: 'uploading', modified: MODIFIED },
    ];
    host = installDesktopCloudHost({ bound: true });
    await renderTreeWith('draft.pdf');
    await waitFor(() => expect(treeItemNamed('draft.pdf, Uploading')).toBe(shadowRow('draft.pdf')));

    listedDocuments = listedDocuments.map((entry) =>
      entry.path === 'draft.pdf' ? { ...entry, state: undefined } : entry,
    );
    act(() => emitDocumentsChanged(['files'], { dirs: [''] }));

    await waitFor(() => expect(treeItemNamed('draft.pdf')).toBe(shadowRow('draft.pdf')));
    expect(treeItemNamed('draft.pdf, Uploading')).toBeNull();
    expect(shadowRow('draft.pdf')?.hasAttribute('aria-labelledby')).toBe(false);
  });

  test('a listed row changes its explanation when the daemon holds the file later', async () => {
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
    await renderTreeWith('draft.pdf');
    await waitFor(() => expect(markOf('draft.pdf')).toBe('red'));
    expect(treeItemNamed("draft.pdf, Couldn't finish uploading draft.pdf")).toBe(
      shadowRow('draft.pdf'),
    );
    await waitFor(() => expect(host?.statusListenerCount()).toBe(1));

    act(() =>
      host?.emit({
        kind: 'status',
        root: 'folder',
        relPath: 'draft.pdf',
        status: { kind: 'held', reason: 'name-refused' },
      }),
    );

    await waitFor(() =>
      expect(shadowRow('draft.pdf')?.getAttribute('data-ok-upload-state')).toBe('failed'),
    );
    expect(markOf('draft.pdf')).toBe('red');
    expect(treeItemNamed("draft.pdf, Couldn't sync draft.pdf")).toBe(shadowRow('draft.pdf'));
  });

  test('the row clears once the listing shows the file at its own path', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.seed([status('shot.png', { kind: 'waiting-for-connection' })]);
    await renderTreeWith('shot.png');
    await waitFor(() => expect(markOf('shot.png')).toBe('gray'));

    listedDocuments = [
      ...listedDocuments,
      { kind: 'asset', path: 'shot.png', assetExt: 'png', state: 'uploading', modified: MODIFIED },
    ];
    act(() => emitDocumentsChanged(['files'], { dirs: [''] }));

    await waitFor(() => expect(markOf('shot.png')).toBe('spinner'));
    expect([...model.items.keys()].filter((path) => path === 'shot.png')).toHaveLength(1);
  });

  test('the row under the local name clears once the listing shows the reserved name', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.seed([
      {
        kind: 'created',
        root: 'folder',
        relPath: 'image.png',
        reservedPath: 'pasted-20261005-120000.png',
        uploadId: 'upload-1',
        deduped: false,
      },
    ]);
    await renderTreeWith('image.png');
    await waitFor(() => expect(markOf('image.png')).toBe('spinner'));

    listedDocuments = [
      ...listedDocuments,
      {
        kind: 'asset',
        path: 'pasted-20261005-120000.png',
        assetExt: 'png',
        state: 'uploading',
        modified: MODIFIED,
      },
    ];
    act(() => emitDocumentsChanged(['files'], { dirs: [''] }));

    await waitFor(() => expect(shadowRow('pasted-20261005-120000.png')).not.toBeNull());
    expect(shadowRow('image.png')).toBeNull();
    expect(markOf('pasted-20261005-120000.png')).toBe('spinner');
  });

  test.each([
    ['settled', { kind: 'settled', relPath: 'shot.png', finalPath: 'shot.png' }],
    [
      'answered as a copy of bytes the cloud already holds',
      {
        kind: 'created',
        relPath: 'shot.png',
        root: 'folder',
        reservedPath: 'shot.png',
        uploadId: null,
        deduped: true,
      },
    ],
  ] as const satisfies readonly (readonly [string, CloudAssetStatusEvent])[])(
    'a file whose upload %s loses its mark but keeps its row until a fresh listing shows it',
    async (_label, settle) => {
      host = installDesktopCloudHost({ bound: true });
      host.seed([status('shot.png', { kind: 'retrying' })]);
      await renderTreeWith('shot.png');

      act(() => host?.emit(settle));

      await waitFor(() => expect(markOf('shot.png')).toBeUndefined());
      expect(shadowRow('shot.png')).not.toBeNull();
      expect(shadowRow('logo.png')).not.toBeNull();
    },
  );

  test('a listed file the daemon does not know offers none of the daemon actions', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.seed([status('shot.png', { kind: 'waiting-for-connection' })]);
    await renderTreeWith('logo.png');

    act(() => contextMenu.open({ kind: 'file', path: 'logo.png' }));

    expect(await screen.findByRole('menuitem', { name: 'Delete' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Remove' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Reveal in Finder' })).toBeNull();
  });

  test('a file whose create already landed stays refused for rename and move once the listing shows it under its reserved name', async () => {
    listedDocuments = [
      ...listedDocuments,
      { kind: 'asset', path: 'pasted-20261005-120000.png', assetExt: 'png', modified: MODIFIED },
    ];
    host = installDesktopCloudHost({ bound: false });
    host.seed([
      {
        kind: 'created',
        relPath: 'image.png',
        root: 'staging',
        reservedPath: 'pasted-20261005-120000.png',
        uploadId: 'upload-1',
        deduped: false,
      },
    ]);
    await renderTreeWith('pasted-20261005-120000.png');

    act(() =>
      commitInlineRename({
        sourcePath: 'pasted-20261005-120000.png',
        destinationPath: 'renamed.png',
      }),
    );
    await waitFor(() =>
      expect(errorNotices).toHaveBeenCalledWith(
        expect.objectContaining({ title: UPLOADING_MESSAGE }),
      ),
    );
    errorNotices.mockClear();
    capturedOptions?.dragAndDrop?.onDropComplete?.({
      draggedPaths: ['pasted-20261005-120000.png'],
      target: { kind: 'directory', directoryPath: 'assets/', flattenedSegmentPath: null },
    });

    await waitFor(() =>
      expect(errorNotices).toHaveBeenCalledWith(
        expect.objectContaining({ title: UPLOADING_MESSAGE }),
      ),
    );
    expect(mutationRequests).toEqual([]);
  });

  test('a listed file the cloud still shows as uploading is refused for delete though this window never staged it', async () => {
    listedDocuments = [
      ...listedDocuments,
      {
        kind: 'asset',
        path: 'theirs.png',
        assetExt: 'png',
        state: 'uploading',
        modified: MODIFIED,
      },
    ];
    host = installDesktopCloudHost({ bound: false });
    await renderTreeWith('theirs.png');
    model.selectedPaths = ['theirs.png'];

    fireEvent.keyDown(screen.getByTestId('fake-pierre-tree'), { key: 'Delete' });

    await waitFor(() =>
      expect(errorNotices).toHaveBeenCalledWith(
        expect.objectContaining({ title: UPLOADING_MESSAGE }),
      ),
    );
    expect(screen.queryByRole('button', { name: 'Confirm delete' })).toBeNull();
    expect(mutationRequests).toEqual([]);
  });

  test('a listed file that finished uploading can be deleted as usual', async () => {
    host = installDesktopCloudHost({ bound: false });
    await renderTreeWith('logo.png');
    model.selectedPaths = ['logo.png'];

    fireEvent.keyDown(screen.getByTestId('fake-pierre-tree'), { key: 'Delete' });

    expect(await screen.findByRole('button', { name: 'Confirm delete' })).toBeTruthy();
    expect(errorNotices).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: UPLOADING_MESSAGE }),
    );
  });

  test('renaming a folder that holds a pending file is not refused', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.seed([status('assets/shot.png', { kind: 'waiting-for-connection' })]);
    await renderTreeWith('assets/');

    act(() => {
      capturedOptions?.renaming?.onRename?.({
        sourcePath: 'assets/',
        destinationPath: 'media/',
        isFolder: true,
      });
    });

    await waitFor(() =>
      expect(mutationRequests.map(({ operation, path }) => ({ operation, path }))).toEqual([
        {
          operation: 'brains.folders.move',
          path: `/v1/brains/${DESKTOP_CLOUD_BRAIN_ID}/folders/${fixtureId('folder', 'assets')}/move`,
        },
      ]),
    );
    expect(errorNotices).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: UPLOADING_MESSAGE }),
    );
  });

  test('deleting a listed file keeps the pending rows beside it', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.seed([status('shot.png', { kind: 'waiting-for-connection' })]);
    await renderTreeWith('shot.png');

    act(() => contextMenu.open({ kind: 'file', path: 'logo.png' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm delete' }));

    await waitFor(() => expect(shadowRow('logo.png')).toBeNull());
    expect(mutationRequests).toEqual([
      {
        operation: 'brains.assets.delete',
        path: `/v1/brains/${DESKTOP_CLOUD_BRAIN_ID}/assets/${fixtureId('asset', 'logo.png')}`,
        body: {},
      },
    ]);
    expect(shadowRow('shot.png')).not.toBeNull();
    expect(markOf('shot.png')).toBe('gray');
  });

  test('duplicating a page keeps the pending rows beside it', async () => {
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, duplicate: true }, true);
    listedDocuments = [
      ...listedDocuments,
      { kind: 'document', docName: 'README.md', docExt: '.md', size: 1, modified: MODIFIED },
    ];
    host = installDesktopCloudHost({ bound: true });
    host.seed([status('shot.png', { kind: 'waiting-for-connection' })]);
    await renderTreeWith('shot.png');

    act(() => contextMenu.open({ kind: 'file', path: 'README.md' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Duplicate' }));

    await waitFor(() => expect(shadowRow('README copy.md')).not.toBeNull());
    expect(shadowRow('shot.png')).not.toBeNull();
    expect(markOf('shot.png')).toBe('gray');
  });

  test('a held staged file sharing its name with a teammate’s finished file shows as its own row, and the teammate’s row stays as it is', async () => {
    listedDocuments = [...listedDocuments, COLLABORATOR_DIAGRAM];
    host = installDesktopCloudHost({ bound: false });
    host.seed([staged('diagram.png', { kind: 'held', reason: 'name-refused' })]);
    await renderTreeWith('diagram.png');

    await waitFor(() => expect(rowPathsNamed('diagram.png')).toHaveLength(2));
    const own = stagedRowNamed('diagram.png');
    await waitFor(() => expect(markOf(own)).toBe('red'));
    expect(shadowRow(own)?.getAttribute('data-ok-upload-state')).toBe('failed');
    expect(markOf('diagram.png')).toBeUndefined();
    expect(shadowRow('diagram.png')?.hasAttribute('data-ok-upload-state')).toBe(false);

    act(() => contextMenu.open({ kind: 'file', path: own }));
    expect(await screen.findByRole('menuitem', { name: 'Try again' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Reveal in Finder' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Delete' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }));
    await waitFor(() => expect(host?.removes).toEqual(['diagram.png']));

    act(() => contextMenu.open({ kind: 'file', path: 'diagram.png' }));
    expect(await screen.findByRole('menuitem', { name: 'Delete' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Try again' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Remove' })).toBeNull();
  });

  test('the teammate’s file keeps its own operations while a staged file of that name is held, and the staged row stays refused', async () => {
    listedDocuments = [...listedDocuments, COLLABORATOR_DIAGRAM];
    host = installDesktopCloudHost({ bound: false });
    host.seed([staged('diagram.png', { kind: 'waiting-for-connection' })]);
    await renderTreeWith('diagram.png');
    await waitFor(() => expect(rowPathsNamed('diagram.png')).toHaveLength(2));
    const own = stagedRowNamed('diagram.png');

    act(() => commitInlineRename({ sourcePath: own, destinationPath: 'renamed.png' }));
    await waitFor(() =>
      expect(errorNotices).toHaveBeenCalledWith(
        expect.objectContaining({ title: UPLOADING_MESSAGE }),
      ),
    );
    expect(mutationRequests).toEqual([]);
    errorNotices.mockClear();

    model.selectedPaths = ['diagram.png'];
    fireEvent.keyDown(screen.getByTestId('fake-pierre-tree'), { key: 'Delete' });
    expect(await screen.findByRole('button', { name: 'Confirm delete' })).toBeTruthy();
    expect(errorNotices).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: UPLOADING_MESSAGE }),
    );
  });

  test('copying the path of a staged file’s own row copies the file’s name', async () => {
    const copied: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => void copied.push(text) },
    });
    try {
      listedDocuments = [...listedDocuments, COLLABORATOR_DIAGRAM];
      host = installDesktopCloudHost({ bound: false });
      host.seed([staged('diagram.png', { kind: 'held', reason: 'name-refused' })]);
      await renderTreeWith('diagram.png');
      await waitFor(() => expect(rowPathsNamed('diagram.png')).toHaveLength(2));

      act(() => contextMenu.open({ kind: 'file', path: stagedRowNamed('diagram.png') }));
      const copyRelativePath = await screen.findByRole('menuitem', { name: 'Copy relative path' });
      expect(screen.queryByRole('menuitem', { name: 'Copy link' })).toBeNull();
      expect(screen.queryByRole('menuitem', { name: 'Open in new tab' })).toBeNull();
      fireEvent.click(copyRelativePath);

      await waitFor(() => expect(copied).toEqual(['diagram.png']));
    } finally {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  test('a staged file the cloud reserved under another name leaves the teammate’s file of its local name alone', async () => {
    listedDocuments = [...listedDocuments, COLLABORATOR_DIAGRAM];
    host = installDesktopCloudHost({ bound: false });
    host.seed([
      {
        kind: 'created',
        relPath: 'diagram.png',
        root: 'staging',
        reservedPath: 'diagram-1.png',
        uploadId: 'upload-1',
        deduped: false,
      },
    ]);
    await renderTreeWith('diagram.png');

    await waitFor(() => expect(rowPathsNamed('diagram.png')).toHaveLength(2));
    await waitFor(() => expect(markOf(stagedRowNamed('diagram.png'))).toBe('spinner'));
    expect(markOf('diagram.png')).toBeUndefined();

    listedDocuments = [
      ...listedDocuments,
      { ...COLLABORATOR_DIAGRAM, path: 'diagram-1.png', state: 'uploading' },
    ];
    act(() => emitDocumentsChanged(['files'], { dirs: [''] }));

    await waitFor(() => expect(markOf('diagram-1.png')).toBe('spinner'));
    expect(rowPathsNamed('diagram.png')).toEqual(['diagram.png']);
    expect(markOf('diagram.png')).toBeUndefined();
  });

  test('a staged file whose own upload the cloud lists at its name keeps a single row', async () => {
    listedDocuments = [...listedDocuments, { ...COLLABORATOR_DIAGRAM, state: 'uploading' }];
    host = installDesktopCloudHost({ bound: false });
    host.seed([staged('diagram.png', { kind: 'retrying' })]);
    await renderTreeWith('diagram.png');

    await waitFor(() => expect(markOf('diagram.png')).toBe('spinner'));
    expect(rowPathsNamed('diagram.png')).toEqual(['diagram.png']);
  });

  test('files dropped on the tree show as uploading rows before the daemon reports them, and keep the row until it does', async () => {
    host = installDesktopCloudHost({ bound: true });
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: true }, true);
    await renderTreeWith('logo.png');
    await waitFor(() => expect(host?.statusListenerCount()).toBe(1));
    const dropped = new DataTransfer();
    dropped.items.add(new File(['a'], 'shot-a.png', { type: 'image/png' }));
    dropped.items.add(new File(['b'], 'shot-b.png', { type: 'image/png' }));

    act(() => {
      shadowRow('logo.png')?.dispatchEvent(
        new DragEvent('drop', {
          bubbles: true,
          cancelable: true,
          composed: true,
          dataTransfer: dropped,
        }),
      );
    });

    await waitFor(() => expect(markOf('shot-a.png')).toBe('spinner'));
    expect(markOf('shot-b.png')).toBe('spinner');
    await waitFor(() =>
      expect(successNotices).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Added 2 files', description: expect.any(String) }),
      ),
    );
    expect(host?.writes).toHaveLength(2);
    expect(markOf('shot-a.png')).toBe('spinner');
    expect(markOf('shot-b.png')).toBe('spinner');

    act(() => {
      host?.emit({
        kind: 'created',
        relPath: 'shot-a.png',
        root: 'folder',
        reservedPath: 'shot-a.png',
        uploadId: 'upload-a',
        deduped: false,
      });
      host?.emit({ kind: 'removed', relPath: 'shot-b.png' });
    });

    await waitFor(() => expect(shadowRow('shot-b.png')).toBeNull());
    expect(markOf('shot-a.png')).toBe('spinner');
    expect(rowPathsNamed('shot-a.png')).toEqual(['shot-a.png']);
  });

  test('a dropped file the Desktop writes as a page leaves no uploading row behind', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.answer({ ok: true, path: 'notes.md', deduped: false, page: true });
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: true }, true);
    await renderTreeWith('logo.png');
    const dropped = new DataTransfer();
    dropped.items.add(new File(['# Notes'], 'notes.md', { type: 'text/markdown' }));

    act(() => {
      shadowRow('logo.png')?.dispatchEvent(
        new DragEvent('drop', {
          bubbles: true,
          cancelable: true,
          composed: true,
          dataTransfer: dropped,
        }),
      );
    });

    await waitFor(() =>
      expect(successNotices).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Added one file', description: expect.any(String) }),
      ),
    );
    await waitFor(() => expect(shadowRow('notes.md')).toBeNull());
  });
});

describe('FileTree row Reveal in a cloud window whose folder sync is on and its sync agent running', () => {
  test('a document row offers Reveal in Finder and reveals the document by its name', async () => {
    listedDocuments = [...listedDocuments, README];
    host = installDesktopCloudHost({ bound: true, agent: 'running', platform: 'darwin' });
    await renderTreeWith('README.md');

    act(() => contextMenu.open({ kind: 'file', path: 'README.md' }));
    const reveal = await screen.findByRole('menuitem', { name: 'Reveal in Finder' });
    expect(host.syncedReveals).toEqual([]);

    fireEvent.click(reveal);

    await waitFor(() =>
      expect(host?.syncedReveals).toEqual([{ kind: 'document', docName: 'README.md' }]),
    );
    expect(contextMenu.item).toBeNull();
    expect(host.reveals).toEqual([]);
  });

  test.for<[string, ContextItem, CloudSyncedItem]>([
    ['a folder', { kind: 'directory', path: 'assets/' }, { kind: 'folder', relPath: 'assets' }],
    ['an asset', { kind: 'file', path: 'logo.png' }, { kind: 'asset', relPath: 'logo.png' }],
    [
      'an .mdx document',
      { kind: 'file', path: 'guide.mdx' },
      { kind: 'document', docName: 'guide.mdx' },
    ],
  ])('%s row reveals its synced copy by its cloud identity', async ([, row, item]) => {
    listedDocuments = [...listedDocuments, GUIDE];
    host = installDesktopCloudHost({ bound: true, agent: 'running', platform: 'darwin' });
    await renderTreeWith(row.path);

    act(() => contextMenu.open(row));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Reveal in Finder' }));

    await waitFor(() => expect(host?.syncedReveals).toEqual([item]));
  });

  test.for<[OkDesktopBridge['platform'], string]>([
    ['win32', 'Reveal in File Explorer'],
    ['linux', 'Open containing folder'],
  ])('on %s the row entry reads %s', async ([platform, label]) => {
    host = installDesktopCloudHost({ bound: true, agent: 'running', platform });
    await renderTreeWith('logo.png');

    act(() => contextMenu.open({ kind: 'file', path: 'logo.png' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: label }));

    await waitFor(() =>
      expect(host?.syncedReveals).toEqual([{ kind: 'asset', relPath: 'logo.png' }]),
    );
  });

  test('an item the sync agent has not put in the folder shows the short message and opens nothing', async () => {
    host = installDesktopCloudHost({ bound: true, agent: 'running', platform: 'darwin' });
    host.answerSyncedReveal({ ok: false, reason: 'not-in-folder' });
    await renderTreeWith('logo.png');

    act(() => contextMenu.open({ kind: 'file', path: 'logo.png' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Reveal in Finder' }));

    await waitFor(() =>
      expect(infoNotices).toHaveBeenCalledWith(
        expect.objectContaining({ title: "This item isn't on this computer yet" }),
      ),
    );
    expect(host.reveals).toEqual([]);
    expect(errorNotices).not.toHaveBeenCalled();
  });

  test('an open menu drops the entry when the sync agent stops or folder sync is turned off, and regains it when both hold again', async () => {
    host = installDesktopCloudHost({ bound: true, agent: 'running', platform: 'darwin' });
    await renderTreeWith('logo.png');
    act(() => contextMenu.open({ kind: 'file', path: 'logo.png' }));
    expect(await screen.findByRole('menuitem', { name: 'Reveal in Finder' })).toBeTruthy();

    act(() => host?.setAgent('could-not-start'));
    await waitFor(() =>
      expect(screen.queryByRole('menuitem', { name: 'Reveal in Finder' })).toBeNull(),
    );
    expect(screen.getByRole('menuitem', { name: 'Copy relative path' })).toBeTruthy();

    act(() => host?.setAgent('running'));
    expect(await screen.findByRole('menuitem', { name: 'Reveal in Finder' })).toBeTruthy();

    act(() => host?.setBound(false));
    await waitFor(() =>
      expect(screen.queryByRole('menuitem', { name: 'Reveal in Finder' })).toBeNull(),
    );
    expect(screen.getByRole('menuitem', { name: 'Copy relative path' })).toBeTruthy();
    expect(host.syncedReveals).toEqual([]);
  });

  test.for<[string, DesktopCloudHostOptions, (cloud: DesktopCloudHost) => void]>([
    [
      'folder sync is off',
      { bound: false, agent: 'running', platform: 'darwin' },
      (cloud) => cloud.setBound(true),
    ],
    [
      'the sync agent is not running',
      { bound: true, agent: 'could-not-start', platform: 'darwin' },
      (cloud) => cloud.setAgent('running'),
    ],
  ])('while %s a row offers no Reveal until sync is on and running', async ([, options, start]) => {
    host = installDesktopCloudHost(options);
    await renderTreeWith('logo.png');
    act(() => contextMenu.open({ kind: 'file', path: 'logo.png' }));

    expect(await screen.findByRole('menuitem', { name: 'Copy relative path' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Reveal in Finder' })).toBeNull();

    act(() => start(host as DesktopCloudHost));
    expect(await screen.findByRole('menuitem', { name: 'Reveal in Finder' })).toBeTruthy();
  });

  test('a row menu offers neither Full path nor Open in default app', async () => {
    host = installDesktopCloudHost({ bound: true, agent: 'running', platform: 'darwin' });
    await renderTreeWith('logo.png');
    act(() => contextMenu.open({ kind: 'file', path: 'logo.png' }));

    expect(await screen.findByRole('menuitem', { name: 'Reveal in Finder' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Copy relative path' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Copy link' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Full path' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Open in default app' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Open in new tab' })).toBeNull();
  });

  test('the rows stay the same while sync turns off, back on, and the agent stops', async () => {
    listedDocuments = [...listedDocuments, README, GUIDE];
    host = installDesktopCloudHost({ bound: true, agent: 'running', platform: 'darwin' });
    host.seed([status('shot.png', { kind: 'waiting-for-connection' })]);
    await renderTreeWith('shot.png');
    const rows = () => [...model.items.keys()];
    await waitFor(() => expect(rows()).toContain('guide.mdx'));
    const shown = rows();
    expect(shown).toEqual(expect.arrayContaining(['assets/', 'logo.png', 'README.md', 'shot.png']));

    act(() => host?.setBound(false));
    await waitFor(() => expect(syncedFolderActive()).toBe(false));
    expect(rows()).toEqual(shown);

    act(() => host?.setBound(true));
    await waitFor(() => expect(syncedFolderActive()).toBe(true));
    expect(rows()).toEqual(shown);

    act(() => host?.setAgent('could-not-start'));
    await waitFor(() => expect(syncedFolderActive()).toBe(false));
    expect(rows()).toEqual(shown);
  });
});

describe('FileTree upload rows in a cloud window whose folder sync is on and its sync agent running', () => {
  function revealEntries(): HTMLElement[] {
    return screen.queryAllByRole('menuitem', { name: /^(Reveal in Finder|Show in folder)$/ });
  }

  test('a held staged row offers no reveal entry, while the teammate’s finished file of that name reveals its synced copy', async () => {
    listedDocuments = [...listedDocuments, COLLABORATOR_DIAGRAM];
    host = installDesktopCloudHost({ bound: true, agent: 'running', platform: 'darwin' });
    host.seed([staged('diagram.png', { kind: 'held', reason: 'name-refused' })]);
    await renderTreeWith('diagram.png');
    await waitFor(() => expect(rowPathsNamed('diagram.png')).toHaveLength(2));
    const own = stagedRowNamed('diagram.png');

    act(() => contextMenu.open({ kind: 'file', path: 'diagram.png' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Reveal in Finder' }));
    await waitFor(() =>
      expect(host?.syncedReveals).toEqual([{ kind: 'asset', relPath: 'diagram.png' }]),
    );

    act(() => contextMenu.open({ kind: 'file', path: own }));
    expect(await screen.findByRole('menuitem', { name: 'Try again' })).toBeTruthy();
    expect(revealEntries()).toEqual([]);
  });
});

expectPageListDoublesToConform('useOptionalPageList', 'usePageList');

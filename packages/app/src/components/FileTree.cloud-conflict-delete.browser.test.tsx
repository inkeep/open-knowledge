import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import type {
  CloudFolderState,
  CloudFolderStateEvent,
  CloudFolderStuckDoc,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, cleanup, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import {
  type CloudOperation,
  createLocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { sentFileChange } from '@/lib/keyed-file-change.test-helper';
import { toast } from '@/lib/toast';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import {
  fixtureId,
  namespaceListingResponse,
  parseNamespaceRequest,
} from './file-tree-namespace.test-helper';
import type { FileEntry } from './file-tree-utils';
import type { ResolvedNavigationTarget } from './navigation-targets';

function PassThrough({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

function MenuItem({
  children,
  disabled,
  onClick,
  variant: _variant,
  ...props
}: {
  children?: ReactNode;
  disabled?: boolean;
  onClick?: () => void;
  [key: string]: unknown;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={() => onClick?.()}
      {...props}
    >
      {children}
    </button>
  );
}

function MenuContent({ children }: { children?: ReactNode }) {
  return <div role="menu">{children}</div>;
}

const BRAIN_ID = '88888888-8888-4888-8888-888888888888';
const CLOUD_SERVER = 'https://cloud.example';
const BRAIN_URL = cloudBrainBaseUrl(CLOUD_SERVER, BRAIN_ID);

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const FIRST_LISTING_TIMEOUT_MS = 10_000;

const DOCUMENTS: FileEntry[] = [
  { kind: 'folder', path: 'notes', size: 0, modified: '2026-11-04T00:00:00.000Z' },
  {
    kind: 'document',
    documentPath: 'notes/source.md',
    docExt: '.md',
    size: 1,
    modified: '2026-11-04T00:00:00.000Z',
  },
  {
    kind: 'document',
    documentPath: 'notes/other.md',
    docExt: '.md',
    size: 1,
    modified: '2026-11-04T00:00:00.000Z',
  },
];

const DOCUMENT_PATHS = DOCUMENTS.flatMap((entry) =>
  entry.kind === 'document' ? [entry.documentPath] : [],
);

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

function showTreeRenameInput(path: string) {
  const shadow = document.querySelector('ok-file-tree')?.shadowRoot;
  if (!shadow) return;
  shadow.querySelector('[data-item-rename-input]')?.closest('[data-item-path]')?.remove();
  const row = document.createElement('div');
  row.dataset.itemPath = path;
  const input = document.createElement('input');
  input.setAttribute('data-item-rename-input', '');
  row.append(input);
  shadow.append(row);
}

function mountTreeElement(host: HTMLDivElement | null) {
  if (host === null || host.querySelector('ok-file-tree') !== null) return;
  const tree = document.createElement('ok-file-tree');
  tree.attachShadow({ mode: 'open' });
  host.append(tree);
}

class StubModel {
  focusedPath: string | null = null;
  selectedPaths: string[] = [];
  items = new Map<string, StubItem>();
  startRenaming = vi.fn((path: string) => showTreeRenameInput(path));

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
  }

  subscribe() {
    return () => {};
  }

  onMutation() {
    return () => {};
  }

  isSearchOpen() {
    return false;
  }

  add(path: string) {
    this.items.set(path, new StubItem(path, path.endsWith('/')));
  }

  scrollToPath() {}
  move() {}
  remove(path: string) {
    this.items.delete(path);
  }
}

interface RecordedRequest {
  readonly method: string;
  readonly route: string;
  readonly body: unknown;
}

const model = new StubModel();
const menuItem = { kind: 'file' as const, path: 'notes/source.md' };
let deleteConfirmation: { onDelete?: () => void | Promise<void> } | null = null;
let requests: RecordedRequest[] = [];

function deleteRequests(): RecordedRequest[] {
  return requests.filter(
    (request) => request.method === 'DELETE' && /^documents\/[^/]+$/.test(request.route),
  );
}

function answer(input: RequestInfo | URL, init?: RequestInit): Response {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  const route = brainApiRoute(input) ?? url;
  const body = typeof init?.body === 'string' ? sentFileChange(init.body) : null;
  requests.push({ method, route, body });
  const listing = parseNamespaceRequest(url, init);
  if (listing) return namespaceListingResponse(listing, listingOf(DOCUMENTS).entries);
  const deletedId = /^documents\/([^/]+)$/.exec(route)?.[1];
  if (deletedId !== undefined && method === 'DELETE') {
    const id = decodeURIComponent(deletedId);
    const path = DOCUMENT_PATHS.find((candidate) => fixtureId('document', candidate) === id);
    if (path === undefined) throw new Error(`Unexpected delete of ${id}`);
    return Response.json({ document: documentItem(path, { id }), trashEntry: null });
  }
  return Response.json({});
}

const CLOUD_OPERATIONS_THE_TREE_SENDS: readonly CloudOperation[] = [
  'brains.files.list',
  'brains.folders.revisions.get',
  'brains.documents.delete',
];

function installDesktopClients(): void {
  const endpoint = createLocalEndpointStandIn();
  for (const operation of CLOUD_OPERATIONS_THE_TREE_SENDS) {
    endpoint.answerCloud(operation, async (request) => {
      const body = await request.text();
      return answer(request.url, {
        method: request.method,
        ...(body === '' ? {} : { body }),
      });
    });
  }
  installClients(
    createDesktopClients({
      cloudServer: issued(parseCloudServer(CLOUD_SERVER)),
      ...endpoint.inputs,
    }),
  );
}

function stuckConflict(path: string): CloudFolderStuckDoc {
  return {
    incidentId: `incident-${path}`,
    documentPath: path,
    relPath: path,
    reason: 'conflict',
    owner: 'user',
    shape: 'both-modified',
    detail: null,
    attempts: 0,
    since: 1_700_000_000_000,
    nextRetryAt: null,
  };
}

function folderState(stuck: readonly CloudFolderStuckDoc[]): CloudFolderState {
  return {
    projectUrl: BRAIN_URL,
    folder: '/Users/ada/Cloud notes',
    phase: 'needs-attention',
    pauseReason: null,
    progress: null,
    pending: 0,
    stuck,
    reachable: true,
    unseen: 0,
    activity: [],
    lastError: null,
    lastSyncedAt: null,
    updatedAt: 1_700_000_000_000,
  };
}

function installCloudWindow(state: CloudFolderState): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      platform: 'darwin',
      config: {},
      cloud: {
        getFolderState: async () => state,
        onFolderState: (_listener: (event: CloudFolderStateEvent) => void) => () => {},
      },
    },
  });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer(CLOUD_SERVER)), accountId: 'usr_ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Cloud notes',
  });
}

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    useDocumentContext: () => ({
      activePath: 'notes/source.md',
      activeTarget: { kind: 'doc', target: 'notes/source.md', documentPath: 'notes/source.md' },
      closeTabs: () => {},
      closeDocument: () => {},
      isNewTabActive: false,
      openTarget: () => {},
      prewarm: () => {},
      reconcileLocalRemoval: async () => {},
      reconcileLocalRename: async () => {},
      setSkillsSidebar: () => {},
      poolEntries: [],
    }),
  };
});
vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    usePageList: () => pageListDouble(),
  };
});
vi.doMock('./FileSidebarProvider', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    useFileSidebar: () => ({ notifySidebarFileSelected: () => {} }),
  };
});
vi.doMock('@/hooks/use-folder-config', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    useFolderConfig: () => ({
      state: { status: 'ready', data: { folder: { templates_available: [] } } },
      refresh: () => {},
    }),
  };
});
vi.doMock('./handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    useInstalledAgents: () => ({ states: {} }),
  };
});
vi.doMock('./handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    buildFolderHandoffInput: () => null,
    buildHandoffInput: () => null,
    useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true }) }),
  };
});
vi.doMock('./handoff/OpenInAgentContextSubmenu', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    OpenInAgentContextSubmenu: () => null,
  };
});
vi.doMock('./sidebar-hover-prewarm', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    cancelHoverPrewarm: () => {},
    scheduleHoverPrewarm: () => {},
  };
});
vi.doMock('@/components/ui/base-dropdown-menu', async (importOriginal) => {
  const actual = await importOriginal<object>();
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
vi.doMock('@/components/DeleteConfirmationDialog', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    DeleteConfirmationDialog: (props: { onDelete?: () => void | Promise<void> }) => {
      deleteConfirmation = props;
      return null;
    },
  };
});
vi.doMock('@/components/NewItemDialog', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    NewItemDialog: () => null,
  };
});
vi.doMock('@/components/use-selection-mirror', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    asDirectoryHandle: (item: StubItem | null) => (item?.isDirectory() ? item : null),
    useSelectionMirror: () => {},
  };
});
vi.doMock('@pierre/trees', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    FILE_TREE_TAG_NAME: 'ok-file-tree',
    themeToTreeStyles: () => ({}),
  };
});
vi.doMock('@pierre/trees/react', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    useFileTree: () => ({ model }),
    FileTree: ({
      renderContextMenu,
    }: {
      renderContextMenu?: (item: typeof menuItem, context: { close: () => void }) => ReactNode;
    }) => (
      <div role="tree">
        <div ref={mountTreeElement} />
        {renderContextMenu?.(menuItem, { close: () => {} })}
      </div>
    ),
  };
});

const { FileTree } = await import('./FileTree');
const { ConflictsProvider } = await import('@/hooks/use-conflicts');
const { _resetCloudFolderState, cloudFolderStateIsRead } = await import('@/lib/cloud-folder-state');
const { emitFileTreeMenuActionDelete } = await import('@/lib/file-tree-menu-action-events');

async function renderTreeWithConflicts() {
  renderWithPersonalSettings(
    <ConflictsProvider>
      <FileTree />
      <BaseToaster />
    </ConflictsProvider>,
  );
  await waitFor(() => expect(model.getItem('notes/source.md')).not.toBeNull(), {
    timeout: FIRST_LISTING_TIMEOUT_MS,
  });
  await waitFor(() => expect(cloudFolderStateIsRead(BRAIN_URL)).toBe(true), {
    timeout: FIRST_LISTING_TIMEOUT_MS,
  });
  await act(async () => {});
}

async function deleteThroughTheMenu(path: string) {
  act(() =>
    emitFileTreeMenuActionDelete({
      kind: 'doc',
      target: path,
      documentPath: path,
    } satisfies ResolvedNavigationTarget),
  );
  await waitFor(() => expect(deleteConfirmation?.onDelete).toBeDefined());
  await act(async () => {
    await deleteConfirmation?.onDelete?.();
  });
}

beforeEach(() => {
  deleteConfirmation = null;
  requests = [];
  _resetCloudFolderState();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => answer(input, init)),
  );
  installDesktopClients();
  installCloudWindow(folderState([stuckConflict('notes/source.md')]));
});

afterEach(() => {
  toast.clearAll();
  cleanup();
  _resetCloudFolderState();
  switchBrainScope({ brainPath: null });
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('deleting from the file tree of a cloud folder with a conflict', () => {
  test('a page in conflict is refused before any delete request', async () => {
    await renderTreeWithConflicts();

    await deleteThroughTheMenu('notes/source.md');

    await waitFor(() => expect(shownNotices()).toHaveLength(1));
    expect(shownNotices()).toEqual([
      {
        type: 'error',
        title: 'Cannot delete files with unresolved conflicts',
        description: 'Resolve the conflict on notes/source.md first.',
      },
    ]);
    expect(deleteRequests()).toEqual([]);

    act(() => switchBrainScope({ brainPath: '/next/brain' }));
    expect(shownNotices()).toEqual([]);
  });

  test('a page without a conflict is still deleted while another page is in conflict', async () => {
    await renderTreeWithConflicts();

    await deleteThroughTheMenu('notes/other.md');

    await waitFor(() => expect(deleteRequests()).toHaveLength(1));
    expect(deleteRequests()[0]?.route).toBe(`documents/${fixtureId('document', 'notes/other.md')}`);
    expect(shownNotices().filter((notice) => notice.type === 'error')).toEqual([]);
  });
});

expectPageListDoublesToConform('usePageList');

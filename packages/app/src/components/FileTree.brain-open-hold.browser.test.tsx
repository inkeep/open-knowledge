import { parseCloudServer, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { BRAIN_OPEN, type BrainOpenState, setBrainOpenState } from '@/lib/brain-open-store';
import { switchBrainScope } from '@/lib/brain-scope';
import { __resetContentTrashForTests, setDeleteUndo } from '@/lib/content-trash';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { toast } from '@/lib/toast';
import { brainApiRoute, publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import {
  fileDeletedAnswer,
  fixtureId,
  fixtureLookupAnswer,
  fixtureTrashEntry,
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

const API_ORIGIN = 'http://127.0.0.1:47310';
const CONTENT_DIR = '/Users/ada/notes';
const LOCAL_BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const BRAIN_READ_ROUTE = `/v1/brains/${LOCAL_BRAIN_ID}`;
const FIRST_LISTING_TIMEOUT_MS = 10_000;
const FAILED_OPEN: BrainOpenState = {
  phase: 'failed',
  failures: [{ file: 'notes.md', mismatch: 'stored-copy' }],
  failureCount: 1,
};
const EDITING_OFF = "This brain couldn't finish opening, so editing is off.";
const SOURCE_ID = fixtureId('document', 'notes/source.md');
const SOURCE_ROUTE = `documents/${SOURCE_ID}`;
const SOURCE_MOVE_ROUTE = `${SOURCE_ROUTE}/move`;

const DOCUMENTS: FileEntry[] = [
  { kind: 'folder', path: 'notes', size: 0, modified: '2026-11-07T00:00:00.000Z' },
  {
    kind: 'document',
    documentPath: 'notes/source.md',
    docExt: '.md',
    size: 1,
    modified: '2026-11-07T00:00:00.000Z',
  },
  {
    kind: 'document',
    documentPath: 'notes/other.md',
    docExt: '.md',
    size: 1,
    modified: '2026-11-07T00:00:00.000Z',
  },
];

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
  startRenaming = vi.fn();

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
}

type TreeMoveTarget = { kind: 'root'; directoryPath: null; flattenedSegmentPath: null };

let model = new StubModel();
const menuItem = { kind: 'file' as const, path: 'notes/source.md' };
let treeOptions: {
  dragAndDrop: {
    onDropComplete: (event: { draggedPaths: readonly string[]; target: TreeMoveTarget }) => void;
  };
};
let requests: RecordedRequest[] = [];
let heldDeleteAnswer: Promise<Response> | null = null;
let moveAnswer: () => Response = failedOpenRefusal;

function failedOpenRefusal(): Response {
  return publicApiError(503, 'SERVICE_UNAVAILABLE', 'The project did not finish opening.', {
    reason: 'unavailable',
    type: 'urn:openknowledge:error:brain-open-failed',
  });
}

function busyRefusal(data: Record<string, unknown>): Response {
  return publicApiError(503, 'SERVICE_UNAVAILABLE', 'The project is busy.', {
    reason: 'unavailable',
    type: 'urn:openknowledge:error:brain-busy',
    ...data,
  });
}

function requestsTo(method: string, route: string): RecordedRequest[] {
  return requests.filter((request) => request.method === method && request.route === route);
}

function fileActionRequests(): RecordedRequest[] {
  return requests.filter(
    (request) =>
      (request.method === 'DELETE' && /^documents\/[^/]+$/.test(request.route)) ||
      (request.method === 'POST' && /^documents\/[^/]+\/move$/.test(request.route)),
  );
}

function sourceTrashed(): Response {
  return fileDeletedAnswer(
    { kind: 'document', id: SOURCE_ID, path: 'notes/source.md' },
    fixtureTrashEntry('document', 'notes/source.md', 'entry-1'),
  );
}

function listedAt(kind: 'document' | 'folder', path: string): boolean {
  return DOCUMENTS.some((entry) =>
    kind === 'folder'
      ? entry.kind === 'folder' && entry.path === path
      : entry.kind === 'document' && entry.documentPath === path,
  );
}

function answer(input: RequestInfo | URL, init?: RequestInit): Response | Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  const route = brainApiRoute(input) ?? new URL(url, API_ORIGIN).pathname;
  requests.push({ method, route });
  const listing = parseNamespaceRequest(url, init);
  if (listing) return namespaceListingResponse(listing, listingOf(DOCUMENTS).entries);
  if (route === BRAIN_READ_ROUTE && method === 'GET') {
    return Response.json({
      kind: 'local',
      id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
      name: 'Notes',
      folder: CONTENT_DIR,
    });
  }
  if (route === SOURCE_ROUTE && method === 'DELETE') {
    return heldDeleteAnswer ?? failedOpenRefusal();
  }
  if (/^documents\/[^/]+\/move$/.test(route) && method === 'POST') return moveAnswer();
  const lookup = fixtureLookupAnswer(url, init, listedAt);
  if (lookup) return lookup;
  if (method === 'GET') return Response.json({});
  throw new Error(`unexpected request: ${method} ${url}`);
}

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function installDesktopWindow(): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      platform: 'darwin',
      windowKind: 'main',
      config: { e2eSmoke: false, ptyAvailable: false },
    },
  });
  installClients(
    createDesktopClients({
      ...createLocalEndpointStandIn().inputs,
      cloudServer: issued(parseCloudServer('https://cloud.example')),
      fetch: (url, init) => fetch(url, init),
    }),
  );
  enterListedBrain({
    brain: { host: 'device', brainId: issued(parseDeviceBrainId(LOCAL_BRAIN_ID)) },
    server: API_ORIGIN,
    name: 'notes',
    folder: CONTENT_DIR,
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
    useFileTree: (options: typeof treeOptions) => {
      treeOptions = options;
      return { model };
    },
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
const { setBrainRuntime } = await import('@/lib/runtime-profile');
const { emitFileTreeMenuActionDelete } = await import('@/lib/file-tree-menu-action-events');

async function renderDesktopTree() {
  renderWithPersonalSettings(
    <>
      <FileTree />
      <BaseToaster />
    </>,
  );
  await waitFor(() => expect(model.getItem('notes/source.md')).not.toBeNull(), {
    timeout: FIRST_LISTING_TIMEOUT_MS,
  });
  await waitFor(() => expect(requestsTo('GET', BRAIN_READ_ROUTE)).toHaveLength(1));
}

function askToDeleteSource() {
  act(() =>
    emitFileTreeMenuActionDelete({
      kind: 'doc',
      target: 'notes/source.md',
      documentPath: 'notes/source.md',
    } satisfies ResolvedNavigationTarget),
  );
}

beforeEach(() => {
  model = new StubModel();
  requests = [];
  heldDeleteAnswer = null;
  moveAnswer = failedOpenRefusal;
  __resetContentTrashForTests();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => answer(input, init)),
  );
  installDesktopWindow();
  setBrainRuntime(true);
});

afterEach(() => {
  toast.clearAll();
  cleanup();
  act(() => setBrainOpenState(BRAIN_OPEN));
  setBrainRuntime(false);
  switchBrainScope({ brainPath: null });
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('deleting a file in the desktop app', () => {
  test("moves it to the brain's Trash through the server when the brain is open", async () => {
    setDeleteUndo(true);
    heldDeleteAnswer = Promise.resolve(sourceTrashed());
    await renderDesktopTree();

    askToDeleteSource();
    await userEvent.click(await screen.findByRole('button', { name: 'Move to Trash' }));

    await waitFor(() =>
      expect(shownNotices()).toEqual([
        { type: null, title: 'Moved source.md to the Trash', description: null },
      ]),
    );
    expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy();
    expect(fileActionRequests()).toEqual([{ method: 'DELETE', route: SOURCE_ROUTE }]);
  });

  test('while the brain opens asks the server, which puts it in the trash once the open lands', async () => {
    const heldDelete = Promise.withResolvers<Response>();
    heldDeleteAnswer = heldDelete.promise;
    act(() => setBrainOpenState({ phase: 'checking', done: 1, total: 10 }));
    await renderDesktopTree();

    askToDeleteSource();
    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(requestsTo('DELETE', SOURCE_ROUTE)).toHaveLength(1));
    expect(shownNotices()).toEqual([]);

    act(() => setBrainOpenState(BRAIN_OPEN));
    heldDelete.resolve(sourceTrashed());

    await waitFor(() =>
      expect(shownNotices()).toEqual([
        { type: null, title: 'Moved source.md to the Trash', description: null },
      ]),
    );
    expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy();
    expect(fileActionRequests()).toEqual([{ method: 'DELETE', route: SOURCE_ROUTE }]);
  });

  test('after a failed open asks the server instead, which leaves the disk alone and says editing is off', async () => {
    await renderDesktopTree();
    askToDeleteSource();
    expect(await screen.findByRole('button', { name: 'Delete' })).toBeTruthy();

    act(() => setBrainOpenState(FAILED_OPEN));
    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));

    await waitFor(() =>
      expect(shownNotices()).toEqual([{ type: 'error', title: EDITING_OFF, description: null }]),
    );
    expect(fileActionRequests()).toEqual([{ method: 'DELETE', route: SOURCE_ROUTE }]);
  });
});

describe('moving several files after a failed open', () => {
  test('says nothing was moved rather than that the outcome is unknown', async () => {
    act(() => setBrainOpenState(FAILED_OPEN));
    await renderDesktopTree();

    await act(async () => {
      treeOptions.dragAndDrop.onDropComplete({
        draggedPaths: ['notes/source.md', 'notes/other.md'],
        target: { kind: 'root', directoryPath: null, flattenedSegmentPath: null },
      });
    });

    await waitFor(() =>
      expect(shownNotices()).toEqual([
        { type: 'error', title: EDITING_OFF, description: 'Nothing was moved.' },
      ]),
    );
    expect(fileActionRequests()).toEqual([{ method: 'POST', route: SOURCE_MOVE_ROUTE }]);
  });
});

describe('moving several files refused as busy', () => {
  async function dragBothToRoot() {
    await renderDesktopTree();
    await act(async () => {
      treeOptions.dragAndDrop.onDropComplete({
        draggedPaths: ['notes/source.md', 'notes/other.md'],
        target: { kind: 'root', directoryPath: null, flattenedSegmentPath: null },
      });
    });
  }

  test('says the outcome is unknown when the refusal does not say nothing ran', async () => {
    moveAnswer = () => busyRefusal({});
    await dragBothToRoot();

    await waitFor(() =>
      expect(shownNotices()).toEqual([
        {
          type: 'error',
          title: 'The project is busy.',
          description: 'Moved 0 of 2 before the move stopped. Refresh to see where the rest are.',
        },
      ]),
    );
  });

  test('while the brain opens says nothing was moved and that editing starts soon', async () => {
    moveAnswer = () => busyRefusal({ committed: false, retryAfterSeconds: 2 });
    act(() => setBrainOpenState({ phase: 'checking', done: 1, total: 10 }));
    await dragBothToRoot();

    await waitFor(() =>
      expect(shownNotices()).toEqual([
        {
          type: 'error',
          title: 'Finishing opening. You can edit in a few seconds.',
          description: 'Nothing was moved.',
        },
      ]),
    );
    expect(fileActionRequests()).toEqual([{ method: 'POST', route: SOURCE_MOVE_ROUTE }]);
  });
});

expectPageListDoublesToConform('usePageList');

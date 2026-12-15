import { STORAGE_LIMIT_REACHED_MESSAGES } from '@inkeep/openknowledge-core/cloud-constants';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { Activity, createRef, type ReactNode, useState } from 'react';
import { afterEach, assert, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { idempotencyKeyOf } from '@/lib/keyed-file-change.test-helper';
import { toast } from '@/lib/toast';
import { serverActionRefusal } from '@/test-utils/brain-action-refusal.test-helper';
import { brainApiRoute, publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { enterCloudWebPage } from '@/test-utils/cloud-reporter.test-helper';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import type { FileTreeHandle } from './FileTree';
import {
  type FileActionFixtureRequest,
  fileDeletedAnswer,
  fileDuplicatedAnswer,
  fileMovedAnswer,
  fixtureFileItem,
  fixtureId,
  fixtureLookupAnswer,
  fixtureTrashEntry,
  namespaceListingResponse,
  parseFileActionRequest,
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

const BRAIN_ID = '0195ca00-0000-7000-8000-000000000004';
const OTHER_BRAIN_ID = '0195ca00-0000-7000-8000-000000000005';
const CHECK_FILES = 'Could not confirm the change. Check Files before trying again.';
const FIRST_LISTING_TIMEOUT_MS = 10_000;
const SOURCE_ID = fixtureId('document', 'notes/source.md');
const NOTES_ID = fixtureId('folder', 'notes');
const SOURCE_PAGE_REQUEST = { kind: 'document', id: SOURCE_ID, path: 'notes/source.md' } as const;
const NOTES_FOLDER_REQUEST = { kind: 'folder', id: NOTES_ID, path: 'notes' } as const;

function pageTrashed(): Response {
  return fileDeletedAnswer(
    SOURCE_PAGE_REQUEST,
    fixtureTrashEntry('document', 'notes/source.md', 'doc:d1:1'),
  );
}

function folderTrashed(): Response {
  return fileDeletedAnswer(
    NOTES_FOLDER_REQUEST,
    fixtureTrashEntry('folder', 'notes', 'folder:f1:1'),
    [{ kind: 'document', documentId: SOURCE_ID }],
  );
}

const DOCUMENTS: FileEntry[] = [
  { kind: 'folder', path: 'notes', size: 0, modified: '2026-05-18T00:00:00.000Z' },
  {
    kind: 'document',
    docName: 'notes/source.md',
    docExt: '.md',
    size: 1,
    modified: '2026-05-18T00:00:00.000Z',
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
  readonly body?: BodyInit | null | undefined;
}

const SENDS_OF_A_LOST_CHANGE = 4;

function lostAnswers(): Array<() => Response> {
  return Array.from({ length: SENDS_OF_A_LOST_CHANGE }, () => () => workerRefusal(504));
}

function sentWithOneKey(sent: readonly RecordedRequest[]): boolean {
  const keys = new Set(sent.map((request) => idempotencyKeyOf(request.body)));
  return keys.size === 1 && typeof [...keys][0] === 'string';
}

function sentToTheSourcePage(sent: readonly RecordedRequest[]): boolean {
  return sent.every(
    (request) =>
      request.method === 'DELETE' &&
      request.route === `documents/${SOURCE_ID}` &&
      request.body === undefined,
  );
}

type TreeMoveTarget = { kind: 'root'; directoryPath: null; flattenedSegmentPath: null };

let model = new StubModel();
let treeOptions: {
  dragAndDrop: {
    canDrag: (paths: readonly string[]) => boolean;
    onDropComplete: (event: { draggedPaths: readonly string[]; target: TreeMoveTarget }) => unknown;
  };
  renaming: {
    canRename: (item: { path: string; isFolder: boolean }) => boolean;
    onRename: (event: {
      sourcePath: string;
      destinationPath: string;
      isFolder: boolean;
    }) => unknown;
  };
};
let menuItem: { kind: 'file' | 'directory'; path: string };
let deleteConfirmation: {
  onDelete?: () => void | Promise<void>;
  customDescription?: string;
} | null = null;
let requests: RecordedRequest[] = [];
let failWritesWith: 500 | 504 = 504;
let refuseWrites: ((action: FileActionFixtureRequest | undefined) => Response) | null = null;
let createPageAnswers: Array<() => Response | Promise<Response>> = [];
let deleteAnswers: Array<(action: FileActionFixtureRequest) => Response | Promise<Response>> = [];
let restoreAnswers: Array<(entryId: string) => Response> = [];
let listingHold: Promise<void> | null = null;
let listedDocuments: FileEntry[] = DOCUMENTS;
let closeRemovedTabs: (removal: unknown) => Promise<void> = async () => {};

function workerRefusal(status: 500 | 504): Response {
  return Response.json(
    status === 504
      ? { defined: false, code: 'GATEWAY_TIMEOUT', message: 'Gateway Timeout' }
      : { defined: false, code: 'INTERNAL_SERVER_ERROR', message: 'Internal Server Error' },
    { status },
  );
}

function requestsTo(route: string): RecordedRequest[] {
  return requests.filter((request) => request.route === route);
}

function deleteRequests(): RecordedRequest[] {
  return requests.filter((request) => request.method === 'DELETE');
}

function moveRequests(): RecordedRequest[] {
  return requests.filter((request) => request.method === 'POST' && request.route.endsWith('/move'));
}

function writeRequests(): RecordedRequest[] {
  return requests.filter(
    (request) => request.method !== 'GET' && request.route !== 'folders/revisions',
  );
}

function listingRequests(): number {
  return requestsTo('files').length + requestsTo('folders/revisions').length;
}

function answer(input: RequestInfo | URL, init?: RequestInit): Response | Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  const route = brainApiRoute(input) ?? url;
  requests.push({ method, route, body: init?.body });
  const listing = parseNamespaceRequest(url, init);
  if (listing) {
    const hold = listingHold;
    return hold === null
      ? namespaceListingResponse(listing, listingOf(listedDocuments).entries)
      : hold.then(() => namespaceListingResponse(listing, listingOf(listedDocuments).entries));
  }
  if (route === 'documents' && method === 'POST') {
    const next = createPageAnswers.shift();
    if (next === undefined) throw new Error('an unexpected page create');
    return next();
  }
  const lookedUp = fixtureLookupAnswer(url, init, (kind, path) =>
    listingOf(listedDocuments).entries.some((entry) =>
      kind === 'folder'
        ? entry.kind === 'folder' && entry.path === path
        : entry.kind === 'document' && entry.docName === path,
    ),
  );
  if (lookedUp !== undefined) return lookedUp;
  const action = parseFileActionRequest(url, init);
  if (action?.action === 'delete') {
    const next = deleteAnswers.shift();
    if (next !== undefined) return next(action);
  }
  const restored = /^trash\/(.+)\/restore$/.exec(route);
  if (restored?.[1] !== undefined && method === 'POST') {
    const next = restoreAnswers.shift();
    if (next !== undefined) return next(decodeURIComponent(restored[1]));
  }
  if (method !== 'GET') return refuseWrites?.(action) ?? workerRefusal(failWritesWith);
  throw new Error(`unexpected request: ${method} ${url}`);
}

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    useDocumentContext: () => ({
      activeDocName: 'notes/source.md',
      activeTarget: { kind: 'doc', target: 'notes/source.md', docName: 'notes/source.md' },
      closeTabs: () => {},
      closeDocument: () => {},
      isNewTabActive: false,
      openTarget: () => {},
      prewarm: () => {},
      reconcileLocalRemoval: (removal: unknown) => closeRemovedTabs(removal),
      reconcileLocalRename: async () => {},
      reconcileLocalDraftDiscard: async () => {},
      reconcileLocalDraftRename: async () => {},
      setSkillsSidebar: () => {},
      openTabs: [folderTabId('notes'), folderTabId('notes/old'), assetTabId('notes/photo.png')],
      tabMountKeys: new Map([[assetTabId('notes/photo.png'), 'original-photo']]),
      providerPool: {
        localDocumentIds: async () =>
          new Map(
            ['source', 'closed', 'moved', 'reused'].map((name) => [
              `notes/${name}.md`,
              fixtureId('document', `notes/${name}.md`),
            ]),
          ),
      },
      poolEntries: [],
    }),
  };
});
vi.doMock('@/lib/documents-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/documents-fetch')>()),
  fetchDocumentListShared: async ({ fresh }: { fresh?: boolean } = {}) => {
    const listed = listingOf([
      ...(fresh
        ? []
        : [
            {
              kind: 'document',
              docId: fixtureId('document', 'notes/source.md'),
              docName: 'notes/source.md',
              path: 'notes/source.md',
            },
          ]),
      {
        kind: 'document',
        docId: fixtureId('document', 'replacement.md'),
        docName: fresh ? 'archive/reused.md' : 'notes/reused.md',
        path: fresh ? 'archive/reused.md' : 'notes/reused.md',
      },
      {
        kind: 'document',
        docId: fixtureId('document', 'notes/moved.md'),
        docName: 'elsewhere/moved.md',
        path: 'elsewhere/moved.md',
      },
    ]);
    return { listed, entries: listed.entries, request: 1 };
  },
}));
vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    usePageList: () =>
      pageListDouble({
        pageMeta: new Map([
          [
            'notes/reused.md',
            { size: 1, modified: '', docId: fixtureId('document', 'replacement.md') },
          ],
          [
            'notes/moved.md',
            { size: 1, modified: '', docId: fixtureId('document', 'notes/moved.md') },
          ],
        ]),
      }),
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
vi.doMock('@/components/DeleteConfirmationDialog', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    DeleteConfirmationDialog: (props: {
      onDelete?: () => void | Promise<void>;
      customDescription?: string;
    }) => {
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
    useFileTree: (options: typeof treeOptions) => {
      treeOptions = options;
      return { model };
    },
    FileTree: ({
      renderContextMenu,
      'data-state': state,
    }: {
      renderContextMenu?: (item: typeof menuItem, context: { close: () => void }) => ReactNode;
      'data-state'?: string;
    }) => (
      <div role="tree" data-state={state}>
        <div ref={mountTreeElement} />
        {renderContextMenu?.(menuItem, { close: () => {} })}
      </div>
    ),
  };
});

const { FileTree } = await import('./FileTree');
const {
  bindPendingBrainPrincipal,
  setBrowserBrainEntryAccess,
  setBrowserBrainId,
  setControlPlaneLinks,
} = await import('@/lib/brain-capabilities');
const { presentPendingBrain } = await import('@/lib/pending-brain-presentation');
const { discardPendingBrain, recordAcceptedBrain } = await import('@/lib/pending-brain-record');
const { createPageRequest } = await import('@/lib/create-page-request');
const { KEYED_FILE_CHANGE_TIMING } = await import('@/lib/keyed-file-change-timing');
const { getBrainScope, getBrainScopeSignal, switchBrainScope } = await import('@/lib/brain-scope');
const { setBrainRuntime } = await import('@/lib/runtime-profile');
const { emitFileTreeMenuActionDelete } = await import('@/lib/file-tree-menu-action-events');
const { subscribeToDocumentsChanged } = await import('@/lib/documents-events');
const { offlineWithoutServer } = await import('@/lib/server-reachability');
const { assetTabId, docTabId, folderTabId } = await import('@/editor/editor-tabs');
const { __resetContentTrashForTests, setDeleteUndo } = await import('@/lib/content-trash');
const { __resetDocIdentityCapabilityStoreForTests, setStoreOwnsDocIdentity } = await import(
  '@/lib/doc-identity-capability-store'
);
const {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} = await import('@/lib/file-ops-capability-store');

function recordBrainBeingSetUp(accountId: string) {
  const leaveCloudWebPage = enterCloudWebPage();
  recordAcceptedBrain(accountId, {
    brainId: BRAIN_ID,
    workspaceId: 'workspace',
    workspaceAlias: 'team',
    alias: 'drafts',
    name: 'Drafts',
    description: '',
    createdAt: Date.now(),
    audience: 'team',
  });
  onTestFinished(() => {
    discardPendingBrain(accountId, BRAIN_ID);
    leaveCloudWebPage();
  });
}

async function renderTree(toaster = <BaseToaster />) {
  renderWithPersonalSettings(
    <>
      <FileTree />
      {toaster}
    </>,
  );
  await waitFor(() => expect(model.getItem('notes/source.md')).not.toBeNull(), {
    timeout: FIRST_LISTING_TIMEOUT_MS,
  });
}

async function namePlaceholderAs(destinationPath: string, item = /new file/i) {
  await userEvent.click(await screen.findByRole('menuitem', { name: item }));
  await waitFor(() => expect(model.startRenaming).toHaveBeenCalled());
  const placeholder = model.startRenaming.mock.calls.at(-1)?.[0] as string;
  const input = document
    .querySelector('ok-file-tree')
    ?.shadowRoot?.querySelector<HTMLInputElement>('input[data-item-rename-input]');
  if (!input) throw new Error('no rename session is showing in the tree');
  expect(writeRequests()).toEqual([]);
  const isFolder = placeholder.endsWith('/');
  await act(async () => {
    fireEvent.keyDown(input, { key: 'Enter' });
    await Promise.resolve();
    treeOptions.renaming.onRename({
      sourcePath: isFolder ? placeholder.slice(0, -1) : placeholder,
      destinationPath,
      isFolder,
    });
  });
}

async function waitPastDefaultToastLifetime() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000);
  });
}

function onlyToastCanBeClosed() {
  const [notice] = document.querySelectorAll<HTMLElement>('[data-slot="notice-card"]');
  if (!notice) throw new Error('no toast is showing');
  return within(notice).queryByRole('button', { name: 'Close toast' }) !== null;
}

beforeEach(() => {
  model = new StubModel();
  menuItem = { kind: 'file', path: 'notes/source.md' };
  deleteConfirmation = null;
  requests = [];
  failWritesWith = 504;
  refuseWrites = null;
  createPageAnswers = [];
  deleteAnswers = [];
  restoreAnswers = [];
  listingHold = null;
  listedDocuments = DOCUMENTS;
  closeRemovedTabs = async () => {};
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      init?.signal?.throwIfAborted();
      return answer(input, init);
    }),
  );
  window.history.replaceState(null, '', `/projects/${BRAIN_ID}/`);
  setBrowserBrainId(BRAIN_ID);
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
  setBrainRuntime(true);
  setStoreOwnsDocIdentity(true);
  setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: false }, true);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
});

afterEach(() => {
  toast.clearAll();
  cleanup();
  vi.useRealTimers();
  window.history.replaceState(null, '', '/');
  window.location.hash = '';
  setBrowserBrainId(null);
  setBrainRuntime(false);
  __resetDocIdentityCapabilityStoreForTests();
  __resetFileOpsCapabilityStoreForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('naming a new file in the tree when Cloud cannot confirm the change', () => {
  beforeEach(() => {
    menuItem = { kind: 'directory', path: 'notes/' };
  });

  test.each([
    { name: 'a page name', typed: 'notes/plan.md' },
    { name: 'a text file name', typed: 'notes/plan.py' },
  ])(
    'to $name sends the create again with its key, then says it may already be created, leaves the message up and reads the files again',
    async ({ typed }) => {
      createPageAnswers = lostAnswers();
      await renderTree();
      const listingsBefore = listingRequests();

      await namePlaceholderAs(typed);
      await waitFor(() => expect(shownNotices()).toHaveLength(1));
      await waitPastDefaultToastLifetime();

      expect(shownNotices()).toEqual([
        {
          type: 'error',
          title: 'Your page may already be created. Check Files before trying again.',
          description: null,
        },
      ]);
      expect(onlyToastCanBeClosed()).toBe(true);
      expect(writeRequests().map((request) => `${request.method} ${request.route}`)).toEqual(
        Array.from({ length: SENDS_OF_A_LOST_CHANGE }, () => 'POST documents'),
      );
      expect(sentWithOneKey(writeRequests())).toBe(true);
      expect(listingRequests()).toBeGreaterThan(listingsBefore);
    },
  );

  test('to a text file name just before the window shows another brain sends that brain no delete of the new file', async () => {
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    const namedCreate = Promise.withResolvers<Response>();
    createPageAnswers.push(() => namedCreate.promise);
    await renderTree();

    await namePlaceholderAs('notes/plan.py');
    await waitFor(() =>
      expect(requestsTo('documents').filter((request) => request.method === 'POST')).toHaveLength(
        1,
      ),
    );
    expect(screen.getByRole('tree').getAttribute('data-state')).toBe('busy');
    act(() => switchBrainScope({ brainPath: `/projects/${OTHER_BRAIN_ID}` }));
    setBrowserBrainId(OTHER_BRAIN_ID);
    const sentBeforeChange = requests.length;
    await act(async () => {
      namedCreate.resolve(Response.json({ docName: 'notes/plan.py' }, { status: 201 }));
      await namedCreate.promise;
    });

    await waitFor(() => expect(screen.getByRole('tree').getAttribute('data-state')).toBe('idle'));
    expect(requests.slice(sentBeforeChange).filter((request) => request.method !== 'GET')).toEqual(
      [],
    );
    expect(shownNotices()).toEqual([]);
  });

  test('a refusal that arrives after the tree was hidden and shown again reopens the name field', async () => {
    const answer = Promise.withResolvers<Response>();
    createPageAnswers = [() => answer.promise];
    let showTree: (mode: 'visible' | 'hidden') => void = () => {};
    function TreeInActivity() {
      const [mode, setMode] = useState<'visible' | 'hidden'>('visible');
      showTree = setMode;
      return (
        <Activity mode={mode}>
          <FileTree />
        </Activity>
      );
    }
    renderWithPersonalSettings(
      <>
        <TreeInActivity />
        <BaseToaster />
      </>,
    );
    await waitFor(() => expect(model.getItem('notes/source.md')).not.toBeNull(), {
      timeout: FIRST_LISTING_TIMEOUT_MS,
    });

    await namePlaceholderAs('notes/plan.md');
    await waitFor(() => expect(writeRequests()).toHaveLength(1));
    act(() => showTree('hidden'));
    act(() => showTree('visible'));
    await act(async () => {
      answer.resolve(workerRefusal(500));
      await answer.promise;
    });

    await waitFor(() => expect(shownNotices()).toHaveLength(1));
    await waitFor(() =>
      expect(model.startRenaming.mock.calls.map(([path]) => path)).toEqual([
        'notes/Untitled.md',
        'notes/plan.md',
      ]),
    );
  });

  test('to a name the server refuses outright reopens the name field on that name and says why', async () => {
    createPageAnswers = [() => workerRefusal(500)];
    await renderTree();

    await namePlaceholderAs('notes/plan.md');
    await waitFor(() => expect(shownNotices()).toHaveLength(1));

    expect(shownNotices()).toEqual([
      { type: 'error', title: 'Internal Server Error', description: null },
    ]);
    expect(model.startRenaming.mock.calls.map(([path]) => path)).toEqual([
      'notes/Untitled.md',
      'notes/plan.md',
    ]);
    expect(writeRequests().map((request) => `${request.method} ${request.route}`)).toEqual([
      'POST documents',
    ]);
  });
});

describe('renaming a page in the tree to a name that is not a page name', () => {
  async function renameSourceTo(destinationPath: string) {
    await act(async () => {
      treeOptions.renaming.onRename({
        sourcePath: 'notes/source.md',
        destinationPath,
        isFolder: false,
      });
    });
  }

  test('to a text document name moves the page by its ID, which turns it into that text document', async () => {
    refuseWrites = (action) =>
      action?.action === 'move' ? fileMovedAnswer(action, 'notes/source.py') : workerRefusal(500);
    await renderTree();

    await renameSourceTo('notes/source.py');
    await waitFor(() => expect(moveRequests()).toHaveLength(1));
    await waitPastDefaultToastLifetime();

    expect(moveRequests().map((request) => request.route)).toEqual([`documents/${SOURCE_ID}/move`]);
    expect(JSON.parse(String(moveRequests()[0]?.body))).toMatchObject({ path: 'notes/source.py' });
    expect(requestsTo('documents/lookup')).toEqual([]);
    expect(shownNotices()).toEqual([]);
  });

  test('to a stored file name is refused with the reason, and nothing is sent', async () => {
    await renderTree();

    await renameSourceTo('notes/source.png');
    await waitFor(() => expect(shownNotices()).toHaveLength(1));

    expect(writeRequests()).toEqual([]);
    expect(shownNotices()).toEqual([
      {
        type: 'error',
        title:
          'notes/source.md is a page, so it can’t be renamed to notes/source.png, which would make it a stored file. Nothing was renamed. Choose a name with a page extension, or with a code, config, text or diagram extension to turn it into a text document.',
        description: null,
      },
    ]);
  });
});

describe('dragging a listed page', () => {
  test('moves it by the ID its row was listed with, without looking up what holds its name now', async () => {
    refuseWrites = (action) =>
      action?.action === 'move' ? fileMovedAnswer(action, 'source.md') : workerRefusal(500);
    await renderTree();

    await act(async () => {
      treeOptions.dragAndDrop.onDropComplete({
        draggedPaths: ['notes/source.md'],
        target: { kind: 'root', directoryPath: null, flattenedSegmentPath: null },
      });
    });
    await waitFor(() => expect(moveRequests()).toHaveLength(1));

    expect(moveRequests().map((request) => request.route)).toEqual([`documents/${SOURCE_ID}/move`]);
    expect(requestsTo('documents/lookup')).toEqual([]);
  });
});

describe('a link row in the tree', () => {
  test('can be neither renamed in place nor dragged, while the folder beside it can', async () => {
    listedDocuments = [
      ...DOCUMENTS,
      {
        kind: 'folder',
        path: 'linked',
        size: 0,
        modified: '2026-05-18T00:00:00.000Z',
        isSymlink: true,
        targetPath: 'notes',
      },
    ];
    await renderTree();
    await waitFor(() => expect(treeOptions.dragAndDrop.canDrag(['linked/'])).toBe(false));

    expect(treeOptions.renaming.canRename({ path: 'notes', isFolder: true })).toBe(true);
    expect(treeOptions.dragAndDrop.canDrag(['notes/'])).toBe(true);
    expect(treeOptions.renaming.canRename({ path: 'linked', isFolder: true })).toBe(false);
    expect(treeOptions.dragAndDrop.canDrag(['notes/', 'linked/'])).toBe(false);
  });
});

describe('creating in the tree when Cloud cannot confirm the change', () => {
  beforeEach(() => {
    menuItem = { kind: 'directory', path: 'notes/' };
    createPageAnswers = lostAnswers();
  });

  test.each([
    {
      item: /new file/i,
      copy: 'Your page may already be created. Check Files before trying again.',
    },
    {
      item: /new folder/i,
      copy: 'Your folder may already be created. Check Files before trying again.',
    },
  ])(
    '($item) once named sends it again with its key, then says it may already be created and leaves the message up',
    async ({ item, copy }) => {
      await renderTree();

      await namePlaceholderAs('notes/plan', item);
      await waitFor(() => expect(shownNotices()).toHaveLength(1));
      await waitPastDefaultToastLifetime();

      expect(writeRequests()).toHaveLength(SENDS_OF_A_LOST_CHANGE);
      expect(sentWithOneKey(writeRequests())).toBe(true);
      expect(shownNotices()).toEqual([{ type: 'error', title: copy, description: null }]);
      expect(onlyToastCanBeClosed()).toBe(true);
    },
  );
});

describe('a file action whose first answer is lost', () => {
  test('is sent again with the same key and settles on that answer without saying it could not confirm', async () => {
    let sent = 0;
    refuseWrites = () => {
      sent += 1;
      return sent === 1
        ? workerRefusal(504)
        : fileDuplicatedAnswer('document', 'notes/source copy.md');
    };
    await renderTree();

    await userEvent.click(await screen.findByRole('menuitem', { name: /duplicate/i }));
    await waitFor(() => expect(writeRequests()).toHaveLength(2));
    await waitPastDefaultToastLifetime();

    expect(sentWithOneKey(writeRequests())).toBe(true);
    expect(shownNotices().filter((shown) => shown.title === CHECK_FILES)).toEqual([]);
  });

  test('a delete whose lost first try already moved the page to the Trash says to check Files, not that the page is missing', async () => {
    deleteAnswers = [
      () => workerRefusal(504),
      () => publicApiError(404, 'NOT_FOUND', 'Document not found', { resource: 'document' }),
    ];
    await renderTree();

    act(() =>
      emitFileTreeMenuActionDelete({
        kind: 'doc',
        target: 'notes/source.md',
        docName: 'notes/source.md',
      } satisfies ResolvedNavigationTarget),
    );
    await waitFor(() => expect(deleteConfirmation?.onDelete).toBeDefined());
    await act(async () => {
      await deleteConfirmation?.onDelete?.();
    });
    await waitFor(() => expect(shownNotices()).toHaveLength(1));

    expect(deleteRequests()).toHaveLength(2);
    expect(sentToTheSourcePage(deleteRequests())).toBe(true);
    expect(shownNotices()).toEqual([{ type: 'error', title: CHECK_FILES, description: null }]);
  });

  test('a rename sends nothing more once the brain is left while it waits to be sent again, and says nothing', async () => {
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    const waited = Promise.withResolvers<void>();
    vi.spyOn(KEYED_FILE_CHANGE_TIMING, 'wait').mockImplementation(async (_ms, signal) => {
      act(() => switchBrainScope({ brainPath: `/projects/${OTHER_BRAIN_ID}` }));
      waited.resolve();
      return !signal.aborted;
    });
    await renderTree();

    await act(async () => {
      treeOptions.renaming.onRename({
        sourcePath: 'notes/source.md',
        destinationPath: 'notes/renamed.md',
        isFolder: false,
      });
    });
    await waited.promise;
    await waitPastDefaultToastLifetime();

    expect(writeRequests()).toHaveLength(1);
    expect(shownNotices().filter((shown) => shown.title === CHECK_FILES)).toEqual([]);
  });
});

describe('a file action Cloud cannot confirm', () => {
  test.each([
    {
      action: 'duplicate',
      sentAsOneChange: sentWithOneKey,
      run: async () => {
        await userEvent.click(await screen.findByRole('menuitem', { name: /duplicate/i }));
      },
    },
    {
      action: 'rename',
      sentAsOneChange: sentWithOneKey,
      run: async () => {
        await act(async () => {
          treeOptions.renaming.onRename({
            sourcePath: 'notes/source.md',
            destinationPath: 'notes/renamed.md',
            isFolder: false,
          });
        });
      },
    },
    {
      action: 'move',
      sentAsOneChange: sentWithOneKey,
      run: async () => {
        await act(async () => {
          treeOptions.dragAndDrop.onDropComplete({
            draggedPaths: ['notes/source.md'],
            target: { kind: 'root', directoryPath: null, flattenedSegmentPath: null },
          });
        });
      },
    },
    {
      action: 'delete',
      sentAsOneChange: sentToTheSourcePage,
      run: async () => {
        act(() =>
          emitFileTreeMenuActionDelete({
            kind: 'doc',
            target: 'notes/source.md',
            docName: 'notes/source.md',
          } satisfies ResolvedNavigationTarget),
        );
        await waitFor(() => expect(deleteConfirmation?.onDelete).toBeDefined());
        await act(async () => {
          await deleteConfirmation?.onDelete?.();
        });
      },
    },
  ])(
    '($action) sends it again with its key, then says to check Files and leaves the message up until it is closed',
    async ({ run, sentAsOneChange }) => {
      await renderTree();

      await run();
      await waitFor(() => expect(shownNotices()).toHaveLength(1));
      await waitPastDefaultToastLifetime();

      expect(writeRequests()).toHaveLength(SENDS_OF_A_LOST_CHANGE);
      expect(sentAsOneChange(writeRequests())).toBe(true);
      expect(shownNotices()).toEqual([{ type: 'error', title: CHECK_FILES, description: null }]);
      expect(onlyToastCanBeClosed()).toBe(true);
    },
  );

  test('is told apart from a server error, whose message goes away on its own', async () => {
    failWritesWith = 500;
    await renderTree();

    await userEvent.click(await screen.findByRole('menuitem', { name: /duplicate/i }));
    await waitFor(() =>
      expect(shownNotices()).toEqual([
        { type: 'error', title: 'Internal Server Error', description: null },
      ]),
    );
    await waitPastDefaultToastLifetime();

    expect(shownNotices()).toEqual([]);
  });
});

function holdListings(): () => void {
  const gate = Promise.withResolvers<void>();
  onTestFinished(() => gate.resolve());
  listingHold = gate.promise;
  return () => {
    listingHold = null;
    gate.resolve();
  };
}

function goOffline() {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  act(() => {
    window.dispatchEvent(new Event('offline'));
  });
}

function throwOnWrites() {
  refuseWrites = () => {
    throw new TypeError('Failed to fetch');
  };
}

describe('a file action whose request gets no answer at all', () => {
  beforeEach(throwOnWrites);

  test.each([
    {
      action: 'rename',
      shownAt: 'notes/renamed.md',
      run: () =>
        treeOptions.renaming.onRename({
          sourcePath: 'notes/source.md',
          destinationPath: 'notes/renamed.md',
          isFolder: false,
        }),
    },
    {
      action: 'move',
      shownAt: 'source.md',
      run: () =>
        treeOptions.dragAndDrop.onDropComplete({
          draggedPaths: ['notes/source.md'],
          target: { kind: 'root', directoryPath: null, flattenedSegmentPath: null },
        }),
    },
  ])(
    '($action) keeps the row where it was put, says to check Files, and the files read again decide',
    async ({ shownAt, run }) => {
      await renderTree();
      const listingsBefore = listingRequests();
      const releaseListings = holdListings();

      await act(async () => {
        run();
      });
      await waitFor(() =>
        expect(shownNotices()).toEqual([{ type: 'error', title: CHECK_FILES, description: null }]),
      );
      await waitFor(() => expect(listingRequests()).toBeGreaterThan(listingsBefore));

      expect(model.getItem(shownAt)).not.toBeNull();
      expect(model.getItem('notes/source.md')).toBeNull();
      expect(onlyToastCanBeClosed()).toBe(true);

      releaseListings();

      await waitFor(() => expect(model.getItem('notes/source.md')).not.toBeNull());
      expect(model.getItem(shownAt)).toBeNull();
      expect(writeRequests()).toHaveLength(SENDS_OF_A_LOST_CHANGE);
      expect(sentWithOneKey(writeRequests())).toBe(true);
    },
  );

  test.each([
    {
      action: 'duplicate',
      sentAsOneChange: sentWithOneKey,
      run: async () => {
        await userEvent.click(await screen.findByRole('menuitem', { name: /duplicate/i }));
      },
    },
    {
      action: 'delete',
      sentAsOneChange: sentToTheSourcePage,
      run: async () => {
        act(() =>
          emitFileTreeMenuActionDelete({
            kind: 'doc',
            target: 'notes/source.md',
            docName: 'notes/source.md',
          } satisfies ResolvedNavigationTarget),
        );
        await waitFor(() => expect(deleteConfirmation?.onDelete).toBeDefined());
        await act(async () => {
          await deleteConfirmation?.onDelete?.();
        });
      },
    },
  ])(
    '($action) says to check Files and reads the files again',
    async ({ run, sentAsOneChange }) => {
      await renderTree();
      const listingsBefore = listingRequests();

      await run();
      await waitFor(() =>
        expect(shownNotices()).toEqual([{ type: 'error', title: CHECK_FILES, description: null }]),
      );
      await waitFor(() => expect(listingRequests()).toBeGreaterThan(listingsBefore));

      expect(writeRequests()).toHaveLength(SENDS_OF_A_LOST_CHANGE);
      expect(sentAsOneChange(writeRequests())).toBe(true);
      expect(onlyToastCanBeClosed()).toBe(true);
    },
  );

  test('a rename whose connection drops after it was sent keeps the row where it was put and says to check Files', async () => {
    refuseWrites = () => {
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      throw new TypeError('Failed to fetch');
    };
    await renderTree();
    holdListings();

    await act(async () => {
      treeOptions.renaming.onRename({
        sourcePath: 'notes/source.md',
        destinationPath: 'notes/renamed.md',
        isFolder: false,
      });
    });

    await waitFor(() =>
      expect(shownNotices()).toEqual([{ type: 'error', title: CHECK_FILES, description: null }]),
    );
    expect(model.getItem('notes/renamed.md')).not.toBeNull();
    expect(model.getItem('notes/source.md')).toBeNull();
  });

  const committedStorageFailure = () =>
    publicApiError(503, 'SERVICE_UNAVAILABLE', 'Storage failed', {
      reason: 'storage_error',
      committed: true,
    });

  test('a rename the server applied before failing keeps the row where it was put and says to check Files', async () => {
    refuseWrites = committedStorageFailure;
    await renderTree();
    holdListings();

    await act(async () => {
      treeOptions.renaming.onRename({
        sourcePath: 'notes/source.md',
        destinationPath: 'notes/renamed.md',
        isFolder: false,
      });
    });

    await waitFor(() =>
      expect(shownNotices()).toEqual([{ type: 'error', title: CHECK_FILES, description: null }]),
    );
    expect(model.getItem('notes/renamed.md')).not.toBeNull();
    expect(model.getItem('notes/source.md')).toBeNull();
  });

  test('a duplicate the server applied before failing keeps its placeholder until the folder is read again, and says to check Files', async () => {
    refuseWrites = committedStorageFailure;
    await renderTree();
    const releaseListings = holdListings();

    await userEvent.click(await screen.findByRole('menuitem', { name: /duplicate/i }));

    await waitFor(() =>
      expect(shownNotices()).toEqual([{ type: 'error', title: CHECK_FILES, description: null }]),
    );
    expect(model.getItem('notes/source.md (duplicating…)')).not.toBeNull();
    releaseListings();
    await waitFor(() => expect(model.getItem('notes/source.md (duplicating…)')).toBeNull());
  });

  test('a drag the server applied before failing keeps the row where it was put, says to check Files and refreshes the files', async () => {
    refuseWrites = committedStorageFailure;
    await renderTree();
    holdListings();
    const refreshed: string[][] = [];
    onTestFinished(subscribeToDocumentsChanged((channels) => refreshed.push([...channels])));

    await act(async () => {
      treeOptions.dragAndDrop.onDropComplete({
        draggedPaths: ['notes/source.md'],
        target: { kind: 'root', directoryPath: null, flattenedSegmentPath: null },
      });
    });

    await waitFor(() =>
      expect(shownNotices()).toContainEqual(expect.objectContaining({ title: CHECK_FILES })),
    );
    expect(refreshed).toContainEqual(expect.arrayContaining(['files', 'backlinks', 'graph']));
    expect(model.getItem('source.md')).not.toBeNull();
    expect(model.getItem('notes/source.md')).toBeNull();
  });

  test('a drag of two rows whose first move gets no answer says nothing was moved and refreshes the files, backlinks and graph', async () => {
    listedDocuments = [
      ...DOCUMENTS,
      {
        kind: 'document',
        docName: 'notes/other.md',
        docExt: '.md',
        size: 1,
        modified: '2026-05-18T00:00:00.000Z',
      },
    ];
    await renderTree();
    await waitFor(() => expect(model.getItem('notes/other.md')).not.toBeNull());
    holdListings();
    const refreshed: string[][] = [];
    onTestFinished(subscribeToDocumentsChanged((channels) => refreshed.push([...channels])));

    await act(async () => {
      treeOptions.dragAndDrop.onDropComplete({
        draggedPaths: ['notes/source.md', 'notes/other.md'],
        target: { kind: 'root', directoryPath: null, flattenedSegmentPath: null },
      });
    });

    await waitFor(() =>
      expect(shownNotices()).toContainEqual({
        type: 'error',
        title: CHECK_FILES,
        description:
          'Nothing was moved, and one could not be confirmed. The rest stayed where they were.',
      }),
    );
    expect(writeRequests()).toHaveLength(SENDS_OF_A_LOST_CHANGE);
    expect(refreshed).toContainEqual(expect.arrayContaining(['files', 'backlinks', 'graph']));
  });

  test('a drag of three rows whose second move gets no answer keeps the second where it was put and the third where it was', async () => {
    listedDocuments = [
      ...DOCUMENTS,
      {
        kind: 'document',
        docName: 'notes/other.md',
        docExt: '.md',
        size: 1,
        modified: '2026-05-18T00:00:00.000Z',
      },
      {
        kind: 'document',
        docName: 'notes/third.md',
        docExt: '.md',
        size: 1,
        modified: '2026-05-18T00:00:00.000Z',
      },
    ];
    let answered = 0;
    refuseWrites = (action) => {
      answered += 1;
      if (answered > 1 || action === undefined) throw new TypeError('Failed to fetch');
      return fileMovedAnswer(action, 'source.md');
    };
    await renderTree();
    await waitFor(() => expect(model.getItem('notes/third.md')).not.toBeNull());
    const releaseListings = holdListings();

    await act(async () => {
      treeOptions.dragAndDrop.onDropComplete({
        draggedPaths: ['notes/source.md', 'notes/other.md', 'notes/third.md'],
        target: { kind: 'root', directoryPath: null, flattenedSegmentPath: null },
      });
    });

    await waitFor(() =>
      expect(shownNotices()).toContainEqual({
        type: 'error',
        title: CHECK_FILES,
        description:
          'Moved 1 of 3. One more could not be confirmed, and the rest stayed where they were.',
      }),
    );
    expect(writeRequests()).toHaveLength(1 + SENDS_OF_A_LOST_CHANGE);
    expect(model.getItem('other.md')).not.toBeNull();
    expect(model.getItem('notes/other.md')).toBeNull();
    expect(model.getItem('notes/third.md')).not.toBeNull();
    expect(model.getItem('third.md')).toBeNull();
    releaseListings();
  });

  test('says the browser is offline, not that it could not confirm, when the browser reports no connection', async () => {
    await renderTree();
    goOffline();
    expect(offlineWithoutServer()).toBe(true);

    await userEvent.click(await screen.findByRole('menuitem', { name: /duplicate/i }));

    await waitFor(() => expect(shownNotices()).toHaveLength(1));
    expect(shownNotices()[0]?.title).toBe('Could not duplicate item');
  });
});

describe('a new file Cloud refuses because the workspace is out of storage for documents', () => {
  const WORKSPACE_ID = '7d3c2a10-5b1e-4f2a-9c8d-0e1f2a3b4c5d';

  beforeEach(() => {
    menuItem = { kind: 'directory', path: 'notes/' };
    createPageAnswers = [
      () =>
        publicApiError(
          507,
          'INSUFFICIENT_STORAGE',
          STORAGE_LIMIT_REACHED_MESSAGES.documentStorage,
          {
            type: 'urn:openknowledge:error:storage-limit-reached',
            reason: 'storage_limit_reached',
          },
        ),
    ];
    setControlPlaneLinks({
      workspaceId: WORKSPACE_ID,
      signOutUrl: '/auth/sign-out',
      loginUrl: '/login',
    });
  });

  afterEach(() => {
    setControlPlaneLinks(null);
  });

  test('shows a notice that says the workspace is out of storage and to delete documents or upgrade, with See storage', async () => {
    await renderTree(<BaseToaster />);

    await namePlaceholderAs('notes/plan.md');

    await waitFor(() =>
      expect(shownNotices()).toEqual([
        {
          type: 'error',
          title: 'This workspace is out of storage',
          description:
            "New documents can't be added until there's room for them. Delete documents you no longer need, or upgrade the workspace plan.",
        },
      ]),
    );
    const notice = screen.getByRole('dialog', { name: 'This workspace is out of storage' });
    expect(within(notice).getByRole('link', { name: 'See storage' })).toBeVisible();
    expect(writeRequests()).toHaveLength(1);
    expect(model.startRenaming.mock.calls.map(([path]) => path)).toEqual([
      'notes/Untitled.md',
      'notes/plan.md',
    ]);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});

describe.each(['rename', 'drop'])('completed %s link repair results', (action) => {
  const skippedPage = 'old-brain-referrer.md';
  const repairHeading = 'Move completed. Some links need repair.';

  function startMove() {
    const operation =
      action === 'rename'
        ? treeOptions.renaming.onRename({
            sourcePath: 'notes/source.md',
            destinationPath: 'notes/renamed.md',
            isFolder: false,
          })
        : treeOptions.dragAndDrop.onDropComplete({
            draggedPaths: ['notes/source.md'],
            target: { kind: 'root', directoryPath: null, flattenedSegmentPath: null },
          });
    assert(operation instanceof Promise);
    return operation;
  }

  function holdCompletedResult(signal: AbortSignal) {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const abort = () => {
      release.resolve();
      entered.reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    onTestFinished(() => {
      release.resolve();
      signal.removeEventListener('abort', abort);
    });
    const responseJson = Response.json;
    vi.spyOn(Response, 'json').mockImplementation((data, init) => {
      const response = responseJson(data, init);
      if (typeof data === 'object' && data !== null && 'skippedDocs' in data) {
        const readJson = response.json.bind(response);
        vi.spyOn(response, 'json').mockImplementation(async () => {
          const body: unknown = await readJson();
          entered.resolve();
          await release.promise;
          return body;
        });
      }
      return response;
    });
    return { entered: entered.promise, release: () => release.resolve() };
  }

  function movedWithSkippedLinks(reason: string) {
    return (request: FileActionFixtureRequest | undefined) => {
      if (request === undefined) throw new Error('a write that is not a file action');
      return fileMovedAnswer(request, action === 'rename' ? 'notes/renamed.md' : 'source.md', {
        links: {
          rewritten: [],
          skipped: [{ document: fixtureFileItem('document', skippedPage), reason }],
          incomplete: null,
        },
      });
    };
  }

  beforeEach(() => {
    refuseWrites = movedWithSkippedLinks('rewrite_failed');
  });

  test('shows repair details when the completed result arrives in the same brain', async ({
    signal,
  }) => {
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    await renderTree();
    const held = holdCompletedResult(signal);
    const operation = startMove();
    try {
      await held.entered;
      expect(requestsTo(`documents/${SOURCE_ID}/move`)).toHaveLength(1);
      expect(screen.queryByText(skippedPage)).toBeNull();
      await act(async () => {
        held.release();
        await operation;
      });
      expect(screen.getByText(skippedPage)).toBeVisible();
      expect(screen.getByRole('region', { name: repairHeading })).toBeVisible();
    } finally {
      held.release();
      await operation;
    }
  });

  test('shows repair details for a result an earlier server spelled rewrite-failed', async () => {
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    refuseWrites = movedWithSkippedLinks('rewrite-failed');
    await renderTree();
    await act(async () => {
      await startMove();
    });

    expect(screen.getByText(skippedPage)).toBeVisible();
    expect(screen.getByRole('region', { name: repairHeading })).toBeVisible();
  });

  test('does not publish old repair details after switching brains during result delivery', async ({
    signal,
  }) => {
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    await renderTree();
    const held = holdCompletedResult(signal);
    const oldSignal = getBrainScopeSignal();
    const operation = startMove();
    try {
      await held.entered;
      expect(requestsTo(`documents/${SOURCE_ID}/move`)).toHaveLength(1);
      expect(oldSignal.aborted).toBe(false);
      act(() => switchBrainScope({ brainPath: '/projects/0195ca00-0000-7000-8000-000000000005' }));
      expect(oldSignal.aborted).toBe(true);
      await act(async () => {
        held.release();
        await operation;
      });
      expect(screen.queryByText(skippedPage)).toBeNull();
      expect(screen.queryByRole('region', { name: repairHeading })).toBeNull();
      expect(screen.queryByRole('status')).toBeNull();
    } finally {
      held.release();
      await operation;
    }
  });
});

describe('a file action Cloud refuses for the person’s access', () => {
  test.each([
    {
      access: 'a viewer',
      denied: { permission: 'can_edit' },
      copy: 'You can view this brain but not change it. Ask a brain Owner or Editor for edit access.',
    },
    {
      access: 'a read-only workspace',
      denied: { permission: 'can_edit', reasons: ['workspace_read_only'] },
      copy: 'This workspace is read-only until a workspace owner subscribes.',
    },
    {
      access: 'a viewer in a read-only workspace, whom the role also blocks',
      denied: { permission: 'can_edit', reasons: ['insufficient_role', 'workspace_read_only'] },
      copy: 'You can view this brain but not change it. Ask a brain Owner or Editor for edit access.',
    },
  ] as const)('($access) says why in plain words', async ({ denied, copy }) => {
    refuseWrites = () => serverActionRefusal('permission', denied);
    await renderTree();

    await userEvent.click(await screen.findByRole('menuitem', { name: /duplicate/i }));
    await waitFor(() => expect(shownNotices()).toHaveLength(1));

    expect(writeRequests()).toHaveLength(1);
    expect(shownNotices()).toEqual([{ type: 'error', title: copy, description: null }]);
  });
});

describe('deleting on Cloud, which keeps every delete in the trash', () => {
  function restoredAt(path: string, kind: 'document' | 'folder') {
    return (entryId: string) =>
      Response.json({
        entry: {
          id: entryId,
          kind,
          path,
          deletedAt: new Date(1).toISOString(),
          createdAt: new Date(1).toISOString(),
          expiresAt: new Date(86_400_001).toISOString(),
          bytes: 1,
          fileCount: 1,
        },
        restoredPath: path,
        filesMissing: false,
      });
  }

  async function deleteSource() {
    act(() =>
      emitFileTreeMenuActionDelete({
        kind: 'doc',
        target: 'notes/source.md',
        docName: 'notes/source.md',
      } satisfies ResolvedNavigationTarget),
    );
    await waitFor(() => expect(deleteConfirmation?.onDelete).toBeDefined());
  }

  beforeEach(() => {
    setDeleteUndo(true);
    deleteAnswers = [pageTrashed];
  });

  afterEach(() => {
    __resetContentTrashForTests();
  });

  test('a move to the Trash the server finished keeps the row away even when the work after it fails', async () => {
    closeRemovedTabs = async () => {
      throw new Error('tabs could not close');
    };
    await renderTree();
    await deleteSource();
    holdListings();

    await act(async () => {
      await deleteConfirmation?.onDelete?.();
    });

    await waitFor(() => expect(writeRequests()).toHaveLength(1));
    await waitFor(() =>
      expect(shownNotices().map((shown) => shown.title)).toContain('Moved source.md to the Trash'),
    );
    expect(model.getItem('notes/source.md')).toBeNull();
    expect(shownNotices().map((shown) => shown.title)).not.toContain('Couldn’t move to the Trash');
  });

  function holdTrashOfSource(): () => void {
    const answered = Promise.withResolvers<Response>();
    onTestFinished(() => answered.resolve(pageTrashed()));
    deleteAnswers = [() => answered.promise];
    return () => answered.resolve(pageTrashed());
  }

  async function confirmDeleteOf(target: ResolvedNavigationTarget) {
    deleteConfirmation = null;
    act(() => emitFileTreeMenuActionDelete(target));
    await waitFor(() => expect(deleteConfirmation?.onDelete).toBeDefined());
    act(() => {
      void deleteConfirmation?.onDelete?.();
    });
  }

  const SOURCE_PAGE = {
    kind: 'doc',
    target: 'notes/source.md',
    docName: 'notes/source.md',
  } satisfies ResolvedNavigationTarget;

  async function settleTimers() {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
  }

  test('duplicating the folder that holds a page still moving to the Trash waits until that delete is done', async () => {
    menuItem = { kind: 'directory', path: 'notes/' };
    const release = holdTrashOfSource();
    refuseWrites = () => workerRefusal(500);
    await renderTree();
    await confirmDeleteOf(SOURCE_PAGE);
    await waitFor(() => expect(requestsTo(`documents/${SOURCE_ID}`)).toHaveLength(1));

    await userEvent.click(await screen.findByRole('menuitem', { name: /duplicate/i }));
    await settleTimers();

    expect(requestsTo(`folders/${NOTES_ID}/duplicate`)).toHaveLength(0);
    expect(model.getItem('notes/source.md')).toBeNull();

    release();

    await waitFor(() => expect(requestsTo(`folders/${NOTES_ID}/duplicate`)).toHaveLength(1));
  });

  test('naming a new page after a page still moving to the Trash keeps the new row in the tree', async () => {
    menuItem = { kind: 'directory', path: 'notes/' };
    const release = holdTrashOfSource();
    createPageAnswers = [() => Response.json({ docName: 'notes/source.md' }, { status: 201 })];
    await renderTree();
    await confirmDeleteOf(SOURCE_PAGE);
    await waitFor(() => expect(requestsTo(`documents/${SOURCE_ID}`)).toHaveLength(1));

    await userEvent.click(await screen.findByRole('menuitem', { name: /new file/i }));
    await waitFor(() => expect(model.startRenaming).toHaveBeenCalled());
    const placeholder = model.startRenaming.mock.calls.at(-1)?.[0] as string;
    await act(async () => {
      treeOptions.renaming.onRename({
        sourcePath: placeholder,
        destinationPath: 'notes/source.md',
        isFolder: false,
      });
    });
    await settleTimers();

    expect(model.getItem('notes/source.md')).not.toBeNull();

    release();

    await waitFor(() =>
      expect(requestsTo('documents').filter((request) => request.method === 'POST')).toHaveLength(
        1,
      ),
    );
  });

  test('moving a folder to the Trash closes the tabs of the folders and files inside it once the server answers', async () => {
    listedDocuments = [
      ...DOCUMENTS,
      { kind: 'folder', path: 'notes/old', size: 0, modified: '2026-05-18T00:00:00.000Z' },
      {
        kind: 'asset',
        path: 'notes/photo.png',
        assetExt: 'png',
        mediaKind: 'image',
        size: 1,
        modified: '2026-05-18T00:00:00.000Z',
      },
    ];
    deleteAnswers = [folderTrashed];
    const removals: unknown[] = [];
    closeRemovedTabs = async (removal) => {
      removals.push(removal);
    };
    await renderTree();
    await waitFor(() => expect(model.getItem('notes/photo.png')).not.toBeNull());
    expect(model.getItem('notes/old/')).not.toBeNull();

    await confirmDeleteOf({ kind: 'folder', target: 'notes', folderPath: 'notes' });

    await waitFor(() => expect(removals).toHaveLength(1));
    expect(removals[0]).toEqual(
      expect.objectContaining({
        tabMountKeys: new Map([[assetTabId('notes/photo.png'), 'original-photo']]),
        tabIdsToClose: expect.arrayContaining([
          folderTabId('notes'),
          folderTabId('notes/old'),
          assetTabId('notes/photo.png'),
          docTabId('notes/source.md'),
          docTabId('notes/closed.md'),
        ]),
        docNamesToClear: ['notes/source.md', 'notes/closed.md'],
      }),
    );
  });

  test('moving the folder to the Trash while a page inside it is still moving there sends the folder only once that delete is done', async () => {
    const release = holdTrashOfSource();
    deleteAnswers.push(folderTrashed);
    await renderTree();
    await confirmDeleteOf(SOURCE_PAGE);
    await waitFor(() => expect(deleteRequests()).toHaveLength(1));

    await confirmDeleteOf({ kind: 'folder', target: 'notes', folderPath: 'notes' });
    await settleTimers();

    expect(deleteRequests()).toHaveLength(1);

    release();

    await waitFor(() => expect(deleteRequests()).toHaveLength(2));
    expect(deleteRequests().map((request) => request.route)).toEqual([
      `documents/${SOURCE_ID}`,
      `folders/${NOTES_ID}`,
    ]);
  });

  test('moving a page to the Trash again while its first move there is still waiting sends it only once', async () => {
    const release = holdTrashOfSource();
    await renderTree();
    await confirmDeleteOf(SOURCE_PAGE);
    await waitFor(() => expect(deleteRequests()).toHaveLength(1));

    await confirmDeleteOf(SOURCE_PAGE);
    await settleTimers();

    expect(deleteRequests()).toHaveLength(1);

    release();

    await waitFor(() =>
      expect(shownNotices().map((shown) => shown.title)).toContain('Moved source.md to the Trash'),
    );
    await settleTimers();
    expect(deleteRequests()).toHaveLength(1);
    expect(shownNotices().map((shown) => shown.title)).not.toContain('Couldn’t move to the Trash');
  });

  test('a move to the Trash sent while the browser is offline and the server has not answered since brings the row back at once with the failure', async () => {
    deleteAnswers = [
      () => {
        throw new TypeError('Failed to fetch');
      },
    ];
    await renderTree();
    goOffline();
    expect(offlineWithoutServer()).toBe(true);

    await confirmDeleteOf(SOURCE_PAGE);

    await waitFor(() =>
      expect(shownNotices().map((shown) => shown.title)).toContain('Couldn’t move to the Trash'),
    );
    await waitFor(() => expect(model.getItem('notes/source.md')).not.toBeNull());
    expect(shownNotices().map((shown) => shown.title)).not.toContain(CHECK_FILES);
  });

  test('a folder rename that waits for a trash inside it holds the tree busy and sends nothing once the brain is left', async () => {
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    const answered = Promise.withResolvers<Response>();
    onTestFinished(() => answered.resolve(pageTrashed()));
    deleteAnswers = [() => answered.promise];
    refuseWrites = () => workerRefusal(500);
    await renderTree();
    await deleteSource();
    act(() => {
      void deleteConfirmation?.onDelete?.();
    });
    await waitFor(() => expect(deleteRequests()).toHaveLength(1));

    await act(async () => {
      treeOptions.renaming.onRename({
        sourcePath: 'notes',
        destinationPath: 'plans',
        isFolder: true,
      });
    });

    await waitFor(() => expect(screen.getByRole('tree').getAttribute('data-state')).toBe('busy'));
    act(() => switchBrainScope({ brainPath: '/projects/0195ca00-0000-7000-8000-000000000006' }));
    answered.resolve(pageTrashed());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(moveRequests()).toHaveLength(0);
  });

  test('the confirmation says the page moves to the Trash', async () => {
    await renderTree();

    await deleteSource();

    expect(renderedMessageText(deleteConfirmation?.customDescription)).toMatch(
      /^Are you sure you want to move source\.md to the Trash\? You can restore it from the Trash in brain settings\.$/,
    );
  });

  test("the delete toast's Undo restores the page from the trash", async () => {
    restoreAnswers = [restoredAt('notes/source.md', 'document')];
    await renderTree();
    await deleteSource();
    await act(async () => {
      await deleteConfirmation?.onDelete?.();
    });

    await userEvent.click(await screen.findByRole('button', { name: 'Undo' }));

    await waitFor(() =>
      expect(
        requestsTo('trash/doc:d1:1/restore').length +
          requestsTo('trash/doc%3Ad1%3A1/restore').length,
      ).toBe(1),
    );
    await waitFor(() =>
      expect(shownNotices()).toContainEqual({
        type: 'success',
        title: 'Restored source.md',
        description: null,
      }),
    );
  });

  test('Cmd/Ctrl+Z restores a deleted folder from the trash', async () => {
    menuItem = { kind: 'directory', path: 'notes/' };
    deleteAnswers = [folderTrashed];
    restoreAnswers = [restoredAt('notes', 'folder')];
    await renderTree();
    await userEvent.click(await screen.findByRole('menuitem', { name: /^move to trash/i }));
    await waitFor(() => expect(deleteConfirmation?.onDelete).toBeDefined());
    await act(async () => {
      await deleteConfirmation?.onDelete?.();
    });
    await waitFor(() => expect(requestsTo(`folders/${NOTES_ID}`)).toHaveLength(1));

    await userEvent.keyboard(
      navigator.platform.includes('Mac') ? '{Meta>}z{/Meta}' : '{Control>}z{/Control}',
    );

    await waitFor(() =>
      expect(
        requests.filter(
          (request) => request.method === 'POST' && /^trash\/.+\/restore$/.test(request.route),
        ),
      ).toHaveLength(1),
    );
    await waitFor(() =>
      expect(shownNotices()).toContainEqual({
        type: 'success',
        title: 'Restored notes/',
        description: null,
      }),
    );
  });
});

expectPageListDoublesToConform('usePageList');

describe('dropping a file on the tree while the Brain is being set up', () => {
  const HELD = 'Files can be uploaded when setup finishes.';

  afterEach(() => {
    act(() => switchBrainScope(getBrainScope()));
  });

  function fileDrag(type: 'dragover' | 'drop') {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['hello'], 'notes.txt', { type: 'text/plain' }));
    return new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true, composed: true });
  }

  const creator = {
    id: 'creator',
    displayName: 'Creator',
    displayEmail: 'creator@example.test',
    display_name: 'Creator',
    display_email: 'creator@example.test',
    source: 'authenticated',
    createdAt: '2026-11-14T00:00:00.000Z',
  } as const;

  test('the empty tree takes the drop without lighting a drop target and says uploads wait for setup', async () => {
    act(() => presentPendingBrain(BRAIN_ID));
    bindPendingBrainPrincipal(creator);
    setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
    renderWithPersonalSettings(
      <>
        <FileTree />
        <BaseToaster />
      </>,
    );
    const zone = await screen.findByRole(
      'region',
      { name: 'File drop zone' },
      { timeout: FIRST_LISTING_TIMEOUT_MS },
    );

    const over = fileDrag('dragover');
    zone.dispatchEvent(over);
    expect(over.defaultPrevented).toBe(true);
    expect(zone.className).not.toContain('ring-2');
    const drop = fileDrag('drop');
    zone.dispatchEvent(drop);
    expect(drop.defaultPrevented).toBe(true);
    await waitFor(() =>
      expect(shownNotices()).toEqual([{ type: 'error', title: HELD, description: null }]),
    );
  });

  test('a tree with pages takes the drop without lighting a drop target and says uploads wait for setup', async () => {
    act(() => presentPendingBrain(BRAIN_ID));
    bindPendingBrainPrincipal(creator);
    setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
    recordBrainBeingSetUp(creator.id);
    expect(await createPageRequest({ path: 'draft.md' })).toEqual({ ok: true, path: 'draft.md' });
    renderWithPersonalSettings(
      <>
        <FileTree />
        <BaseToaster />
      </>,
    );
    await screen.findByRole('tree', {}, { timeout: FIRST_LISTING_TIMEOUT_MS });
    const shadow = document.querySelector('ok-file-tree')?.shadowRoot;
    if (!shadow) throw new Error('the tree did not mount its shadow root');
    const row = document.createElement('div');
    shadow.append(row);

    const over = fileDrag('dragover');
    row.dispatchEvent(over);
    expect(over.defaultPrevented).toBe(true);
    const drop = fileDrag('drop');
    row.dispatchEvent(drop);
    expect(drop.defaultPrevented).toBe(true);
    await waitFor(() =>
      expect(shownNotices()).toEqual([{ type: 'error', title: HELD, description: null }]),
    );
  });
});

describe('naming a new draft while the Brain is being set up', () => {
  afterEach(() => {
    act(() => {
      presentPendingBrain(null);
      switchBrainScope(getBrainScope());
    });
  });

  test('to a name that waits for setup reopens the name field on that name and says so', async () => {
    act(() => presentPendingBrain(BRAIN_ID));
    bindPendingBrainPrincipal({
      id: 'creator',
      displayName: 'Creator',
      displayEmail: 'creator@example.test',
      display_name: 'Creator',
      display_email: 'creator@example.test',
      source: 'authenticated',
      createdAt: '2026-11-15T00:00:00.000Z',
    });
    setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
    recordBrainBeingSetUp('creator');
    expect(await createPageRequest({ path: 'draft.md' })).toEqual({ ok: true, path: 'draft.md' });
    const handle = createRef<FileTreeHandle>();
    renderWithPersonalSettings(
      <>
        <FileTree ref={handle} />
        <BaseToaster />
      </>,
    );
    await waitFor(() => expect(model.getItem('draft.md')).not.toBeNull(), {
      timeout: FIRST_LISTING_TIMEOUT_MS,
    });

    act(() => handle.current?.startCreating('file', ''));
    await waitFor(() => expect(model.startRenaming).toHaveBeenCalled());
    const placeholder = model.startRenaming.mock.calls.at(-1)?.[0] as string;
    expect(model.getItem(placeholder)).not.toBeNull();
    await act(async () => {
      treeOptions.renaming.onRename({
        sourcePath: placeholder,
        destinationPath: 'notes.txt',
        isFolder: false,
      });
    });
    await waitFor(() => expect(shownNotices()).toHaveLength(1));

    expect(shownNotices()).toEqual([
      { type: 'error', title: 'Available when setup finishes.', description: null },
    ]);
    expect(model.getItem('draft.md')).not.toBeNull();
    expect(model.startRenaming.mock.calls.at(-1)?.[0]).toBe('notes.txt');
  });
});

describe('renaming a draft while the Brain is being set up', () => {
  afterEach(() => {
    act(() => {
      presentPendingBrain(null);
      switchBrainScope(getBrainScope());
    });
  });

  test('to another file type says that change waits for setup and keeps the draft', async () => {
    act(() => presentPendingBrain(BRAIN_ID));
    bindPendingBrainPrincipal({
      id: 'creator',
      displayName: 'Creator',
      displayEmail: 'creator@example.test',
      display_name: 'Creator',
      display_email: 'creator@example.test',
      source: 'authenticated',
      createdAt: '2026-11-15T00:00:00.000Z',
    });
    setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
    recordBrainBeingSetUp('creator');
    expect(await createPageRequest({ path: 'draft.md' })).toEqual({ ok: true, path: 'draft.md' });
    renderWithPersonalSettings(
      <>
        <FileTree />
        <BaseToaster />
      </>,
    );
    await waitFor(() => expect(model.getItem('draft.md')).not.toBeNull(), {
      timeout: FIRST_LISTING_TIMEOUT_MS,
    });

    await act(async () => {
      treeOptions.renaming.onRename({
        sourcePath: 'draft.md',
        destinationPath: 'notes.txt',
        isFolder: false,
      });
    });
    await waitFor(() => expect(shownNotices()).toHaveLength(1));

    expect(shownNotices()).toEqual([
      {
        type: 'error',
        title: 'Change file type. Available when setup finishes.',
        description: null,
      },
    ]);
    expect(model.getItem('draft.md')).not.toBeNull();
  });
});

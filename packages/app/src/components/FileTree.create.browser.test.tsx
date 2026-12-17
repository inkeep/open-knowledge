import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { isMacOS } from '@tiptap/core';
import { type MouseEventHandler, type ReactNode, useState } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { PageMeta } from '@/components/PageListContext';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { sentFileChange } from '@/lib/keyed-file-change.test-helper';
import type { Notice } from '@/lib/toast';
import { trashRestoreEntryId } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';
import type { FileEntry } from './file-tree-utils';

const toastSuccessMock = vi.fn<(notice: Notice) => void>();
const toastErrorMock = vi.fn<(notice: Notice) => void>();
const addPageMock = vi.fn(() => {});
const pageMetaMock = new Map<string, PageMeta>();
const pagesMock = new Set<string>();
const openTargetMock = vi.fn(() => {});
const notifySidebarFileSelectedMock = vi.fn(() => {});
const closeTabsMock = vi.fn(() => {});
const closeDocumentMock = vi.fn(() => {});
const reconcileLocalRenameMock = vi.fn(async () => {});
const reconcileLocalRemovalMock = vi.fn(async () => {});
const dispatchHandoffMock = vi.fn(async () => ({ ok: true as const }));

const DOCUMENTS: FileEntry[] = [
  {
    kind: 'folder',
    path: 'notes',
    size: 0,
    modified: '2026-05-18T00:00:00.000Z',
  },
  {
    kind: 'document',
    documentPath: 'notes/source.md',
    docExt: '.md',
    size: 1,
    modified: '2026-05-18T00:00:00.000Z',
  },
];

interface FetchCall {
  url: string;
  init?: RequestInit;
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

function showTreeRenameInput(path: string) {
  const shadow = document.querySelector('ok-file-tree')?.shadowRoot;
  if (!shadow) return;
  endTreeRename();
  const row = document.createElement('div');
  row.dataset.itemPath = path;
  const input = document.createElement('input');
  input.setAttribute('data-item-rename-input', '');
  row.append(input);
  shadow.append(row);
}

function treeRenameInput(): HTMLInputElement {
  const input = document
    .querySelector('ok-file-tree')
    ?.shadowRoot?.querySelector<HTMLInputElement>('input[data-item-rename-input]');
  if (!input) throw new Error('no rename session is showing in the tree');
  return input;
}

function endTreeRename() {
  document
    .querySelector('ok-file-tree')
    ?.shadowRoot?.querySelector('[data-item-rename-input]')
    ?.closest('[data-item-path]')
    ?.remove();
}

async function pressEnterInTreeRename(): Promise<void> {
  treeRenameInput().focus();
  await userEvent.keyboard('{Enter}');
}

function pressImeEnterInTreeRename(init: Partial<KeyboardEventInit> & { keyCode?: number }) {
  fireEvent.keyDown(treeRenameInput(), { key: 'Enter', ...init });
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
    for (const path of paths) {
      this.items.set(path, new StubItem(path, path.endsWith('/')));
    }
  }

  removeListeners: Array<(event: { path: string }) => void> = [];

  subscribe() {
    return () => {};
  }

  onMutation(type: string, listener: (event: { path: string }) => void) {
    if (type === 'remove') this.removeListeners.push(listener);
    return () => {};
  }

  emitRemove(path: string) {
    for (const listener of this.removeListeners) listener({ path });
  }

  isSearchOpen() {
    return false;
  }

  add(path: string) {
    this.items.set(path, new StubItem(path, path.endsWith('/')));
  }

  move() {}
  remove(path: string, options?: { recursive?: boolean }) {
    this.items.delete(path);
    if (!options?.recursive) return;
    for (const key of this.items.keys()) if (key.startsWith(path)) this.items.delete(key);
  }
}

type CloseMenu = (options?: { restoreFocus?: boolean }) => void;

let model = new StubModel();
let renameTree: (event: {
  sourcePath: string;
  destinationPath: string;
  isFolder: boolean;
}) => void = () => {};
let reportRenameError: (message: string) => void = () => {};
let renameReply: unknown = { renamed: [] };
let renameGate: Promise<void> | null = null;
let renameStatus = 200;
let menuItem: { kind: 'file' | 'directory'; path: string };
let closeMenuMock = vi.fn<CloseMenu>(() => {});
let createResponse: unknown;
let createStatus = 200;
let createGate: Promise<void> | null = null;
let createFetchError: Error | null = null;
let deletePathStatus = 200;
let deletePathResponse: unknown = { ok: true };
let deletePathFetchError: Error | null = null;
let fetchCalls: FetchCall[] = [];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createPageCalls() {
  return fetchCalls.filter((call) => call.url === 'brain:createPage');
}

function deletePathCalls() {
  return fetchCalls.filter((call) => call.url === 'brain:deleteItem');
}

function makeFetchMock() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    fetchCalls.push({ url, init });
    const namespaceRequest = parseNamespaceRequest(url, init);
    if (namespaceRequest)
      return namespaceListingResponse(namespaceRequest, listingOf(DOCUMENTS).entries);
    if (/\/v1\/brains\/[^/]+$/.test(url)) {
      return jsonResponse({
        kind: 'local',
        id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
        name: 'Notes',
        folder: '/tmp/open-knowledge',
      });
    }
    if (url === 'brain:createPage') {
      if (createGate) await createGate;
      if (createFetchError) throw createFetchError;
      return jsonResponse(createResponse, createStatus);
    }
    if (url === 'brain:createFolder') {
      if (createGate) await createGate;
      if (createFetchError) throw createFetchError;
      return jsonResponse(createResponse, createStatus);
    }
    if (url === 'brain:deleteItem') {
      if (deletePathFetchError) throw deletePathFetchError;
      return jsonResponse(deletePathResponse, deletePathStatus);
    }
    if (url === 'brain:moveItem') {
      if (renameGate) await renameGate;
      return jsonResponse(renameReply, renameStatus);
    }
    const id = trashRestoreEntryId(url);
    if (id !== null) {
      return jsonResponse({
        entry: {
          id,
          kind: 'document',
          path: 'notes/Untitled.md',
          deletedAt: new Date(1).toISOString(),
          createdAt: new Date(1).toISOString(),
          expiresAt: new Date(2).toISOString(),
          bytes: 0,
          fileCount: 1,
        },
        restoredPath: 'notes/Untitled.md',
        filesMissing: false,
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
}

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
        if (notice.tone === 'success') toastSuccessMock(notice);
        if (notice.tone === 'error') toastErrorMock(notice);
        return actual.toast.show(notice);
      },
    },
  };
});

vi.doMock('next-themes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next-themes')>();
  return {
    ...actual,
    useTheme: () => ({ resolvedTheme: 'light' }),
  };
});

let activePathMock = 'notes/source.md';

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({
      activePath: activePathMock,
      activeTarget: { kind: 'doc', target: activePathMock, documentPath: activePathMock },
      closeTabs: closeTabsMock,
      closeDocument: closeDocumentMock,
      isNewTabActive: false,
      openTarget: openTargetMock,
      prewarm: () => {},
      reconcileLocalRemoval: reconcileLocalRemovalMock,
      reconcileLocalRename: reconcileLocalRenameMock,
      setSkillsSidebar: () => {},
    }),
  };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    usePageList: () =>
      pageListDouble({ addPage: addPageMock, pageMeta: pageMetaMock, pages: pagesMock }),
  };
});

vi.doMock('./FileSidebarProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./FileSidebarProvider')>();
  return {
    ...actual,
    useFileSidebar: () => ({ notifySidebarFileSelected: notifySidebarFileSelectedMock }),
  };
});

vi.doMock('./handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/useInstalledAgents')>();
  return {
    ...actual,
    useInstalledAgents: () => ({ states: {} }),
  };
});

vi.doMock('./handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/useHandoffDispatch')>();
  return {
    ...actual,
    buildFolderHandoffInput: () => null,
    buildHandoffInput: () => null,
    useHandoffDispatch: () => ({ dispatch: dispatchHandoffMock }),
  };
});

vi.doMock('./handoff/OpenInAgentContextSubmenu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/OpenInAgentContextSubmenu')>();
  return {
    ...actual,
    OpenInAgentContextSubmenu: () => null,
  };
});

vi.doMock('./sidebar-hover-prewarm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./sidebar-hover-prewarm')>();
  return {
    ...actual,
    cancelHoverPrewarm: () => {},
    scheduleHoverPrewarm: () => {},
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
    DeleteConfirmationDialog: () => null,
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
  return {
    ...actual,
    FILE_TREE_TAG_NAME: 'ok-file-tree',
    themeToTreeStyles: () => ({}),
  };
});

function FakePierreTree({
  renderContextMenu,
  onClickCapture,
  onMouseMove,
  onMouseLeave,
}: {
  renderContextMenu?: (item: typeof menuItem, context: { close: CloseMenu }) => ReactNode;
  onClickCapture?: MouseEventHandler<HTMLDivElement>;
  onMouseMove?: MouseEventHandler<HTMLDivElement>;
  onMouseLeave?: MouseEventHandler<HTMLDivElement>;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const close: CloseMenu = (options) => {
    closeMenuMock(options);
    setMenuOpen(false);
  };
  return (
    <div
      data-testid="fake-pierre-tree"
      role="tree"
      onClickCapture={onClickCapture}
      onMouseMove={onMouseMove}
      onMouseLeave={onMouseLeave}
    >
      <button type="button" data-testid="tree-focus-target">
        Focus target
      </button>
      <button
        type="button"
        data-testid="tree-menu-row"
        onContextMenu={(event) => {
          event.preventDefault();
          setMenuOpen(true);
        }}
      >
        {menuItem.path}
      </button>
      <div ref={mountTreeElement} />
      {menuOpen ? renderContextMenu?.(menuItem, { close }) : null}
    </div>
  );
}

vi.doMock('@pierre/trees/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/trees/react')>();
  return {
    ...actual,
    useFileTree: (options: {
      renaming: { onError: typeof reportRenameError; onRename: typeof renameTree };
    }) => {
      renameTree = options.renaming.onRename;
      reportRenameError = options.renaming.onError;
      return { model };
    },
    FileTree: FakePierreTree,
  };
});

const { FileTree } = await import('./FileTree');
const { clearRenameFocusIdentity } = await import('@/editor/rename-focus-intent');
const { setBrowserBrainId, setBrowserBrainEntryAccess } = await import('@/lib/brain-capabilities');
const { __resetContentTrashForTests, setContentTrashRetentionDays } = await import(
  '@/lib/content-trash'
);

const CLOUD_BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';

function renderFileTree() {
  return renderWithI18n(<FileTree />);
}

async function openRowMenu(): Promise<void> {
  await userEvent.click(await screen.findByTestId('tree-menu-row'), { button: 'right' });
  await screen.findByRole('menu');
}

async function chooseRowMenuItem(name: RegExp): Promise<void> {
  await openRowMenu();
  await userEvent.click(await screen.findByRole('menuitem', { name }));
}

const NAMING_HOSTS = [
  { host: 'local', enter: () => {} },
  {
    host: 'cloud',
    enter: () => {
      window.history.replaceState(null, '', `/projects/${CLOUD_BRAIN_ID}/`);
      setBrowserBrainId(CLOUD_BRAIN_ID);
      setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
    },
  },
] as const;

function leaveHost() {
  window.history.replaceState(null, '', '/');
  setBrowserBrainId(null);
}

function requestBodies(url: string): unknown[] {
  return fetchCalls
    .filter((call) => call.url === url)
    .map((call) => sentFileChange(call.init?.body));
}

async function startNamingNewFile(): Promise<string> {
  await chooseRowMenuItem(/new file/i);
  await waitFor(() => expect(model.startRenaming).toHaveBeenCalled());
  return model.startRenaming.mock.calls.at(-1)?.[0] as string;
}

async function confirmDefaultName(): Promise<void> {
  const input = treeRenameInput();
  const itemPath = input.closest<HTMLElement>('[data-item-path]')?.dataset.itemPath ?? '';
  await userEvent.fill(input, itemPath.replace(/\/$/, '').split('/').pop() ?? '');
  await pressEnterInTreeRename();
}

async function nameNewFile(placeholder: string, destinationPath: string): Promise<void> {
  await userEvent.fill(
    treeRenameInput(),
    destinationPath.slice(destinationPath.lastIndexOf('/') + 1),
  );
  await pressEnterInTreeRename();
  await act(async () => {
    renameTree({ sourcePath: placeholder, destinationPath, isFolder: false });
  });
}

describe('FileTree startCreating addPage symmetry', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    model = new StubModel();
    menuItem = { kind: 'directory', path: 'notes/' };
    closeMenuMock = vi.fn<CloseMenu>(() => {});
    createResponse = {
      documentPath: 'notes/Untitled.md',
      path: 'notes/Untitled.md',
    };
    createStatus = 200;
    createGate = null;
    createFetchError = null;
    renameReply = { renamed: [] };
    renameStatus = 200;
    deletePathStatus = 200;
    deletePathResponse = { ok: true };
    deletePathFetchError = null;
    fetchCalls = [];
    vi.stubGlobal('fetch', makeFetchMock());
    toastSuccessMock.mockClear();
    toastErrorMock.mockClear();
    addPageMock.mockClear();
    openTargetMock.mockClear();
    notifySidebarFileSelectedMock.mockClear();
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    consoleWarnSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  test('folder context-menu New File registers the created documentPath via addPage exactly once', async () => {
    renderFileTree();

    await openRowMenu();
    const newFile = await screen.findByRole('menuitem', { name: /new file/i });
    fetchCalls = [];
    await userEvent.click(newFile);
    await waitFor(() => expect(model.startRenaming).toHaveBeenCalled());
    expect(createPageCalls()).toHaveLength(0);
    await confirmDefaultName();

    await waitFor(() => expect(createPageCalls()).toHaveLength(1));
    const [call] = createPageCalls();
    expect(call?.url).toBe('brain:createPage');
    expect(call?.init?.method).toBe('POST');
    await waitFor(() => expect(addPageMock).toHaveBeenCalledWith('notes/Untitled.md', '.md'));
    expect(addPageMock).toHaveBeenCalledTimes(1);
  });

  test('malformed creation success does not add, navigate, rename, or retry', async () => {
    createResponse = {};
    renderFileTree();
    await openRowMenu();
    const newFile = await screen.findByRole('menuitem', { name: /new file/i });
    fetchCalls = [];
    await userEvent.click(newFile);
    await waitFor(() => expect(model.startRenaming).toHaveBeenCalled());
    await confirmDefaultName();
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Your page may already be created. Check Files before trying again.',
          lifetime: { kind: 'until-closed' },
        }),
      ),
    );
    expect(createPageCalls()).toHaveLength(1);
    expect(addPageMock).not.toHaveBeenCalled();
    expect(openTargetMock).not.toHaveBeenCalled();
    expect(model.startRenaming).toHaveBeenCalledTimes(1);
  });

  test('malformed folder creation success adds no guessed folder', async () => {
    createResponse = {};
    renderFileTree();
    await openRowMenu();
    const newFolder = await screen.findByRole('menuitem', { name: /new folder/i });
    fetchCalls = [];
    await userEvent.click(newFolder);
    await waitFor(() => expect(model.startRenaming).toHaveBeenCalled());
    await confirmDefaultName();
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Your folder may already be created. Check Files before trying again.',
          lifetime: { kind: 'until-closed' },
        }),
      ),
    );
    expect(fetchCalls.filter((call) => call.url === 'brain:createFolder')).toHaveLength(1);
    expect(model.startRenaming).toHaveBeenCalledTimes(1);
    expect(openTargetMock).not.toHaveBeenCalled();
  });

  test('folder context-menu New Folder does NOT register an addPage call', async () => {
    createResponse = {
      kind: 'folder',
      path: 'notes/SubDir',
    };
    renderFileTree();

    await openRowMenu();
    const newFolder = await screen.findByRole('menuitem', { name: /new folder/i });
    fetchCalls = [];
    await userEvent.click(newFolder);
    await waitFor(() => expect(model.startRenaming).toHaveBeenCalled());
    await confirmDefaultName();

    await waitFor(() => expect(fetchCalls.some((c) => c.url === 'brain:createFolder')).toBe(true));
    expect(addPageMock).not.toHaveBeenCalled();
  });

  describe('pending-create cleanup intent', () => {
    async function startPendingFileCreate() {
      await openRowMenu();
      const newFile = await screen.findByRole('menuitem', { name: /new file/i });
      fetchCalls = [];
      await userEvent.click(newFile);
      await waitFor(() => expect(model.startRenaming).toHaveBeenCalled());
      return model.startRenaming.mock.calls.at(-1)?.[0] as string;
    }

    function writeCalls() {
      return fetchCalls.filter((call) => call.init?.method === 'POST');
    }

    test('an unmount with a pending create does not hard-delete the created file', async () => {
      const view = renderFileTree();
      await startPendingFileCreate();

      view.unmount();

      expect(writeCalls()).toEqual([]);
    });

    test.each([
      { compositionState: 'isComposing', event: { isComposing: true } },
      { compositionState: 'keyCode 229', event: { keyCode: 229 } },
    ])(
      'an IME Enter reported through $compositionState keeps cancellation ownership',
      async ({ event }) => {
        renderFileTree();
        const renamePath = await startPendingFileCreate();

        act(() => {
          treeRenameInput().value = 'Untitled.md';
          pressImeEnterInTreeRename(event);
          model.emitRemove(renamePath);
        });
        await act(async () => {
          await Promise.resolve();
        });

        expect(writeCalls()).toEqual([]);
      },
    );

    test('cancelling after an ordinary Enter still discards the uncommitted placeholder', async () => {
      renderFileTree();
      const renamePath = await startPendingFileCreate();

      await pressEnterInTreeRename();
      act(() => model.emitRemove(renamePath));
      await act(async () => {
        await Promise.resolve();
      });

      expect(writeCalls()).toEqual([]);
      expect(model.getItem(renamePath)).toBeNull();
    });

    test('an existing-row collision does not discard a different provisional receipt', async () => {
      renderFileTree();
      const placeholder = await startPendingFileCreate();
      model.focusedPath = 'notes/source.md';

      act(() => reportRenameError('"notes/Ideas.md" already exists.'));

      expect(toastErrorMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: '"notes/Ideas.md" already exists.' }),
      );
      expect(writeCalls()).toEqual([]);
      expect(model.getItem(placeholder)).not.toBeNull();
      expect(model.startRenaming).toHaveBeenCalledTimes(1);
    });

    test('a second New file activation while the first placeholder is being named creates nothing else', async () => {
      renderFileTree();
      const placeholder = await startPendingFileCreate();

      await chooseRowMenuItem(/new file/i);
      await act(async () => {
        await Promise.resolve();
      });

      expect(writeCalls()).toEqual([]);
      expect(model.startRenaming).toHaveBeenCalledTimes(1);
      expect(model.getItem(placeholder)).not.toBeNull();
    });

    test('New file starts another create once the first rename ended with no rename and Enter was pressed elsewhere', async () => {
      renderFileTree();
      await startPendingFileCreate();

      endTreeRename();
      await userEvent.keyboard('{Enter}');
      await chooseRowMenuItem(/new file/i);

      await waitFor(() => expect(model.startRenaming).toHaveBeenCalledTimes(2));
      expect(writeCalls()).toEqual([]);
    });

    test('Enter on the default name padded with a space ends the create, so New file starts another', async () => {
      renderFileTree();
      await startPendingFileCreate();

      await userEvent.fill(treeRenameInput(), 'Untitled.md ');
      await pressEnterInTreeRename();
      endTreeRename();
      await waitFor(() => expect(createPageCalls()).toHaveLength(1));
      await chooseRowMenuItem(/new file/i);

      await waitFor(() => expect(model.startRenaming).toHaveBeenCalledTimes(2));
      expect(createPageCalls()).toHaveLength(1);
    });
  });
});

describe('naming a new file in the sidebar', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    model = new StubModel();
    menuItem = { kind: 'directory', path: 'notes/' };
    closeMenuMock = vi.fn<CloseMenu>(() => {});
    createResponse = { documentPath: 'notes/Untitled.md', path: 'notes/Untitled.md' };
    createStatus = 200;
    createGate = null;
    createFetchError = null;
    renameReply = { renamed: [] };
    renameGate = null;
    renameStatus = 200;
    deletePathStatus = 200;
    deletePathResponse = { ok: true };
    deletePathFetchError = null;
    fetchCalls = [];
    vi.stubGlobal('fetch', makeFetchMock());
    toastSuccessMock.mockClear();
    toastErrorMock.mockClear();
    addPageMock.mockClear();
    window.location.hash = '';
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    consoleWarnSpy.mockRestore();
    leaveHost();
    clearRenameFocusIdentity();
    activePathMock = 'notes/source.md';
  });

  test.each(NAMING_HOSTS)(
    'on a $host host, a new file named test.py becomes the text file test.py, opens at its own address and leaves no Untitled.md',
    async ({ enter }) => {
      enter();
      renderFileTree();
      const placeholder = await startNamingNewFile();
      createResponse = { documentPath: 'notes/test.py', path: 'notes/test.py' };

      await nameNewFile(placeholder, 'notes/test.py');

      await waitFor(() => expect(window.location.hash).toBe('#/notes/test.py'));
      expect(requestBodies('brain:createPage')).toEqual([{ path: 'notes/test.py' }]);
      expect(requestBodies('brain:moveItem')).toEqual([]);
      expect(requestBodies('brain:deleteItem')).toEqual([]);
      expect(addPageMock).toHaveBeenLastCalledWith('notes/test.py', '');
      expect(toastErrorMock).not.toHaveBeenCalled();
    },
  );

  test.each(
    NAMING_HOSTS.flatMap(({ host, enter }) =>
      ['Release v1.2', 'v2.final'].map((typed) => ({ host, enter, typed })),
    ),
  )(
    'on a $host host, a new file named $typed becomes a page with .md appended',
    async ({ enter, typed }) => {
      enter();
      renderFileTree();
      const placeholder = await startNamingNewFile();
      createResponse = { documentPath: `notes/${typed}.md`, path: `notes/${typed}.md` };

      await nameNewFile(placeholder, `notes/${typed}`);

      await waitFor(() => expect(requestBodies('brain:createPage')).toHaveLength(1));
      expect(requestBodies('brain:createPage')).toEqual([{ path: `notes/${typed}.md` }]);
      expect(requestBodies('brain:moveItem')).toEqual([]);
      expect(requestBodies('brain:deleteItem')).toEqual([]);
    },
  );
});

expectPageListDoublesToConform('usePageList');
describe('a new page in a brain with a trash', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  async function pressFileOpChord(redo = false): Promise<void> {
    const modifier = isMacOS() ? 'Meta' : 'Control';
    await userEvent.keyboard(
      redo ? `{${modifier}>}{Shift>}Z{/Shift}{/${modifier}}` : `{${modifier}>}z{/${modifier}}`,
    );
  }

  function restoreCalls() {
    return fetchCalls.filter((call) => trashRestoreEntryId(call.url) !== null);
  }

  async function createPage(): Promise<string> {
    await chooseRowMenuItem(/new file/i);
    await waitFor(() => expect(model.startRenaming).toHaveBeenCalled());
    return model.startRenaming.mock.calls.at(-1)?.[0] as string;
  }

  async function settle(): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  beforeEach(() => {
    model = new StubModel();
    menuItem = { kind: 'directory', path: 'notes/' };
    closeMenuMock = vi.fn<CloseMenu>(() => {});
    createResponse = { documentPath: 'notes/Untitled.md', path: 'notes/Untitled.md' };
    createStatus = 200;
    createGate = null;
    createFetchError = null;
    deletePathStatus = 200;
    deletePathResponse = { deletedPaths: ['notes/Untitled.md'], trashEntryId: 'new-entry' };
    deletePathFetchError = null;
    renameReply = { renamed: [] };
    renameGate = null;
    renameStatus = 200;
    fetchCalls = [];
    vi.stubGlobal('fetch', makeFetchMock());
    toastSuccessMock.mockClear();
    toastErrorMock.mockClear();
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    __resetContentTrashForTests();
    setContentTrashRetentionDays(30);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    consoleWarnSpy.mockRestore();
    __resetContentTrashForTests();
  });

  test('a cancelled new page leaves nothing for Cmd/Ctrl+Z to undo', async () => {
    renderFileTree();
    const placeholder = await createPage();
    act(() => model.emitRemove(placeholder));
    await settle();

    await pressFileOpChord();
    await pressFileOpChord(true);
    await settle();
    expect(deletePathCalls()).toHaveLength(0);
    expect(createPageCalls()).toHaveLength(0);
    expect(restoreCalls()).toHaveLength(0);
  });
});

import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { isMacOS } from '@tiptap/core';
import type { MouseEventHandler, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { sentFileChange } from '@/lib/keyed-file-change.test-helper';
import type { Notice } from '@/lib/toast';
import { trashRestoreEntryId } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';
import type { FileEntry } from './file-tree-utils';

type MenuItemProps = {
  children?: ReactNode;
  disabled?: boolean;
  onClick?: () => void;
  [key: string]: unknown;
};

function PassThrough({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

function MenuItem({ children, disabled, onClick, variant: _variant, ...props }: MenuItemProps) {
  return (
    <button
      type="button"
      role="menuitem"
      aria-disabled={disabled}
      onClick={() => {
        if (!disabled) onClick?.();
      }}
      {...props}
    >
      {children}
    </button>
  );
}

function MenuContent({ children }: { children?: ReactNode }) {
  return <div role="menu">{children}</div>;
}

function MenuSeparator() {
  return <hr />;
}

const toastSuccessMock = vi.fn<(notice: Notice) => void>();
const toastErrorMock = vi.fn<(notice: Notice) => void>();
const addPageMock = vi.fn(() => {});
const pageMetaMock = new Map<string, { size: number; modified: string }>();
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
    docName: 'notes/source.md',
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

function pressEnterInTreeRename(init: Partial<KeyboardEventInit> & { keyCode?: number } = {}) {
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
let closeMenuMock = vi.fn(() => {});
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
  return fetchCalls.filter((call) => call.url === '/api/create-page');
}

function deletePathCalls() {
  return fetchCalls.filter((call) => call.url === '/api/delete-path');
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
    if (url === '/api/create-page') {
      if (createGate) await createGate;
      if (createFetchError) throw createFetchError;
      return jsonResponse(createResponse, createStatus);
    }
    if (url === 'brain:createFolder') {
      if (createGate) await createGate;
      if (createFetchError) throw createFetchError;
      return jsonResponse(createResponse, createStatus);
    }
    if (url === '/api/delete-path') {
      if (deletePathFetchError) throw deletePathFetchError;
      return jsonResponse(deletePathResponse, deletePathStatus);
    }
    if (url === '/api/rename-path') {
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
  const { renderedNotice } = await import('@/test-utils/rendered-message.test-helper');
  return {
    ...actual,
    toast: {
      ...actual.toast,

      show: (notice: Notice) => {
        if (notice.tone === 'success') toastSuccessMock(renderedNotice(notice));
        if (notice.tone === 'error') toastErrorMock(renderedNotice(notice));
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

const activeDocNameMock = 'notes/source.md';

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({
      activeDocName: activeDocNameMock,
      activeTarget: { kind: 'doc', target: activeDocNameMock, docName: activeDocNameMock },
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

vi.doMock('@/components/ui/button', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/button')>();
  return {
    ...actual,
    Button: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) => (
      <button type="button" {...props}>
        {children}
      </button>
    ),
  };
});

vi.doMock('@/components/ui/dialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/dialog')>();
  return {
    ...actual,
    Dialog: PassThrough,
  };
});

vi.doMock('@/components/ui/base-dropdown-menu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/base-dropdown-menu')>();
  return {
    ...actual,
    DropdownMenu: PassThrough,
    DropdownMenuCheckboxItem: MenuItem,
    DropdownMenuContent: MenuContent,
    DropdownMenuItem: MenuItem,
    DropdownMenuSeparator: MenuSeparator,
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
    DeleteConfirmationDialog: () => null,
  };
});

vi.doMock('@/components/NewItemDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/NewItemDialog')>();
  return {
    ...actual,
    NewItemDialog: () => null,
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
    FileTree: ({
      renderContextMenu,
      onClickCapture,
      onMouseMove,
      onMouseLeave,
    }: {
      renderContextMenu?: (
        item: typeof menuItem,
        context: { close: typeof closeMenuMock },
      ) => ReactNode;
      onClickCapture?: MouseEventHandler<HTMLDivElement>;
      onMouseMove?: MouseEventHandler<HTMLDivElement>;
      onMouseLeave?: MouseEventHandler<HTMLDivElement>;
    }) => (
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
        <div ref={mountTreeElement} />
        {renderContextMenu?.(menuItem, { close: closeMenuMock })}
      </div>
    ),
  };
});

const { FileTree } = await import('./FileTree');
const { setBrowserBrainId, setBrowserBrainEntryAccess } = await import('@/lib/brain-capabilities');
const { __resetContentTrashForTests, setContentTrashRetentionDays } = await import(
  '@/lib/content-trash'
);

const CLOUD_BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';

function renderFileTree() {
  return renderWithI18n(<FileTree />);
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

function confirmDefaultName() {
  const input = treeRenameInput();
  const itemPath = input.closest<HTMLElement>('[data-item-path]')?.dataset.itemPath ?? '';
  input.value = itemPath.replace(/\/$/, '').split('/').pop() ?? '';
  pressEnterInTreeRename();
}

async function nameNewFile(placeholder: string, destinationPath: string): Promise<void> {
  await act(async () => {
    pressEnterInTreeRename();
    await Promise.resolve();
    renameTree({ sourcePath: placeholder, destinationPath, isFolder: false });
  });
}

describe('a new page in a brain with a trash', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  function pressFileOpChord(redo = false): void {
    fireEvent.keyDown(document.body, {
      key: redo ? 'Z' : 'z',
      shiftKey: redo,
      ...(isMacOS() ? { metaKey: true } : { ctrlKey: true }),
    });
  }

  function restoreCalls() {
    return fetchCalls.filter((call) => trashRestoreEntryId(call.url) !== null);
  }

  async function createPage(user: ReturnType<typeof userEvent.setup>): Promise<string> {
    await user.click(await screen.findByRole('menuitem', { name: /new file/i }));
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
    closeMenuMock = vi.fn(() => {});
    createResponse = { docName: 'notes/Untitled.md', path: 'notes/Untitled.md' };
    createStatus = 200;
    createGate = null;
    createFetchError = null;
    deletePathStatus = 200;
    deletePathResponse = { deletedDocNames: ['notes/Untitled.md'], trashEntryId: 'new-entry' };
    deletePathFetchError = null;
    renameReply = { renamed: [] };
    renameGate = null;
    renameStatus = 200;
    fetchCalls = [];
    globalThis.fetch = makeFetchMock() as unknown as typeof fetch;
    toastSuccessMock.mockClear();
    toastErrorMock.mockClear();
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    __resetContentTrashForTests();
    setContentTrashRetentionDays(30);
  });

  afterEach(() => {
    cleanup();
    consoleWarnSpy.mockRestore();
    __resetContentTrashForTests();
  });

  test('Cmd/Ctrl+Z moves a just-created page into the trash and Shift+Cmd/Ctrl+Z restores it', async () => {
    const user = userEvent.setup();
    renderFileTree();
    await createPage(user);
    act(() => confirmDefaultName());
    await waitFor(() => expect(createPageCalls()).toHaveLength(1));
    await settle();

    pressFileOpChord();
    await waitFor(() => expect(deletePathCalls()).toHaveLength(1));
    expect(sentFileChange(deletePathCalls()[0]?.init?.body)).toEqual({
      kind: 'file',
      path: 'notes/Untitled.md',
    });
    await waitFor(() =>
      expect(toastSuccessMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Undid creation of Untitled.md' }),
      ),
    );

    pressFileOpChord(true);
    await waitFor(() => expect(restoreCalls()).toHaveLength(1));
    expect(trashRestoreEntryId(restoreCalls()[0]?.url ?? '')).toBe('new-entry');
    await waitFor(() =>
      expect(toastSuccessMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Redid creation of Untitled.md' }),
      ),
    );
  });

  test('naming the new page folds into its creation, so one Cmd/Ctrl+Z removes it under its new name', async () => {
    const user = userEvent.setup();
    renderFileTree();
    const placeholder = await createPage(user);
    createResponse = { docName: 'notes/Ideas.md', path: 'notes/Ideas.md' };
    await act(async () => {
      pressEnterInTreeRename();
      await Promise.resolve();
      renameTree({ sourcePath: placeholder, destinationPath: 'notes/Ideas.md', isFolder: false });
    });
    await waitFor(() => expect(createPageCalls()).toHaveLength(1));
    await settle();

    pressFileOpChord();
    await waitFor(() => expect(deletePathCalls()).toHaveLength(1));
    expect(sentFileChange(deletePathCalls()[0]?.init?.body)).toEqual({
      kind: 'file',
      path: 'notes/Ideas.md',
    });
    expect(createPageCalls()).toHaveLength(1);
    expect(fetchCalls.filter((call) => call.url === '/api/rename-path')).toHaveLength(0);
    await waitFor(() =>
      expect(toastSuccessMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Undid creation of Ideas.md' }),
      ),
    );
  });

  test('Cmd/Ctrl+Z pressed while the new name is still saving waits for it, then removes the page under that name', async () => {
    const user = userEvent.setup();
    renderFileTree();
    const placeholder = await createPage(user);
    createResponse = { docName: 'notes/Ideas.md', path: 'notes/Ideas.md' };
    const { promise, resolve: saveName } = Promise.withResolvers<void>();
    createGate = promise;
    act(() => {
      renameTree({ sourcePath: placeholder, destinationPath: 'notes/Ideas.md', isFolder: false });
    });
    await waitFor(() => expect(createPageCalls()).toHaveLength(1));

    pressFileOpChord();
    await settle();
    expect(deletePathCalls()).toHaveLength(0);

    saveName();
    await waitFor(() => expect(deletePathCalls()).toHaveLength(1));
    expect(sentFileChange(deletePathCalls()[0]?.init?.body)).toEqual({
      kind: 'file',
      path: 'notes/Ideas.md',
    });
    await waitFor(() =>
      expect(toastSuccessMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Undid creation of Ideas.md' }),
      ),
    );
  });

  test.each(NAMING_HOSTS)(
    'on a $host host, one Cmd/Ctrl+Z removes a new file named test.py',
    async ({ enter }) => {
      enter();
      try {
        const user = userEvent.setup();
        renderFileTree();
        const placeholder = await createPage(user);
        createResponse = { docName: 'notes/test.py', path: 'notes/test.py' };
        await nameNewFile(placeholder, 'notes/test.py');
        await waitFor(() => expect(window.location.hash).toBe('#/notes/test.py'));
        await settle();

        pressFileOpChord();

        await waitFor(() => expect(deletePathCalls()).toHaveLength(1));
        expect(sentFileChange(deletePathCalls()[0]?.init?.body)).toEqual({
          kind: 'file',
          path: 'notes/test.py',
        });
        await waitFor(() =>
          expect(toastSuccessMock).toHaveBeenCalledWith(
            expect.objectContaining({ title: 'Undid creation of test.py' }),
          ),
        );
      } finally {
        leaveHost();
      }
    },
  );
});

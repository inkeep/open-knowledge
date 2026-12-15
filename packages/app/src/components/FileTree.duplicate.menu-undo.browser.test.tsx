import type { FileOpsCapabilities } from '@inkeep/openknowledge-core';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { isMacOS } from '@tiptap/core';
import type { MouseEventHandler, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { sentFileChange } from '@/lib/keyed-file-change.test-helper';
import type { Notice } from '@/lib/toast';
import {
  callBrainFilesByFetch,
  trashRestoreEntryId,
} from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  fixtureId,
  namespaceListingResponse,
  parseNamespaceRequest,
} from './file-tree-namespace.test-helper';
import type { FileEntry } from './file-tree-utils';

type MenuItemProps = {
  children?: ReactNode;
  checked?: boolean;
  disabled?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  onClick?: () => void;
  [key: string]: unknown;
};

function PassThrough({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

function MenuItem({
  children,
  checked,
  disabled,
  onCheckedChange,
  onClick,
  variant: _variant,
  ...props
}: MenuItemProps) {
  const handleClick = () => {
    onCheckedChange?.(!checked);
    onClick?.();
  };
  if (checked !== undefined) {
    return (
      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={checked}
        disabled={disabled}
        onClick={handleClick}
        {...props}
      >
        {children}
      </button>
    );
  }
  return (
    <button type="button" role="menuitem" disabled={disabled} onClick={handleClick} {...props}>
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

const toastMock = vi.fn<(notice: Notice) => void>();
const toastSuccessMock = vi.fn<(notice: Notice) => void>();
const toastErrorMock = vi.fn<(notice: Notice) => void>();
const addPageMock = vi.fn(() => {});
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
    docName: 'notes/source.mdx',
    docExt: '.mdx',
    size: 1,
    modified: '2026-05-18T00:00:00.000Z',
  },
  {
    kind: 'asset',
    path: 'images/logo.png',
    assetExt: '.png',
    mediaKind: 'image',
    referencedBy: ['notes/source.mdx'],
    size: 1,
    modified: '2026-05-18T00:00:00.000Z',
  } as FileEntry,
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
  private readonly onChange: () => void;

  constructor(path: string, directory: boolean, onChange: () => void = () => {}) {
    this.path = path;
    this.directory = directory;
    this.onChange = onChange;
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
    this.onChange();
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
  resetPathHistory: string[][] = [];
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
    this.resetPathHistory.push([...paths]);
    this.items.clear();
    for (const path of paths) {
      this.items.set(path, new StubItem(path, path.endsWith('/'), () => this.notify()));
    }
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
    this.items.set(path, new StubItem(path, path.endsWith('/'), () => this.notify()));
  }

  scrollToPath() {}
  move() {}
  remove() {}
}

let model = new StubModel();
let treeOptions: {
  dragAndDrop: {
    canDrag: (paths: readonly string[]) => boolean;
    canDrop: (context: { draggedPaths: readonly string[]; target: unknown }) => boolean;
  };
  renaming: {
    canRename: (item: { path: string }) => boolean;
    onRename: (event: { sourcePath: string; destinationPath: string; isFolder: boolean }) => void;
  };
};
let menuItem: { kind: 'file' | 'directory'; path: string };
let closeMenuMock = vi.fn(() => {});
let duplicateResponse: unknown;
let duplicateStatus = 200;
let duplicateGate: Promise<void> | null = null;
let duplicateFetchError: Error | null = null;
let fetchCalls: FetchCall[] = [];
let extraDocuments: FileEntry[] = [];
let renameReplies: Array<{ status: number; body: unknown }> = [];
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function duplicateCalls() {
  return fetchCalls.filter((call) => call.url === 'brain:duplicateItem');
}

function renamePathCalls() {
  return fetchCalls.filter((call) => call.url === '/api/rename-path');
}

function deletePathCalls() {
  return fetchCalls.filter((call) => call.url === '/api/delete-path');
}

function restoreCalls() {
  return fetchCalls.filter((call) => trashRestoreEntryId(call.url) !== null);
}

function requestBody(call: FetchCall | undefined): unknown {
  return sentFileChange(call?.init?.body);
}

let deletePathReply: { readonly body: unknown; readonly status: number } = {
  body: { deletedDocNames: [], trashEntryId: null },
  status: 200,
};

function makeFetchMock() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    fetchCalls.push({ url, init });
    const namespaceRequest = parseNamespaceRequest(url, init);
    if (namespaceRequest)
      return namespaceListingResponse(
        namespaceRequest,
        listingOf([...DOCUMENTS, ...extraDocuments]).entries,
      );
    if (/\/v1\/brains\/[^/]+$/.test(url)) {
      return jsonResponse({
        kind: 'local',
        id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
        name: 'Notes',
        folder: '/tmp/open-knowledge',
      });
    }
    if (url === '/api/delete-path')
      return jsonResponse(deletePathReply.body, deletePathReply.status);
    const id = trashRestoreEntryId(url);
    if (id !== null) {
      return jsonResponse({
        entry: {
          id,
          kind: 'document',
          path: 'notes/source copy.mdx',
          deletedAt: new Date(1).toISOString(),
          createdAt: new Date(1).toISOString(),
          expiresAt: new Date(2).toISOString(),
          bytes: 1,
          fileCount: 1,
        },
        restoredPath: 'notes/source copy.mdx',
        filesMissing: false,
      });
    }
    if (url === '/api/rename-path') {
      const reply = renameReplies.shift();
      if (reply) return jsonResponse(reply.body, reply.status);
      return jsonResponse({ renamed: [], renamedAssets: [], rewrittenDocs: [] });
    }
    if (url === 'brain:duplicateItem') {
      if (duplicateGate) await duplicateGate;
      if (duplicateFetchError) throw duplicateFetchError;
      const dup = duplicateResponse as { kind?: string; path?: string } | undefined;
      if (duplicateStatus === 200 && dup?.kind === 'folder' && typeof dup.path === 'string') {
        extraDocuments = [
          { kind: 'folder', path: dup.path, size: 0, modified: '2026-05-18T00:00:00.000Z' },
        ];
      }
      if (duplicateStatus === 200 && dup?.kind === 'asset' && typeof dup.path === 'string') {
        extraDocuments = [
          {
            kind: 'asset',
            path: dup.path,
            assetExt: '.png',
            mediaKind: 'image',
            referencedBy: [],
            size: 1,
            modified: '2026-05-18T00:00:00.000Z',
          } as FileEntry,
        ];
      }
      return jsonResponse(duplicateResponse, duplicateStatus);
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
}

vi.doMock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  const { renderedNotice } = await import('@/test-utils/rendered-message.test-helper');
  return {
    ...actual,
    toast: {
      ...actual.toast,

      show: (notice: Notice) => {
        if (notice.tone === undefined) toastMock(renderedNotice(notice));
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

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({
      activeDocName: 'notes/source.mdx',
      activeTarget: { kind: 'doc', target: 'notes/source.mdx', docName: 'notes/source.mdx' },
      closeTabs: closeTabsMock,
      closeDocument: closeDocumentMock,
      isNewTabActive: false,
      openTarget: openTargetMock,
      prewarm: () => {},
      reconcileLocalRemoval: reconcileLocalRemovalMock,
      reconcileLocalRename: reconcileLocalRenameMock,
      poolEntries: [],
    }),
  };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    usePageList: () => pageListDouble({ addPage: addPageMock }),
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
    OpenInAgentContextSubmenu: () => (
      <button type="button" role="menuitem" data-testid="file-tree-menu-open-in-agent">
        Open with AI
      </button>
    ),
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
    DeleteConfirmationDialog: () => <div data-testid="delete-confirmation-dialog" />,
  };
});

let throughPublicApi = false;
vi.doMock('@/lib/brain-api-fetch', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/brain-api-fetch')>('@/lib/brain-api-fetch');
  return {
    ...actual,
    brainApiFetch: (url: string, init?: RequestInit) =>
      throughPublicApi ? actual.brainApiFetch(url, init) : fetch(url, init),
    callBrainFiles: (...call: Parameters<typeof actual.callBrainFiles>) =>
      (throughPublicApi ? actual.callBrainFiles : callBrainFilesByFetch)(...call),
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
    useFileTree: (options: typeof treeOptions) => {
      treeOptions = options;
      return { model };
    },
    FileTree: ({
      renderContextMenu,
      onClickCapture,
      onMouseMove,
      onMouseLeave,
      'data-state': dataState,
    }: {
      renderContextMenu?: (
        item: typeof menuItem,
        context: { close: typeof closeMenuMock },
      ) => ReactNode;
      onClickCapture?: MouseEventHandler<HTMLDivElement>;
      onMouseMove?: MouseEventHandler<HTMLDivElement>;
      onMouseLeave?: MouseEventHandler<HTMLDivElement>;
      'data-state'?: string;
    }) => (
      <div
        data-testid="fake-pierre-tree"
        data-state={dataState}
        role="tree"
        onClickCapture={onClickCapture}
        onMouseMove={onMouseMove}
        onMouseLeave={onMouseLeave}
      >
        <button type="button" data-testid="tree-focus-target">
          Focus target
        </button>
        {renderContextMenu?.(menuItem, { close: closeMenuMock })}
      </div>
    ),
  };
});

const { FileTree } = await import('./FileTree');
const { __resetDocIdentityCapabilityStoreForTests, setStoreOwnsDocIdentity } = await import(
  '@/lib/doc-identity-capability-store'
);
const {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} = await import('@/lib/file-ops-capability-store');
const { duplicateUnavailableHint, duplicateUnavailableMessage, fileOpUnavailableMessage } =
  await import('@/lib/file-op-gating');
const { setBrainRuntime } = await import('@/lib/runtime-profile');
const { __resetServerCapabilitiesStoreForTests } = await import('@/lib/server-capabilities-store');
const { __resetContentTrashForTests, setContentTrashRetentionDays } = await import(
  '@/lib/content-trash'
);

function renderFileTree() {
  return renderWithI18n(<FileTree />);
}

async function revealAssetFolder() {
  await waitFor(() => expect(model.getItem('images/')).not.toBeNull());
  act(() => model.getItem('images/')?.expand());
  await waitFor(() => expect(model.getItem('images/logo.png')).not.toBeNull());
}

function setStoreWithoutDuplicate(): void {
  setStoreOwnsDocIdentity(true);
  setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, duplicate: false }, true);
}

function setServerWithoutAssetDuplicate(): void {
  const { assetDuplicate: _omitted, ...withoutAssetDuplicate } = DISK_FILE_OPS_CAPABILITIES;
  setFileOpsCapabilities(withoutAssetDuplicate, false);
}

const ASSET_COPY_RESPONSE = {
  kind: 'asset',
  path: 'images/logo copy.png',
  duplicatedDocNames: [],
} as const;

describe('FileTree duplicate action runtime behavior', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    model = new StubModel();
    menuItem = { kind: 'file', path: 'notes/source.mdx' };
    closeMenuMock = vi.fn(() => {});
    duplicateResponse = {
      kind: 'file',
      path: 'notes/source copy.mdx',
      duplicatedDocNames: ['notes/source copy.mdx'],
    };
    duplicateStatus = 200;
    duplicateGate = null;
    duplicateFetchError = null;
    fetchCalls = [];
    extraDocuments = [];
    deletePathReply = { body: { deletedDocNames: [], trashEntryId: null }, status: 200 };
    globalThis.fetch = makeFetchMock() as unknown as typeof fetch;
    toastSuccessMock.mockClear();
    toastErrorMock.mockClear();
    addPageMock.mockClear();
    openTargetMock.mockClear();
    notifySidebarFileSelectedMock.mockClear();
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    consoleWarnSpy.mockRestore();
    __resetDocIdentityCapabilityStoreForTests();
    __resetFileOpsCapabilityStoreForTests();
    __resetServerCapabilitiesStoreForTests();
    setBrainRuntime(false);
    throughPublicApi = false;
    (window as unknown as { okDesktop?: unknown }).okDesktop = undefined;
  });

  test('asset context menu keeps path actions, suppresses document-only actions and greys Duplicate on a server without asset Duplicate', async () => {
    act(() => setServerWithoutAssetDuplicate());
    menuItem = { kind: 'file', path: 'images/logo.png' };
    renderFileTree();
    await revealAssetFolder();

    const duplicate = (await screen.findByRole('menuitem', {
      name: duplicateUnavailableMessage(),
    })) as HTMLButtonElement;
    expect(screen.queryByTestId('file-tree-menu-open-in-agent')).toBeNull();
    expect(duplicate.disabled).toBe(true);
    expect(duplicate.textContent).toContain(duplicateUnavailableHint());
    expect(screen.getByRole('menuitem', { name: /rename/i })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /^delete/i })).toBeTruthy();
    expect(screen.queryByTestId('file-tree-menu-show-hidden-files')).toBeNull();
    expect(screen.getByRole('menuitem', { name: /copy path/i })).toBeTruthy();
  });

  test('asset context menu Duplicate posts the asset, inserts an asset row and selects it with the asset pulse', async () => {
    duplicateResponse = ASSET_COPY_RESPONSE;
    menuItem = { kind: 'file', path: 'images/logo.png' };
    const user = userEvent.setup();
    renderFileTree();
    await revealAssetFolder();

    const duplicate = (await screen.findByRole('menuitem', {
      name: /duplicate/i,
    })) as HTMLButtonElement;
    expect(duplicate.disabled).toBe(false);
    expect(duplicate.getAttribute('aria-label')).toBeNull();
    fetchCalls = [];
    await user.click(duplicate);

    await waitFor(() => expect(duplicateCalls()).toHaveLength(1));
    expect(sentFileChange(duplicateCalls()[0]?.init?.body)).toEqual({
      kind: 'asset',
      path: 'images/logo.png',
      id: fixtureId('asset', 'images/logo.png'),
    });
    await waitFor(() => expect(model.getItem('images/logo copy.png')).not.toBeNull());
    expect(model.getItem('images/logo copy.png')?.isDirectory()).toBe(false);
    expect(model.getItem('images/logo copy.png/')).toBeNull();
    expect(addPageMock).not.toHaveBeenCalled();
    expect(openTargetMock).toHaveBeenCalledWith(
      {
        kind: 'asset',
        target: 'images/logo copy.png',
        assetPath: 'images/logo copy.png',
        mediaKind: 'image',
      },
      { disposition: 'preview', consumeActiveNewTab: true },
    );
    expect(window.location.hash).toBe('#/__asset__/images/logo%20copy.png');
    expect(toastSuccessMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'File duplicated', description: 'images/logo copy.png' }),
    );
  });

  test('an asset row greys the verb the server refuses and keeps the one it grants', async () => {
    menuItem = { kind: 'file', path: 'images/logo.png' };
    act(() =>
      setFileOpsCapabilities(
        { ...DISK_FILE_OPS_CAPABILITIES, assetRename: false, assetDelete: true },
        true,
      ),
    );
    renderFileTree();
    await revealAssetFolder();

    const rename = (await screen.findByRole('menuitem', {
      name: fileOpUnavailableMessage('rename'),
    })) as HTMLButtonElement;
    expect(rename.disabled).toBe(true);
    expect(rename.textContent).toContain(duplicateUnavailableHint());
    const remove = screen.getByRole('menuitem', { name: /^delete/i }) as HTMLButtonElement;
    expect(remove.disabled).toBe(false);
    expect(remove.textContent).not.toContain(duplicateUnavailableHint());

    expect(treeOptions.dragAndDrop.canDrag(['images/logo.png'])).toBe(false);
    expect(treeOptions.renaming.canRename({ path: 'images/logo.png' })).toBe(false);
    expect(treeOptions.dragAndDrop.canDrag(['notes/source.mdx'])).toBe(true);
    expect(treeOptions.renaming.canRename({ path: 'notes/source.mdx' })).toBe(true);
  });

  test('an asset row greys every asset verb on a server that names none of the asset capabilities', async () => {
    menuItem = { kind: 'file', path: 'images/logo.png' };
    const withoutAssetVerbs: Record<string, boolean> = { ...DISK_FILE_OPS_CAPABILITIES };
    delete withoutAssetVerbs.assetRename;
    delete withoutAssetVerbs.assetDelete;
    delete withoutAssetVerbs.assetDuplicate;
    act(() => setFileOpsCapabilities(withoutAssetVerbs as FileOpsCapabilities, true));
    renderFileTree();
    await revealAssetFolder();

    const rename = (await screen.findByRole('menuitem', {
      name: fileOpUnavailableMessage('rename'),
    })) as HTMLButtonElement;
    expect(rename.disabled).toBe(true);
    const remove = screen.getByRole('menuitem', {
      name: fileOpUnavailableMessage('delete'),
    }) as HTMLButtonElement;
    expect(remove.disabled).toBe(true);
    const duplicate = screen.getByRole('menuitem', {
      name: fileOpUnavailableMessage('assetDuplicate'),
    }) as HTMLButtonElement;
    expect(duplicate.disabled).toBe(true);

    expect(treeOptions.dragAndDrop.canDrag(['images/logo.png'])).toBe(false);
    expect(treeOptions.renaming.canRename({ path: 'images/logo.png' })).toBe(false);
  });

  test('context-menu Duplicate greys with the reason in its accessible name on a store-backed server', async () => {
    act(() => setStoreWithoutDuplicate());
    const user = userEvent.setup();
    renderFileTree();

    const duplicate = (await screen.findByRole('menuitem', {
      name: duplicateUnavailableMessage(),
    })) as HTMLButtonElement;
    expect(duplicate.disabled).toBe(true);
    expect(duplicate.textContent).toContain(duplicateUnavailableHint());

    fetchCalls = [];
    await user.click(duplicate, { force: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(duplicateCalls()).toHaveLength(0);
  });

  test('context-menu Duplicate carries no hint and no refusal label on a disk-backed server', async () => {
    renderFileTree();

    const duplicate = (await screen.findByRole('menuitem', {
      name: /duplicate/i,
    })) as HTMLButtonElement;
    expect(duplicate.disabled).toBe(false);
    expect(duplicate.getAttribute('aria-label')).toBeNull();
    expect(duplicate.textContent).not.toContain(duplicateUnavailableHint());
  });
});

describe('FileTree file operation undo and redo in a brain with a trash', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  function pressFileOpChord(redo = false): void {
    fireEvent.keyDown(document.body, {
      key: redo ? 'Z' : 'z',
      shiftKey: redo,
      ...(isMacOS() ? { metaKey: true } : { ctrlKey: true }),
    });
  }

  function renamed(fromPath: string, toPath: string) {
    return {
      status: 200,
      body: { renamed: [{ fromPath, toPath }], renamedAssets: [] },
    };
  }

  beforeEach(() => {
    model = new StubModel();
    menuItem = { kind: 'file', path: 'notes/source.mdx' };
    closeMenuMock = vi.fn(() => {});
    duplicateResponse = {
      kind: 'file',
      path: 'notes/source copy.mdx',
      duplicatedDocNames: ['notes/source copy.mdx'],
    };
    duplicateStatus = 200;
    duplicateGate = null;
    duplicateFetchError = null;
    fetchCalls = [];
    extraDocuments = [];
    renameReplies = [];
    deletePathReply = { body: { deletedDocNames: [], trashEntryId: null }, status: 200 };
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
    __resetDocIdentityCapabilityStoreForTests();
    __resetFileOpsCapabilityStoreForTests();
  });

  async function renameSourceToIdeas(): Promise<void> {
    renderFileTree();
    await waitFor(() => expect(model.getItem('notes/source.mdx')).not.toBeNull());
    renameReplies = [renamed('notes/source.mdx', 'notes/ideas.mdx')];
    act(() => {
      treeOptions.renaming.onRename({
        sourcePath: 'notes/source.mdx',
        destinationPath: 'notes/ideas.mdx',
        isFolder: false,
      });
    });
    await waitFor(() => expect(renamePathCalls()).toHaveLength(1));
    expect(requestBody(renamePathCalls()[0])).toEqual({
      kind: 'file',
      fromPath: 'notes/source.mdx',
      toPath: 'notes/ideas.mdx',
      id: fixtureId('document', 'notes/source.mdx'),
    });
  }

  test('Cmd/Ctrl+Z renames a page back and Shift+Cmd/Ctrl+Z renames it forward again', async () => {
    await renameSourceToIdeas();

    renameReplies = [renamed('notes/ideas.mdx', 'notes/source.mdx')];
    pressFileOpChord();
    await waitFor(() => expect(renamePathCalls()).toHaveLength(2));
    expect(requestBody(renamePathCalls()[1])).toEqual({
      kind: 'file',
      fromPath: 'notes/ideas.mdx',
      toPath: 'notes/source.mdx',
      id: fixtureId('document', 'notes/source.mdx'),
    });
    await waitFor(() =>
      expect(toastSuccessMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Undid rename of source.mdx' }),
      ),
    );

    renameReplies = [renamed('notes/source.mdx', 'notes/ideas.mdx')];
    pressFileOpChord(true);
    await waitFor(() => expect(renamePathCalls()).toHaveLength(3));
    expect(requestBody(renamePathCalls()[2])).toEqual({
      kind: 'file',
      fromPath: 'notes/source.mdx',
      toPath: 'notes/ideas.mdx',
      id: fixtureId('document', 'notes/source.mdx'),
    });
    await waitFor(() =>
      expect(toastSuccessMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Redid rename of source.mdx' }),
      ),
    );
  });

  test('a rename back that the server refuses names the item and leaves nothing to redo', async () => {
    await renameSourceToIdeas();

    renameReplies = [
      {
        status: 409,
        body: {
          type: 'urn:openknowledge:error:conflict',
          title: 'notes/source.mdx already exists',
          status: 409,
        },
      },
    ];
    pressFileOpChord();
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Couldn't undo the change to source.mdx: notes/source.mdx already exists",
        }),
      ),
    );
    pressFileOpChord(true);
    pressFileOpChord();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(renamePathCalls()).toHaveLength(2);
    expect(toastSuccessMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Undid rename of source.mdx' }),
    );
  });

  test('Cmd/Ctrl+Z moves a duplicate into the trash and Shift+Cmd/Ctrl+Z restores it', async () => {
    const user = userEvent.setup();
    deletePathReply = { body: { deletedDocNames: [], trashEntryId: 'copy-entry' }, status: 200 };
    renderFileTree();
    await user.click(await screen.findByRole('menuitem', { name: /duplicate/i }));
    await waitFor(() => expect(model.getItem('notes/source copy.mdx')).not.toBeNull());

    pressFileOpChord();
    await waitFor(() => expect(deletePathCalls()).toHaveLength(1));
    expect(requestBody(deletePathCalls()[0])).toEqual({
      kind: 'file',
      path: 'notes/source copy.mdx',
    });
    await waitFor(() =>
      expect(toastSuccessMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Undid creation of source copy.mdx' }),
      ),
    );

    pressFileOpChord(true);
    await waitFor(() => expect(restoreCalls()).toHaveLength(1));
    expect(trashRestoreEntryId(restoreCalls()[0]?.url ?? '')).toBe('copy-entry');
    await waitFor(() =>
      expect(toastSuccessMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Redid creation of source copy.mdx' }),
      ),
    );
  });
});

import { act, cleanup, screen, waitFor } from '@testing-library/react';
import {
  createElement,
  type MouseEventHandler,
  type ReactNode,
  useLayoutEffect,
  useRef,
} from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { emitDocumentsChanged } from '@/lib/documents-events';
import {
  OK_SIDEBAR_DRAG_MIME,
  parseSidebarDragPayload,
  parseThisWindowSidebarDragPayload,
  thisWindowSidebarDragPayload,
} from '@/lib/sidebar-drag';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';
import type { FileEntry } from './file-tree-utils';

let pierreRefusesRowDrag = false;
let treeSelectionChange: ((selectedPaths: readonly string[]) => void) | undefined;
const openTargetMock = vi.fn((..._args: unknown[]) => {});

function PassThrough({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

const DOCUMENTS: FileEntry[] = [
  { kind: 'folder', path: 'notes', size: 0, modified: '2026-05-18T00:00:00.000Z' },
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

class StubItem {
  expanded = false;
  selected = false;
  constructor(
    readonly path: string,
    private readonly directory: boolean,
  ) {}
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
  startRenaming = vi.fn(() => {});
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
  add(path: string) {
    this.items.set(path, new StubItem(path, path.endsWith('/')));
  }
  move() {}
  remove() {}
  subscribe() {
    return () => {};
  }
  onMutation() {
    return () => {};
  }
  isSearchOpen() {
    return false;
  }
}

let model = new StubModel();
let listedDocuments: FileEntry[] = DOCUMENTS;
let listingRevision = 1;
let menuItem: { kind: 'file' | 'directory'; path: string };
let closeMenuMock = vi.fn(() => {});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeFetchMock() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const namespaceRequest = parseNamespaceRequest(url, init);
    if (namespaceRequest)
      return namespaceListingResponse(namespaceRequest, listedDocuments, {
        revision: listingRevision,
      });
    if (/\/v1\/brains\/[^/]+$/.test(url)) {
      return jsonResponse({
        kind: 'local',
        id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
        name: 'Notes',
        folder: '/tmp/open-knowledge',
      });
    }
    return jsonResponse({});
  });
}

vi.doMock('next-themes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next-themes')>();
  return { ...actual, useTheme: () => ({ resolvedTheme: 'light' }) };
});

vi.doMock('@/lib/share/clipboard-adapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/share/clipboard-adapter')>();
  return { ...actual, scheduleClipboardWrite: async () => {} };
});

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({
      activeDocName: 'notes/source.mdx',
      activeTarget: { kind: 'doc', target: 'notes/source.mdx', docName: 'notes/source.mdx' },
      closeTabs: () => {},
      closeDocument: () => {},
      isNewTabActive: false,
      openTarget: openTargetMock,
      prewarm: () => {},
      reconcileLocalRemoval: async () => {},
      reconcileLocalRename: async () => {},
    }),
  };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    usePageList: () =>
      pageListDouble({
        pages: new Set(['notes/source.mdx', 'notes/added.md']),
        pageExtensions: new Map([['notes/source.mdx', '.mdx']]),
      }),
  };
});

vi.doMock('./FileSidebarProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./FileSidebarProvider')>();
  return { ...actual, useFileSidebar: () => ({ notifySidebarFileSelected: () => {} }) };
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
    useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true as const }) }),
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
  return { ...actual, cancelHoverPrewarm: () => {}, scheduleHoverPrewarm: () => {} };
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
  return { ...actual, Dialog: PassThrough };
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
  return { ...actual, DeleteConfirmationDialog: () => null };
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

function PierreTreeDragSurface() {
  const hostRef = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const shadow = host.attachShadow({ mode: 'open' });
    const row = document.createElement('div');
    row.dataset.itemPath = 'notes/source.mdx';
    row.dataset.itemType = 'file';
    row.dataset.testid = 'fake-pierre-tree-row';
    row.draggable = true;
    row.textContent = 'source.mdx';
    shadow.append(row);

    function handlePierreDragStart(dragEvent: DragEvent) {
      if (pierreRefusesRowDrag) {
        dragEvent.preventDefault();
        return;
      }
      if (!dragEvent.dataTransfer) return;
      dragEvent.dataTransfer.effectAllowed = 'move';
      dragEvent.dataTransfer.dropEffect = 'move';
      dragEvent.dataTransfer.setData('text/plain', 'notes/source.mdx');
    }

    row.addEventListener('dragstart', handlePierreDragStart);
    return () => row.removeEventListener('dragstart', handlePierreDragStart);
  }, []);

  return createElement('ok-file-tree', { ref: hostRef });
}

vi.doMock('@pierre/trees/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/trees/react')>();
  return {
    ...actual,
    useFileTree: (options: { onSelectionChange?: (selectedPaths: readonly string[]) => void }) => {
      treeSelectionChange = options.onSelectionChange;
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
      <>
        <PierreTreeDragSurface />
        <div
          data-testid="fake-pierre-tree"
          role="tree"
          onClickCapture={onClickCapture}
          onMouseMove={onMouseMove}
          onMouseLeave={onMouseLeave}
        >
          {renderContextMenu?.(menuItem, { close: closeMenuMock })}
        </div>
      </>
    ),
  };
});

const { FileTree } = await import('./FileTree');

function renderFileTree() {
  return renderWithI18n(<FileTree />);
}

function sidebarDragEvent(type: string, dataTransfer: DataTransfer): DragEvent {
  return new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer });
}

async function renderDragReadyFileTree() {
  const rendered = renderFileTree();
  await screen.findByTestId('fake-pierre-tree');
  const row = rendered.container
    .querySelector('ok-file-tree')
    ?.shadowRoot?.querySelector<HTMLElement>('[data-testid="fake-pierre-tree-row"]');
  if (!row) throw new Error('the sidebar must render a draggable row');
  await waitFor(() => {
    const probe = new DataTransfer();
    row.dispatchEvent(sidebarDragEvent('dragstart', probe));
    expect(probe.getData(OK_SIDEBAR_DRAG_MIME)).not.toBe('');
  });
  return { ...rendered, row };
}

let consoleLogSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  model = new StubModel();
  listedDocuments = DOCUMENTS;
  listingRevision = 1;
  menuItem = { kind: 'file', path: 'notes/source.mdx' };
  closeMenuMock = vi.fn(() => {});
  pierreRefusesRowDrag = false;
  treeSelectionChange = undefined;
  openTargetMock.mockClear();
  vi.stubGlobal('fetch', makeFetchMock());
  consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.unstubAllGlobals();
  consoleLogSpy.mockRestore();
});

describe('FileTree sidebar row drag', () => {
  test('publishes a pane-compatible sidebar payload after Pierre initializes its row drag', async ({
    onTestFinished,
  }) => {
    const { row } = await renderDragReadyFileTree();
    let dragStart: {
      payload: ReturnType<typeof parseSidebarDragPayload>;
      effectAllowed: string | undefined;
    } | null = null;
    const listening = new AbortController();
    onTestFinished(() => listening.abort());
    window.addEventListener(
      'dragstart',
      (event) => {
        dragStart = {
          payload: parseSidebarDragPayload(event.dataTransfer),
          effectAllowed: event.dataTransfer?.effectAllowed,
        };
      },
      { signal: listening.signal },
    );
    const box = row.getBoundingClientRect();
    expect(box.width).toBeGreaterThan(24);
    expect(box.height).toBeGreaterThan(0);

    await userEvent.dragAndDrop(row, row, {
      sourcePosition: { x: 2, y: box.height / 2 },
      targetPosition: { x: 24, y: box.height / 2 },
    });

    expect(dragStart).toMatchObject({
      payload: { v: 2, kind: 'doc', path: 'notes/source.mdx' },
      effectAllowed: 'copyMove',
    });
  });

  test("a sidebar drag stays this window's drag while the file list refreshes, until the drag ends", async () => {
    const { row } = await renderDragReadyFileTree();

    const dataTransfer = new DataTransfer();
    act(() => {
      row.dispatchEvent(sidebarDragEvent('dragstart', dataTransfer));
    });
    expect(parseThisWindowSidebarDragPayload(dataTransfer)).toMatchObject({
      kind: 'doc',
      path: 'notes/source.mdx',
    });

    listingRevision = 2;
    listedDocuments = [
      ...DOCUMENTS,
      {
        kind: 'document',
        docName: 'notes/added.md',
        docExt: '.md',
        size: 1,
        modified: '2026-05-18T00:00:00.000Z',
      },
    ];
    act(() => {
      emitDocumentsChanged(['files']);
    });
    await waitFor(() => expect(model.getItem('notes/added.md')).not.toBeNull());

    expect(parseThisWindowSidebarDragPayload(dataTransfer)).toMatchObject({
      kind: 'doc',
      path: 'notes/source.mdx',
    });

    act(() => {
      window.dispatchEvent(sidebarDragEvent('drop', dataTransfer));
    });
    await waitFor(() => expect(parseThisWindowSidebarDragPayload(dataTransfer)).toBeNull());
  });

  test('a row drag the tree refuses to start leaves no sidebar drag from this window', async () => {
    pierreRefusesRowDrag = true;
    const { row } = await renderDragReadyFileTree();

    const dataTransfer = new DataTransfer();
    let dragStarted = true;
    act(() => {
      dragStarted = row.dispatchEvent(sidebarDragEvent('dragstart', dataTransfer));
    });

    expect(dragStarted).toBe(false);
    expect(parseSidebarDragPayload(dataTransfer)).toMatchObject({ kind: 'doc' });
    expect(thisWindowSidebarDragPayload()).toBeNull();
    expect(parseThisWindowSidebarDragPayload(dataTransfer)).toBeNull();
  });

  test("a sidebar drag stops being this window's drag when the sidebar unmounts mid-drag", async () => {
    const { row, unmount } = await renderDragReadyFileTree();
    act(() => {
      row.dispatchEvent(sidebarDragEvent('dragstart', new DataTransfer()));
    });
    expect(thisWindowSidebarDragPayload()).not.toBeNull();

    unmount();

    expect(thisWindowSidebarDragPayload()).toBeNull();
  });

  test("a sidebar drop stops being this window's drag when the file list refreshes before the drop's deferred clear runs", async () => {
    const { row } = await renderDragReadyFileTree();
    const dataTransfer = new DataTransfer();
    act(() => {
      row.dispatchEvent(sidebarDragEvent('dragstart', dataTransfer));
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    act(() => {
      window.dispatchEvent(sidebarDragEvent('drop', dataTransfer));
    });
    expect(vi.getTimerCount()).toBe(1);
    vi.useRealTimers();
    expect(thisWindowSidebarDragPayload()).not.toBeNull();

    listingRevision = 2;
    listedDocuments = [
      ...DOCUMENTS,
      {
        kind: 'document',
        docName: 'notes/added.md',
        docExt: '.md',
        size: 1,
        modified: '2026-05-18T00:00:00.000Z',
      },
    ];
    act(() => {
      emitDocumentsChanged(['files']);
    });
    await waitFor(() => expect(model.getItem('notes/added.md')).not.toBeNull());

    expect(thisWindowSidebarDragPayload()).toBeNull();
  });

  test('selecting a row after the tree refused to drag it opens the row', async () => {
    pierreRefusesRowDrag = true;
    const { row } = await renderDragReadyFileTree();
    act(() => {
      row.dispatchEvent(sidebarDragEvent('dragstart', new DataTransfer()));
    });
    if (!treeSelectionChange) throw new Error('the tree must receive a selection handler');
    const selectRow = treeSelectionChange;

    await act(async () => {
      selectRow(['notes/source.mdx']);
    });

    expect(openTargetMock).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'doc', docName: 'notes/source.mdx' }),
      expect.anything(),
    );
  });

  test('selecting a row while it is being dragged does not open it', async () => {
    const { row } = await renderDragReadyFileTree();
    act(() => {
      row.dispatchEvent(sidebarDragEvent('dragstart', new DataTransfer()));
    });
    if (!treeSelectionChange) throw new Error('the tree must receive a selection handler');
    const selectRow = treeSelectionChange;

    await act(async () => {
      selectRow(['notes/source.mdx']);
    });

    expect(openTargetMock).not.toHaveBeenCalled();
  });
});

describe('FileTree context-menu Share action', () => {
  test('an asset row does not show Share (no shareable doc path)', async () => {
    menuItem = { kind: 'file', path: 'images/logo.png' };
    renderFileTree();

    await screen.findByText('Copy path');
    expect(screen.queryByTestId('file-tree-menu-share')).toBeNull();
  });

  test('Git-backed Share is absent', async () => {
    renderFileTree();

    await screen.findByText('Copy path');
    expect(screen.queryByTestId('file-tree-menu-share')).toBeNull();
  });
});

expectPageListDoublesToConform('usePageList');

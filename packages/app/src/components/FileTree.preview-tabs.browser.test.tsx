import { i18n } from '@lingui/core';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement, type MouseEventHandler, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { PersonalSettingsTestProvider } from '@/test-utils/personal-settings.test-helper';
import {
  fixtureId,
  namespaceListingResponse,
  parseNamespaceRequest,
} from './file-tree-namespace.test-helper';

i18n.load('en', {});
i18n.activate('en');

function PassThrough({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

const DOCUMENTS = [
  {
    kind: 'document',
    docName: 'note',
    docExt: '.md',
    size: 1,
    modified: '2026-07-28T00:00:00.000Z',
  },
  {
    kind: 'folder',
    path: 'docs',
    size: 0,
    modified: '2026-07-28T00:00:00.000Z',
    hasChildren: true,
  },
];

let previewTabsEnabled = true;
let renderedSelectedPath: string | null = null;
let selectionChange: ((selectedPaths: readonly string[]) => void) | null = null;
const openTargetMock = vi.fn(() => {});
const notifySidebarFileSelectedMock = vi.fn(() => {});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function makeFetchMock() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const namespaceRequest = parseNamespaceRequest(url, init);
    if (namespaceRequest) return namespaceListingResponse(namespaceRequest, DOCUMENTS);
    if (/\/v1\/brains\/[^/]+$/.test(url)) {
      return jsonResponse({
        kind: 'local',
        id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
        name: 'Notes',
        folder: '/tmp/open-knowledge',
      });
    }
    return jsonResponse({ ok: true });
  });
}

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

  move() {}

  remove() {}
}

const model = new StubModel();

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
      activeDocName: null,
      activeTarget: null,
      closeTabs: vi.fn(() => {}),
      closeDocument: vi.fn(() => {}),
      isNewTabActive: false,
      openTarget: openTargetMock,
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
    usePageList: () => pageListDouble({ pages: new Set(['note']), addPage: vi.fn(() => {}) }),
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
    useHandoffDispatch: () => ({ dispatch: vi.fn(async () => ({ ok: true as const })) }),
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
vi.doMock('@/components/ui/base-button', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/base-button')>();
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
vi.doMock('@/components/ui/base-dropdown-menu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/base-dropdown-menu')>();
  return {
    ...actual,
    DropdownMenu: PassThrough,
    DropdownMenuContent: PassThrough,
    DropdownMenuItem: PassThrough,
    DropdownMenuSeparator: () => <hr />,
    DropdownMenuSub: PassThrough,
    DropdownMenuSubContent: PassThrough,
    DropdownMenuSubTrigger: PassThrough,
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
    useFileTree: (options: { onSelectionChange?: (selectedPaths: readonly string[]) => void }) => {
      selectionChange = options.onSelectionChange ?? null;
      return { model };
    },
    FileTree: ({
      onClickCapture,
      onDoubleClickCapture,
    }: {
      onClickCapture?: MouseEventHandler<HTMLDivElement>;
      onDoubleClickCapture?: MouseEventHandler<HTMLDivElement>;
    }) => (
      <div
        data-testid="fake-pierre-tree"
        role="tree"
        onClickCapture={onClickCapture}
        onDoubleClickCapture={onDoubleClickCapture}
      >
        {createElement('ok-file-tree', {
          ref: (host: HTMLElement | null) => {
            if (host === null || renderedSelectedPath === null) return;
            const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
            shadow.innerHTML = `<div aria-selected="true" data-item-path="${renderedSelectedPath}"></div>`;
          },
        })}
        <div
          role="treeitem"
          aria-label="note.md"
          data-item-path="note.md"
          data-item-type="file"
          aria-selected="false"
          tabIndex={-1}
        >
          note.md
          <input data-testid="rename-input" defaultValue="note.md" />
        </div>
        <div
          role="treeitem"
          data-item-path="docs/"
          data-item-type="folder"
          aria-selected="false"
          tabIndex={-1}
        >
          docs/
        </div>
        <div
          data-testid="sticky-docs"
          data-item-path="docs/"
          data-item-type="folder"
          data-file-tree-sticky-row="true"
          data-file-tree-sticky-path="docs/"
          tabIndex={-1}
        >
          docs/
        </div>
      </div>
    ),
  };
});

const promoteTabMock = vi.fn(() => {});
vi.doMock('@/editor/preview-tab-promotion', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/preview-tab-promotion')>();
  return {
    ...actual,
    requestPreviewTabPromotionForTab: promoteTabMock,
  };
});

const { FileTree } = await import('./FileTree');
await import('./file-tree-listing-sources');
await import('@inkeep/openknowledge-core/public-api');
const { readManagedHashHistoryEntry } = await import('@/lib/doc-hash');

describe('FileTree preview-tab activation', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    previewTabsEnabled = true;
    model.items.clear();
    model.selectedPaths = [];
    openTargetMock.mockClear();
    notifySidebarFileSelectedMock.mockClear();
    window.location.hash = '';
    globalThis.fetch = makeFetchMock() as unknown as typeof fetch;
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    consoleWarnSpy.mockRestore();
  });

  test.each([
    ['enabled', true, 'preview'],
    ['disabled', false, 'permanent'],
  ] as const)(
    'opens document and folder rows as %s tabs without dropping hash or selection notifications',
    async (_state, enabled, disposition) => {
      previewTabsEnabled = enabled;
      render(
        <PersonalSettingsTestProvider settings={{ 'editor.previewTabs': previewTabsEnabled }}>
          <FileTree />
        </PersonalSettingsTestProvider>,
      );

      await screen.findByTestId('fake-pierre-tree');
      await waitFor(() => expect(model.getItem('docs/')).not.toBeNull());

      fireEvent.click(screen.getByRole('treeitem', { name: 'note.md' }));

      await waitFor(() =>
        expect(openTargetMock).toHaveBeenNthCalledWith(
          1,
          { kind: 'doc', target: 'note', docName: 'note' },
          { itemId: fixtureId('document', 'note.md'), disposition, consumeActiveNewTab: true },
        ),
      );
      expect(window.location.hash).toBe('#/note.md');
      expect(readManagedHashHistoryEntry(window.history.state)).toEqual({ disposition });
      expect(notifySidebarFileSelectedMock).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole('treeitem', { name: 'docs/' }));

      await waitFor(() =>
        expect(openTargetMock).toHaveBeenNthCalledWith(
          2,
          { kind: 'folder', target: 'docs', folderPath: 'docs' },
          { itemId: fixtureId('folder', 'docs'), disposition, consumeActiveNewTab: true },
        ),
      );
      expect(window.location.hash).toBe('#/docs/');
      expect(readManagedHashHistoryEntry(window.history.state)).toEqual({ disposition });
      expect(notifySidebarFileSelectedMock).toHaveBeenCalledTimes(2);
    },
  );

  test('leaves a click on a pinned folder header to the tree, so it collapses instead of reopening', async () => {
    render(
      <PersonalSettingsTestProvider settings={{ 'editor.previewTabs': previewTabsEnabled }}>
        <FileTree />
      </PersonalSettingsTestProvider>,
    );

    await screen.findByTestId('fake-pierre-tree');
    await waitFor(() => expect(model.getItem('docs/')).not.toBeNull());

    fireEvent.click(screen.getByTestId('sticky-docs'));

    await Promise.resolve();
    expect(openTargetMock).not.toHaveBeenCalled();
    expect(window.location.hash).toBe('');
  });
});

describe('FileTree double-click promotes the previewed row', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    previewTabsEnabled = true;
    model.items.clear();
    model.selectedPaths = [];
    openTargetMock.mockClear();
    promoteTabMock.mockClear();
    notifySidebarFileSelectedMock.mockClear();
    window.location.hash = '';
    globalThis.fetch = makeFetchMock() as unknown as typeof fetch;
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    consoleWarnSpy.mockRestore();
  });

  async function renderTree() {
    render(
      <PersonalSettingsTestProvider settings={{ 'editor.previewTabs': previewTabsEnabled }}>
        <FileTree />
      </PersonalSettingsTestProvider>,
    );
    await screen.findByTestId('fake-pierre-tree');
    await waitFor(() => expect(model.getItem('docs/')).not.toBeNull());
  }

  test('double-clicking a file row promotes its tab, addressed by tab id not row path', async () => {
    await renderTree();

    fireEvent.doubleClick(screen.getByRole('treeitem', { name: 'note.md' }));

    await waitFor(() => expect(promoteTabMock).toHaveBeenCalledWith('note'));
  });

  test('a single click does not promote — that is what keeps preview provisional', async () => {
    await renderTree();

    fireEvent.click(screen.getByRole('treeitem', { name: 'note.md' }));

    await waitFor(() => expect(openTargetMock).toHaveBeenCalled());
    expect(promoteTabMock).not.toHaveBeenCalled();
  });

  test('double-clicking a folder row promotes nothing', async () => {
    await renderTree();

    fireEvent.doubleClick(screen.getByRole('treeitem', { name: 'docs/' }));

    expect(promoteTabMock).not.toHaveBeenCalled();
  });

  test('double-clicking the pinned folder header promotes nothing', async () => {
    await renderTree();

    fireEvent.doubleClick(screen.getByTestId('sticky-docs'));

    expect(promoteTabMock).not.toHaveBeenCalled();
  });

  test('a modified-key double-click promotes nothing', async () => {
    await renderTree();

    fireEvent.doubleClick(screen.getByRole('treeitem', { name: 'note.md' }), { metaKey: true });
    fireEvent.doubleClick(screen.getByRole('treeitem', { name: 'note.md' }), { shiftKey: true });

    expect(promoteTabMock).not.toHaveBeenCalled();
  });

  test('a non-primary-button double-click promotes nothing', async () => {
    await renderTree();

    fireEvent.doubleClick(screen.getByRole('treeitem', { name: 'note.md' }), { button: 2 });

    expect(promoteTabMock).not.toHaveBeenCalled();
  });

  test('double-clicking inside the inline rename field promotes nothing', async () => {
    await renderTree();

    fireEvent.doubleClick(screen.getByTestId('rename-input'));

    expect(promoteTabMock).not.toHaveBeenCalled();
  });
});

describe('FileTree selection events against a stale rendered selection', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    previewTabsEnabled = true;
    renderedSelectedPath = null;
    selectionChange = null;
    model.items.clear();
    model.selectedPaths = [];
    openTargetMock.mockClear();
    window.location.hash = '';
    globalThis.fetch = makeFetchMock() as unknown as typeof fetch;
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    renderedSelectedPath = null;
    consoleWarnSpy.mockRestore();
  });

  async function renderTree() {
    render(
      <PersonalSettingsTestProvider settings={{ 'editor.previewTabs': previewTabsEnabled }}>
        <FileTree />
      </PersonalSettingsTestProvider>,
    );
    await screen.findByTestId('fake-pierre-tree');
    await waitFor(() => expect(model.getItem('docs/')).not.toBeNull());
  }

  test('opens the newly selected row while the rendered tree still marks the previous row', async () => {
    renderedSelectedPath = 'note.md';
    await renderTree();

    selectionChange?.(['docs/']);

    await waitFor(() =>
      expect(openTargetMock).toHaveBeenCalledWith(
        { kind: 'folder', target: 'docs', folderPath: 'docs' },
        { itemId: fixtureId('folder', 'docs'), disposition: 'preview', consumeActiveNewTab: true },
      ),
    );
    expect(openTargetMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'doc', docName: 'note' }),
      expect.anything(),
    );
    expect(window.location.hash).toBe('#/docs/');
  });

  test('keeps the rendered row when it names the same document as the selection', async () => {
    renderedSelectedPath = 'note.md';
    await renderTree();

    selectionChange?.(['note']);

    await waitFor(() =>
      expect(openTargetMock).toHaveBeenCalledWith(
        { kind: 'doc', target: 'note', docName: 'note' },
        {
          itemId: fixtureId('document', 'note.md'),
          disposition: 'preview',
          consumeActiveNewTab: true,
        },
      ),
    );
  });
});

expectPageListDoublesToConform('usePageList');

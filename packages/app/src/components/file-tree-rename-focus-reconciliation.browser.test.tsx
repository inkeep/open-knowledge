import { act, cleanup, waitFor } from '@testing-library/react';
import type { MouseEventHandler, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { sentFileChange } from '@/lib/keyed-file-change.test-helper';
import { dismissRenameLinkRepair } from '@/lib/rename-link-repair';
import { RenamePathReceiptSchema } from '@/lib/rename-path-receipt';
import type { Notice } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  fixtureId,
  namespaceListingResponse,
  parseNamespaceRequest,
} from './file-tree-namespace.test-helper';
import type { FileEntry } from './file-tree-utils';

function PassThrough({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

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

const INITIAL_DOCUMENTS: FileEntry[] = [
  {
    kind: 'document',
    docName: 'aaa.md',
    docExt: '.md',
    size: 1,
    modified: '2026-05-22T00:00:00.000Z',
  },
  {
    kind: 'document',
    docName: 'foo.md',
    docExt: '.md',
    size: 1,
    modified: '2026-05-22T00:00:00.000Z',
  },
  {
    kind: 'document',
    docName: 'zzz.md',
    docExt: '.md',
    size: 1,
    modified: '2026-05-22T00:00:00.000Z',
  },
];

interface FetchCall {
  url: string;
  init?: RequestInit;
}

class StubItem {
  expanded = false;
  selected = false;
  focusCount = 0;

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

  focus() {
    this.focusCount += 1;
  }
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
    if (this.focusedPath == null) return -1;
    const paths = Array.from(this.items.keys());
    return paths.indexOf(this.focusedPath);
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
      this.items.set(path, new StubItem(path, path.endsWith('/'), () => this.notify()));
    }
    if (this.focusedPath != null && !this.items.has(this.focusedPath)) {
      this.focusedPath = paths.length > 0 ? paths[0] : null;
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

  move(source: string, dest: string) {
    const item = this.items.get(source);
    if (item == null) {
      throw new Error(`Source path does not exist: "${source}"`);
    }
    if (this.items.has(dest)) {
      throw new Error(`Destination already exists: "${dest}"`);
    }
    if (this.focusedPath === source) {
      this.focusedPath = dest;
    }
    this.selectedPaths = this.selectedPaths.map((p) => (p === source ? dest : p));
    this.items.delete(source);
    this.items.set(dest, new StubItem(dest, item.isDirectory(), () => this.notify()));
  }

  remove(path: string) {
    this.items.delete(path);
    if (this.focusedPath === path) {
      this.focusedPath = null;
    }
  }

  focusPath(path: string) {
    this.focusedPath = path;
  }
}

let model = new StubModel();
let capturedOptions: unknown = null;
let documentsFetchResult: FileEntry[] = INITIAL_DOCUMENTS;
let renameResponseBody: unknown = {
  renamed: [{ fromPath: 'foo.md', toPath: 'bar.md' }],
  renamedAssets: [],
  rewrittenDocs: [],
  skippedDocs: [],
  linksNotRewritten: null,
};
let renameStatus = 200;
let fetchCalls: FetchCall[] = [];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeFetchMock() {
  const movedFolders = new Map<string, string>();
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    fetchCalls.push({ url, init });
    const namespaceRequest = parseNamespaceRequest(url, init);
    if (namespaceRequest)
      return namespaceListingResponse(
        namespaceRequest,
        listingOf([
          ...documentsFetchResult,
          ...Array.from(movedFolders, ([path, folderId]) => ({ kind: 'folder', path, folderId })),
        ]).entries,
      );
    if (/\/v1\/brains\/[^/]+$/.test(url)) {
      return jsonResponse({
        kind: 'local',
        id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
        name: 'Notes',
        folder: '/tmp/open-knowledge',
      });
    }
    if (url === 'brain:moveItem') {
      if (renameStatus === 200) {
        const result = RenamePathReceiptSchema.parse(renameResponseBody);
        const body = JSON.parse(String(init?.body)) as {
          kind: string;
          fromPath: string;
          toPath: string;
        };
        if (body.kind === 'folder')
          movedFolders.set(body.toPath, fixtureId('folder', body.fromPath));
        documentsFetchResult = documentsFetchResult.map((entry) => {
          if (entry.kind !== 'document') return entry;
          if (body.kind === 'folder' && entry.docName.startsWith(`${body.fromPath}/`))
            return { ...entry, docName: body.toPath + entry.docName.slice(body.fromPath.length) };
          const renamed = result.renamed.find((mapping) => mapping.fromPath === entry.docName);
          return renamed === undefined ? entry : { ...entry, docName: renamed.toPath };
        });
      }
      return jsonResponse(renameResponseBody, renameStatus);
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
}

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
  return { ...actual, useTheme: () => ({ resolvedTheme: 'light' }) };
});

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({
      activeDocName: 'foo.md',
      openTabs: ['foo.md', 'notes/a.md', 'notes/b.md', 'notes/missing.md'],
      providerPool: {
        localDocumentIds: async () =>
          new Map([
            ['notes/closed.md', fixtureId('document', 'notes/closed.md')],
            ['notes/b.md', fixtureId('document', 'original/b.md')],
          ]),
      },
      poolEntries: [],
      activeTarget: { kind: 'doc', target: 'foo.md', docName: 'foo.md' },
      closeTabs: closeTabsMock,
      closeDocument: closeDocumentMock,
      isNewTabActive: false,
      openTarget: openTargetMock,
      prewarm: () => {},
      reconcileLocalRename: reconcileLocalRenameMock,
      reconcileLocalRemoval: reconcileLocalRemovalMock,
    }),
  };
});

vi.doMock('@/lib/documents-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/documents-fetch')>()),
  fetchDocumentListShared: async ({ fresh }: { fresh?: boolean } = {}) => {
    const directory = fresh ? 'essays' : 'notes';
    const listed = listingOf([
      ...['a', 'b', 'closed'].map((name) => ({
        kind: 'document',
        docId: fixtureId('document', `notes/${name}.md`),
        docName: `${directory}/${name}.md`,
        path: `${directory}/${name}.md`,
      })),
      {
        kind: 'document',
        docId: fixtureId('document', 'original/b.md'),
        docName: 'outside/b.md',
        path: 'outside/b.md',
      },
    ]);
    return { listed, entries: listed.entries, request: 1 };
  },
}));

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    usePageList: () =>
      pageListDouble({
        addPage: addPageMock,
      }),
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
  return { ...actual, useInstalledAgents: () => ({ states: {} }) };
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
  return { ...actual, OpenInAgentContextSubmenu: () => null };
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

vi.doMock('@pierre/trees/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/trees/react')>();
  return {
    ...actual,
    useFileTree: (options: unknown) => {
      capturedOptions = options;
      return { model };
    },
    FileTree: ({
      onClickCapture,
      onMouseMove,
      onMouseLeave,
    }: {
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
      />
    ),
  };
});

const { FileTree } = await import('./FileTree');

interface RenameEvent {
  sourcePath: string;
  destinationPath: string;
  isFolder: boolean;
}

function simulatePierreCommitRename(
  source: string,
  extensionlessDest: string,
  isFolder: boolean,
): void {
  const options = capturedOptions as { renaming?: { onRename?: (e: RenameEvent) => void } } | null;
  const onRename = options?.renaming?.onRename;
  if (!onRename) {
    throw new Error('onRename callback missing from captured Pierre options');
  }
  onRename({ sourcePath: source, destinationPath: extensionlessDest, isFolder });
  model.move(source, extensionlessDest);
}

describe('FileTree post-rename Pierre/React store reconciliation', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    model = new StubModel();
    model.resetPaths(['aaa.md', 'foo.md', 'zzz.md']);
    capturedOptions = null;
    documentsFetchResult = INITIAL_DOCUMENTS;
    renameResponseBody = {
      renamed: [{ fromPath: 'foo.md', toPath: 'bar.md' }],
      renamedAssets: [],
      rewrittenDocs: [],
      skippedDocs: [],
      linksNotRewritten: null,
    };
    renameStatus = 200;
    fetchCalls = [];
    vi.stubGlobal('fetch', makeFetchMock());
    toastSuccessMock.mockClear();
    toastErrorMock.mockClear();
    addPageMock.mockClear();
    openTargetMock.mockClear();
    notifySidebarFileSelectedMock.mockClear();
    reconcileLocalRenameMock.mockClear();
    reconcileLocalRemovalMock.mockClear();
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    dismissRenameLinkRepair();
    vi.unstubAllGlobals();
    consoleWarnSpy.mockRestore();
  });

  test('PRIMARY — after applyRenamedDocuments settles, model focusedPath is the canonical with-extension form', async () => {
    renderWithI18n(<FileTree />);

    await waitFor(() => {
      expect(capturedOptions).not.toBeNull();
    });
    await waitFor(() => {
      expect(model.getItem('foo.md')).not.toBeNull();
    });

    model.focusPath('foo.md');
    model.selectedPaths = ['foo.md'];
    expect(model.getFocusedPath()).toBe('foo.md');
    expect(model.getSelectedPaths()).toEqual(['foo.md']);

    fetchCalls = [];
    simulatePierreCommitRename('foo.md', 'bar', false);

    await waitFor(() => {
      expect(model.getFocusedPath()).toBe('bar.md');
    });
    expect(model.getSelectedPaths()).toEqual(['bar.md']);
    expect(addPageMock).toHaveBeenCalledWith('bar.md', '.md');
  });

  test('renaming a page to Published.MDX settles its row at the Published.mdx path the server stored', async () => {
    renameResponseBody = {
      renamed: [{ fromPath: 'foo.md', toPath: 'Published.mdx' }],
      renamedAssets: [],
      rewrittenDocs: [],
      skippedDocs: [],
      linksNotRewritten: null,
    };
    renderWithI18n(<FileTree />);
    await waitFor(() => {
      expect(capturedOptions).not.toBeNull();
    });
    await waitFor(() => {
      expect(model.getItem('foo.md')).not.toBeNull();
    });

    simulatePierreCommitRename('foo.md', 'Published.MDX', false);

    await waitFor(() => {
      expect(addPageMock).toHaveBeenCalledWith('Published.mdx', '.mdx');
    });
    expect(model.getFocusedPath()).toBe('Published.mdx');
    expect(model.getItem('Published.MDX')).toBeNull();
  });

  test('a rename whose answer names a link-rewrite reason this version does not know still applies the rename', async () => {
    renameResponseBody = {
      renamed: [{ fromPath: 'foo.md', toPath: 'bar.md' }],
      renamedAssets: [],
      rewrittenDocs: [],
      skippedDocs: [{ path: 'aaa.md', reason: 'locked-by-review' }],
      linksNotRewritten: { reason: 'quota-exceeded', detail: 'The rewrite stopped.' },
    };
    renderWithI18n(<FileTree />);
    await waitFor(() => {
      expect(model.getItem('foo.md')).not.toBeNull();
    });
    model.focusPath('foo.md');
    model.selectedPaths = ['foo.md'];

    simulatePierreCommitRename('foo.md', 'bar', false);

    await waitFor(() => {
      expect(model.getFocusedPath()).toBe('bar.md');
    });
    expect(addPageMock).toHaveBeenCalledWith('bar.md', '.md');
    expect(consoleWarnSpy).not.toHaveBeenCalledWith(
      '[parse-server-response] schema drift:',
      'rename-path',
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  test('SECONDARY — a forced post-rename resetPaths preserves focus on the renamed row (not the index-0 fallback)', async () => {
    renderWithI18n(<FileTree />);

    await waitFor(() => {
      expect(capturedOptions).not.toBeNull();
    });
    await waitFor(() => {
      expect(model.getItem('foo.md')).not.toBeNull();
    });

    model.focusPath('foo.md');
    expect(model.getFocusedIndex()).toBe(1);

    simulatePierreCommitRename('foo.md', 'bar', false);

    await waitFor(() => {
      expect(model.getFocusedPath()).toBe('bar.md');
    });

    model.resetPaths(['aaa.md', 'bar.md', 'zzz.md']);

    expect(model.getFocusedPath()).toBe('bar.md');
    expect(model.getFocusedIndex()).toBe(1);
  });

  test('waits for local rename reconciliation before adding the destination page or resetting the tree', async () => {
    const reconciliation = Promise.withResolvers<void>();
    reconcileLocalRenameMock.mockImplementation(() => reconciliation.promise);
    renderWithI18n(<FileTree />);

    await waitFor(() => {
      expect(capturedOptions).not.toBeNull();
      expect(model.getItem('foo.md')).not.toBeNull();
    });

    simulatePierreCommitRename('foo.md', 'bar', false);

    await waitFor(() => {
      expect(reconcileLocalRenameMock).toHaveBeenCalledWith({
        renamed: [{ fromPath: 'foo.md', toPath: 'bar.md' }],
        renamedFolders: [],
        renamedAssets: [],
        additionalRemovedDocNames: [],
      });
    });
    expect(addPageMock).not.toHaveBeenCalled();
    expect(model.getItem('bar.md')).toBeNull();

    reconciliation.resolve();

    await waitFor(() => {
      expect(addPageMock).toHaveBeenCalledWith('bar.md', '.md');
      expect(model.getItem('bar.md')).not.toBeNull();
    });
  });

  test('DRAG_DROP — Pierre store already canonical post-drop; reconciliation guard short-circuits without throwing', async () => {
    renameResponseBody = {
      renamed: [{ fromPath: 'foo.md', toPath: 'subfolder/foo.md' }],
      renamedAssets: [],
      rewrittenDocs: [],
      skippedDocs: [],
      linksNotRewritten: null,
    };

    renderWithI18n(<FileTree />);

    await waitFor(() => {
      expect(capturedOptions).not.toBeNull();
    });
    await waitFor(() => {
      expect(model.getItem('foo.md')).not.toBeNull();
    });

    model.focusPath('foo.md');
    model.move('foo.md', 'subfolder/foo.md');
    expect(model.getFocusedPath()).toBe('subfolder/foo.md');

    const options = capturedOptions as {
      renaming?: { onRename?: (e: RenameEvent) => void };
    } | null;
    const onRename = options?.renaming?.onRename;
    if (!onRename) {
      throw new Error('onRename callback missing');
    }
    onRename({ sourcePath: 'foo.md', destinationPath: 'subfolder/foo.md', isFolder: false });

    await waitFor(() => {
      expect(addPageMock).toHaveBeenCalledWith('subfolder/foo.md', '.md');
    });

    expect(model.getFocusedPath()).toBe('subfolder/foo.md');
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  test('DESTINATION_OCCUPIED — canonical destination already in the store; reconciliation short-circuits instead of throwing', async () => {
    documentsFetchResult = [
      ...INITIAL_DOCUMENTS,
      {
        kind: 'document',
        docName: 'bar.md',
        docExt: '.md',
        size: 1,
        modified: '2026-05-22T00:00:00.000Z',
      },
    ];

    renderWithI18n(<FileTree />);

    await waitFor(() => {
      expect(capturedOptions).not.toBeNull();
    });
    await waitFor(() => {
      expect(model.getItem('foo.md')).not.toBeNull();
    });
    await waitFor(() => {
      expect(model.getItem('bar.md')).not.toBeNull();
    });

    model.focusPath('foo.md');
    simulatePierreCommitRename('foo.md', 'bar', false);

    await waitFor(() => {
      expect(addPageMock).toHaveBeenCalledWith('bar.md', '.md');
    });
    expect(model.getItem('bar.md')).not.toBeNull();
    expect(model.getFocusedPath()).toBe('bar.md');
    expect(model.getItem('bar')).toBeNull();
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  test('FOLDER_CASCADE — children pre-canonical in Pierre store; reconciliation guard short-circuits per child', async () => {
    renameResponseBody = {
      renamed: [],
      renamedAssets: [],
      rewrittenDocs: [],
      skippedDocs: [],
      linksNotRewritten: null,
    };
    documentsFetchResult = [
      {
        kind: 'document',
        docName: 'notes/a.md',
        docExt: '.md',
        size: 1,
        modified: '2026-05-22T00:00:00.000Z',
      },
      {
        kind: 'document',
        docName: 'notes/b.md',
        docExt: '.md',
        size: 1,
        modified: '2026-05-22T00:00:00.000Z',
      },
    ];

    renderWithI18n(<FileTree />);

    await waitFor(() => {
      expect(capturedOptions).not.toBeNull();
    });
    await waitFor(() => {
      expect(model.getItem('notes/')).not.toBeNull();
    });
    act(() => model.getItem('notes/')?.expand());
    await waitFor(() => {
      expect(model.getItem('notes/a.md')).not.toBeNull();
      expect(model.getItem('notes/b.md')).not.toBeNull();
    });

    model.focusPath('notes/a.md');
    model.move('notes/a.md', 'essays/a.md');
    model.move('notes/b.md', 'essays/b.md');
    expect(model.getFocusedPath()).toBe('essays/a.md');

    const options = capturedOptions as {
      renaming?: { onRename?: (e: RenameEvent) => void };
    } | null;
    const onRename = options?.renaming?.onRename;
    if (!onRename) {
      throw new Error('onRename callback missing');
    }
    onRename({ sourcePath: 'notes/', destinationPath: 'essays/', isFolder: true });

    await waitFor(() => {
      expect(addPageMock).toHaveBeenCalledWith('essays/a.md', '.md');
    });

    expect(reconcileLocalRenameMock).toHaveBeenCalledWith(
      expect.objectContaining({
        renamed: expect.arrayContaining([
          { fromPath: 'notes/a.md', toPath: 'essays/a.md' },
          { fromPath: 'notes/closed.md', toPath: 'essays/closed.md' },
        ]),
      }),
    );
    expect(addPageMock.mock.calls).toHaveLength(2);
    expect(model.getFocusedPath()).toBe('essays/a.md');
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  test('STRANDED_DOCS — a failed rename naming stranded documents surfaces them beside the server title', async () => {
    renameStatus = 500;
    renameResponseBody = {
      type: 'urn:openknowledge:error:storage-error',
      title: 'The file was renamed but the pages linking to it were not updated.',
      status: 500,
      strandedDocs: ['aaa.md', 'zzz.md'],
      assetPath: 'notes/sunset.png',
    };

    renderWithI18n(<FileTree />);
    await waitFor(() => {
      expect(capturedOptions).not.toBeNull();
    });
    await waitFor(() => {
      expect(model.getItem('foo.md')).not.toBeNull();
    });

    simulatePierreCommitRename('foo.md', 'bar', false);

    await waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalled();
    });
    const message = String(toastErrorMock.mock.calls[0]?.[0].title);
    expect(message).toContain('The file was renamed but the pages linking to it were not updated.');
    expect(message).toContain('The file is at notes/sunset.png');
    expect(message).toContain('aaa.md, zzz.md');
  });

  test('STRANDED_DOCS — a failed rename with no stranded list shows only the server title', async () => {
    renameStatus = 409;
    renameResponseBody = {
      type: 'urn:openknowledge:error:doc-already-exists',
      title: 'Document already exists.',
      status: 409,
    };

    renderWithI18n(<FileTree />);
    await waitFor(() => {
      expect(capturedOptions).not.toBeNull();
    });
    await waitFor(() => {
      expect(model.getItem('foo.md')).not.toBeNull();
    });

    simulatePierreCommitRename('foo.md', 'bar', false);

    await waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalled();
    });
    expect(toastErrorMock.mock.calls[0]?.[0].title).toBe('Document already exists.');
  });

  test('NULL_SOURCE — server returns fromPath absent from current state; source==null guard short-circuits', async () => {
    renameResponseBody = {
      renamed: [{ fromPath: 'nonexistent.md', toPath: 'whatever.md' }],
      renamedAssets: [],
      rewrittenDocs: [],
      skippedDocs: [],
      linksNotRewritten: null,
    };

    renderWithI18n(<FileTree />);
    await waitFor(() => {
      expect(capturedOptions).not.toBeNull();
    });
    await waitFor(() => {
      expect(model.getItem('foo.md')).not.toBeNull();
    });

    model.focusPath('foo.md');
    model.selectedPaths = ['foo.md'];
    const focusBefore = model.getFocusedPath();
    const itemsBefore = Array.from(model.items.keys()).sort();

    const options = capturedOptions as {
      renaming?: { onRename?: (e: RenameEvent) => void };
    } | null;
    const onRename = options?.renaming?.onRename;
    if (!onRename) {
      throw new Error('onRename callback missing');
    }
    onRename({
      sourcePath: 'nonexistent.md',
      destinationPath: 'whatever',
      isFolder: false,
    });

    await waitFor(() => {
      expect(addPageMock).toHaveBeenCalledWith('whatever.md', '.md');
    });

    expect(toastErrorMock).not.toHaveBeenCalled();
    expect(model.getFocusedPath()).toBe(focusBefore);
    expect(model.getSelectedPaths()).toEqual(['foo.md']);
    expect(Array.from(model.items.keys()).sort()).toEqual(itemsBefore);
  });
});

expectPageListDoublesToConform('usePageList');

describe('FileTree rename of a text document', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  function textDocument(docName: string): FileEntry {
    return { kind: 'document', docName, docExt: '', size: 1, modified: '2026-05-22T00:00:00.000Z' };
  }

  function renameBodies(): unknown[] {
    return fetchCalls
      .filter((call) => call.url === 'brain:moveItem')
      .map((call) => sentFileChange(call.init?.body));
  }

  async function renderTreeHolding(docName: string): Promise<void> {
    documentsFetchResult = [textDocument(docName)];
    renderWithI18n(<FileTree />);
    await waitFor(() => {
      expect(capturedOptions).not.toBeNull();
    });
    const folder = docName.includes('/') ? `${docName.slice(0, docName.lastIndexOf('/'))}/` : null;
    if (folder !== null) {
      await waitFor(() => {
        expect(model.getItem(folder)).not.toBeNull();
      });
      act(() => model.getItem(folder)?.expand());
    }
    await waitFor(() => {
      expect(model.getItem(docName)).not.toBeNull();
    });
  }

  beforeEach(() => {
    model = new StubModel();
    capturedOptions = null;
    renameStatus = 200;
    fetchCalls = [];
    vi.stubGlobal('fetch', makeFetchMock());
    toastErrorMock.mockClear();
    addPageMock.mockClear();
    reconcileLocalRenameMock.mockClear();
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    consoleWarnSpy.mockRestore();
  });

  test.each([
    { from: 'notes/app.ts', to: 'notes/app2.ts' },
    { from: 'Makefile', to: 'GNUmakefile' },
  ])(
    'renaming the text document $from to $to sends a document rename and registers it as a text document',
    async ({ from, to }) => {
      renameResponseBody = {
        renamed: [{ fromPath: from, toPath: to }],
        renamedAssets: [],
        rewrittenDocs: [],
        skippedDocs: [],
        linksNotRewritten: null,
      };
      await renderTreeHolding(from);

      fetchCalls = [];
      simulatePierreCommitRename(from, to, false);

      await waitFor(() => {
        expect(addPageMock).toHaveBeenCalledWith(to, '');
      });
      expect(renameBodies()).toEqual([
        { kind: 'file', fromPath: from, toPath: to, id: fixtureId('document', from) },
      ]);
      expect(toastErrorMock).not.toHaveBeenCalled();
    },
  );

  test('renaming the text document README.txt to README.md registers the page extension the rename produced', async () => {
    renameResponseBody = {
      renamed: [{ fromPath: 'README.txt', toPath: 'README.md' }],
      renamedAssets: [],
      rewrittenDocs: [],
      skippedDocs: [],
      linksNotRewritten: null,
    };
    await renderTreeHolding('README.txt');

    fetchCalls = [];
    simulatePierreCommitRename('README.txt', 'README.md', false);

    await waitFor(() => {
      expect(addPageMock).toHaveBeenCalledWith('README.md', '.md');
    });
    expect(renameBodies()).toEqual([
      {
        kind: 'file',
        fromPath: 'README.txt',
        toPath: 'README.md',
        id: fixtureId('document', 'README.txt'),
      },
    ]);
  });
});

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  callBrainFiles: (await import('@/test-utils/brain-api-fetch.test-helper')).callBrainFilesByFetch,
}));

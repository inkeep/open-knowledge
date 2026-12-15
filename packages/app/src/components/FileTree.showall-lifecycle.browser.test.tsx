import { cleanup, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import type { BrainListing } from '@/lib/brain-listing';
import { listingOf, listingRefused, listingUnreachable } from '@/lib/brain-listing.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { serveFolderListings } from './file-tree-namespace.test-helper';

function PassThrough({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

type FolderListing = () => BrainListing | Promise<BrainListing>;

let rootListing: FolderListing = () => listingOf([]);
let listingByFolder = new Map<string, FolderListing>();
const listedFolders: string[] = [];
let activeDocNameForTest: string | null = null;

const folderListings = serveFolderListings(async (folder) => {
  listedFolders.push(folder);
  const override = listingByFolder.get(folder);
  if (override) return (await override()).entries;
  if (folder === '') return (await rootListing()).entries;
  return [docEntry('notes/a.md')];
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function docEntry(path: string) {
  return {
    kind: 'document',
    docName: path,
    docExt: '.md',
    size: 1,
    modified: '2026-06-12T00:00:00.000Z',
  };
}

function folderEntry(path: string, hasChildren: boolean) {
  return {
    kind: 'folder',
    path,
    size: 0,
    modified: '2026-06-12T00:00:00.000Z',
    hasChildren,
  };
}

function makeFetchMock() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const listed = folderListings.answer(url, init);
    if (listed !== undefined) return listed;
    if (/\/v1\/brains\/[^/]+$/.test(url)) {
      return jsonResponse({
        kind: 'local',
        id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
        name: 'Notes',
        folder: '/tmp/ok',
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
    private readonly onChange: () => void = () => {},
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
    this.onChange();
  }
  collapse() {
    this.expanded = false;
    this.onChange();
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
  resetPaths(paths: string[], opts?: { initialExpandedPaths?: readonly string[] }) {
    this.items.clear();
    for (const path of paths) {
      this.items.set(path, new StubItem(path, path.endsWith('/'), () => this.notify()));
    }
    for (const path of opts?.initialExpandedPaths ?? []) {
      const item = this.items.get(path);
      if (item) item.expanded = true;
    }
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
    this.items.set(path, new StubItem(path, path.endsWith('/'), () => this.notify()));
  }
  move() {}
  remove() {}
}

const model = new StubModel();

vi.doMock('next-themes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next-themes')>();
  return { ...actual, useTheme: () => ({ resolvedTheme: 'light' }) };
});
vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({
      activeDocName: activeDocNameForTest,
      activeTarget: null,
      closeTabs: vi.fn(() => {}),
      closeDocument: vi.fn(() => {}),
      isNewTabActive: false,
      openTarget: vi.fn(() => {}),
      prewarm: () => {},
      reconcileLocalRemoval: vi.fn(async () => {}),
      reconcileLocalRename: vi.fn(async () => {}),
    }),
  };
});
vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return { ...actual, usePageList: () => pageListDouble({ addPage: vi.fn(() => {}) }) };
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
vi.doMock('@/components/ui/button', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/button')>();
  return {
    ...actual,
    Button: ({ children, ...props }: { children?: ReactNode; [k: string]: unknown }) => (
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
    useFileTree: () => ({ model }),
    FileTree: ({ header }: { header?: ReactNode }) => (
      <div data-testid="fake-pierre-tree" role="tree">
        {header}
      </div>
    ),
  };
});

const { FileTree } = await import('./FileTree');

describe('FileTree lazy folder failures', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    rootListing = () =>
      listingOf([
        folderEntry('capped', true),
        folderEntry('uncapped', true),
        docEntry('README.md'),
      ]);
    listingByFolder = new Map();
    listedFolders.length = 0;
    activeDocNameForTest = null;
    model.items.clear();
    model.listeners.clear();
    model.focusedPath = null;
    model.selectedPaths = [];
    vi.stubGlobal('fetch', makeFetchMock());
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    consoleWarnSpy.mockRestore();
  });

  async function renderSeededTree() {
    renderWithI18n(<FileTree />);
    await waitFor(() => expect(model.items.size).toBe(3));
  }

  test('a refused child fetch shows its problem and logs the folder-scoped diagnostic (QA-003)', async () => {
    await renderSeededTree();
    listingByFolder.set('uncapped', () => {
      throw listingRefused('Folder walk failed', 500);
    });
    model.getItem('uncapped/')?.expand();

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent ?? '').toContain('Folder walk failed');
    });
    expect(screen.getByRole('alert').className).toContain('rounded-md');
    const scopedWarn = consoleWarnSpy.mock.calls.find(
      (call) =>
        typeof call[0] === 'string' &&
        call[0].includes('lazy folder children http error') &&
        call[1] === 'uncapped/',
    );
    expect(scopedWarn).toBeDefined();
  });

  test('a network-rejected child fetch logs the folder-scoped diagnostic (QA-022)', async () => {
    await renderSeededTree();
    listingByFolder.set('uncapped', () => {
      throw listingUnreachable();
    });
    model.getItem('uncapped/')?.expand();

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent ?? '').toContain('Could not reach server');
    });
    const networkWarn = consoleWarnSpy.mock.calls.find(
      (call) =>
        typeof call[0] === 'string' && call[0].includes('lazy folder children fetch failed'),
    );
    expect(networkWarn).toBeDefined();
  });
});

describe('FileTree showAll listing that fails on the network', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    rootListing = () => listingOf([]);
    listingByFolder = new Map();
    listedFolders.length = 0;
    activeDocNameForTest = null;
    model.items.clear();
    model.listeners.clear();
    model.focusedPath = null;
    model.selectedPaths = [];
    vi.stubGlobal('fetch', makeFetchMock());
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    consoleWarnSpy.mockRestore();
  });

  test('a FIRST seed listing that fails on the network shows an honest error state, then recovers (QA-025)', async () => {
    let seedRequests = 0;
    rootListing = () => {
      seedRequests += 1;
      if (seedRequests === 1) throw listingUnreachable();
      return listingOf([folderEntry('team', true), docEntry('README.md')]);
    };
    renderWithI18n(<FileTree />);

    await screen.findByText('Could not reach server');
    expect(screen.queryByTestId('fake-pierre-tree')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();

    folderListings.changed();
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(model.items.has('team/')).toBe(true));
    expect(model.items.has('README.md')).toBe(true);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('Could not reach server')).toBeNull();
  });

  test('a REFRESH listing that fails on the network raises the header alert over the intact tree, then recovers (QA-025)', async () => {
    let seedRequests = 0;
    rootListing = () => {
      seedRequests += 1;
      if (seedRequests === 2) throw listingUnreachable();
      return listingOf([folderEntry('team', true), docEntry('README.md')]);
    };
    renderWithI18n(<FileTree />);
    await waitFor(() => expect(model.items.has('team/')).toBe(true));

    folderListings.changed();
    window.dispatchEvent(new Event('focus'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent ?? '').toContain('Could not reach server');
    expect(model.items.has('team/')).toBe(true);
    expect(model.items.has('README.md')).toBe(true);

    folderListings.changed();
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(model.items.has('team/')).toBe(true);
  });
});

describe('FileTree showAll deep-link progressive drill-down', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    rootListing = () => listingOf([folderEntry('a', true)]);
    listingByFolder = new Map();
    listedFolders.length = 0;
    activeDocNameForTest = null;
    model.items.clear();
    model.listeners.clear();
    model.focusedPath = null;
    model.selectedPaths = [];
    vi.stubGlobal('fetch', makeFetchMock());
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    consoleWarnSpy.mockRestore();
  });

  test('opening a doc 3 levels deep auto-expands and lazily loads each ancestor level exactly once (QA-026)', async () => {
    activeDocNameForTest = 'a/b/c/doc';
    listingByFolder.set('a', () => listingOf([folderEntry('a/b', true)]));
    listingByFolder.set('a/b', () => listingOf([folderEntry('a/b/c', true)]));
    listingByFolder.set('a/b/c', () => listingOf([docEntry('a/b/c/doc.md')]));
    renderWithI18n(<FileTree />);

    await waitFor(() => expect(model.items.has('a/b/c/doc.md')).toBe(true));
    expect(model.getItem('a/')?.isExpanded()).toBe(true);
    expect(model.getItem('a/b/')?.isExpanded()).toBe(true);
    expect(model.getItem('a/b/c/')?.isExpanded()).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(listedFolders.filter((folder) => folder === 'a')).toHaveLength(1);
    expect(listedFolders.filter((folder) => folder === 'a/b')).toHaveLength(1);
    expect(listedFolders.filter((folder) => folder === 'a/b/c')).toHaveLength(1);
    expect(folderListings.listings.filter(({ recursive }) => recursive)).toEqual([]);

    const settledCount = listedFolders.length;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(listedFolders.length).toBe(settledCount);
  });
});

expectPageListDoublesToConform('usePageList');

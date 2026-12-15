import { cleanup, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import type { BrainListing } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { serveFolderListings } from './file-tree-namespace.test-helper';

function PassThrough({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

const documentsListingPlan: Array<() => BrainListing | Promise<BrainListing>> = [];
let documentsCallCount = 0;
let resolveTrailingDocuments: ((entries: unknown[]) => void) | null = null;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function deferredDocumentsListing(): Promise<BrainListing> {
  return new Promise((resolve) => {
    resolveTrailingDocuments = (entries: unknown[]) => resolve(listingOf(entries));
  });
}

const folderListings = serveFolderListings(async () => {
  documentsCallCount += 1;
  const next = documentsListingPlan.shift();
  if (next) return (await next()).entries;
  return [docEntry('fallback.md')];
});

function docEntry(path: string) {
  return {
    kind: 'document',
    docName: path,
    docExt: '.md',
    size: 1,
    modified: '2026-05-18T00:00:00.000Z',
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
  move() {}
  remove() {}
}

let model = new StubModel();

vi.doMock('next-themes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next-themes')>();
  return { ...actual, useTheme: () => ({ resolvedTheme: 'light' }) };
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

describe('FileTree superseded documents refresh', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    model = new StubModel();
    documentsListingPlan.length = 0;
    documentsCallCount = 0;
    resolveTrailingDocuments = null;
    vi.stubGlobal('fetch', makeFetchMock());
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    consoleWarnSpy.mockRestore();
  });

  test('initial load: a focus during the in-flight listing keeps the skeleton and starts no parallel request', async () => {
    documentsListingPlan.push(() => deferredDocumentsListing());
    renderWithI18n(<FileTree />);

    await waitFor(() => expect(documentsCallCount).toBe(1));
    expect(screen.getByRole('status', { name: /loading files/i })).toBeTruthy();

    folderListings.changed();
    window.dispatchEvent(new Event('focus'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(documentsCallCount).toBe(1);
    expect(screen.queryByText(/cannot read the server's answer/i)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/no files yet/i)).toBeNull();
    expect(screen.getByRole('status', { name: /loading files/i })).toBeTruthy();

    resolveTrailingDocuments?.([docEntry('a.md')]);
    await screen.findByTestId('fake-pierre-tree');
    expect(screen.queryByText(/cannot read the server's answer/i)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();

    const fetchFailedWarns = consoleWarnSpy.mock.calls.filter(
      (args) => typeof args[0] === 'string' && args[0].includes('[FileTree] fetch failed:'),
    );
    expect(fetchFailedWarns).toEqual([]);
  });

  test('after a successful load: a refresh requested mid-flight runs again and the fresh listing wins', async () => {
    documentsListingPlan.push(
      () => listingOf([docEntry('a.md')]),
      () => deferredDocumentsListing(),
      () => listingOf([docEntry('a.md'), docEntry('b.md')]),
      () => listingOf([docEntry('a.md'), docEntry('b.md')]),
    );
    renderWithI18n(<FileTree />);
    await screen.findByTestId('fake-pierre-tree');

    folderListings.changed();
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(documentsCallCount).toBe(2));

    folderListings.changed();
    emitDocumentsChanged(['files']);
    folderListings.changed();
    emitDocumentsChanged(['files']);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(documentsCallCount).toBe(2);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('fake-pierre-tree')).toBeTruthy();

    resolveTrailingDocuments?.([docEntry('stale.md')]);
    await waitFor(() => expect(documentsCallCount).toBeGreaterThanOrEqual(3));
    await waitFor(() => expect(model.items.has('b.md')).toBe(true));
    expect(model.items.has('stale.md')).toBe(false);
    expect(screen.queryByRole('alert')).toBeNull();

    const fetchFailedWarns = consoleWarnSpy.mock.calls.filter(
      (args) => typeof args[0] === 'string' && args[0].includes('[FileTree] fetch failed:'),
    );
    expect(fetchFailedWarns).toEqual([]);
  });
});

expectPageListDoublesToConform('usePageList');

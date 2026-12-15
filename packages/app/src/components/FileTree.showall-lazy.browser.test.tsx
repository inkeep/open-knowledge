import { I18nProvider } from '@lingui/react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { MouseEventHandler, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import type { BrainListing } from '@/lib/brain-listing';
import { listingOf, listingRefused, listingUnreachable } from '@/lib/brain-listing.test-helper';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { i18n } from '@/lib/i18n';
import { filesSettingsFixture } from '@/settings/root/files-settings-fixture.test-helper';
import { useSettingValue } from '@/settings/root/use-setting';
import { PersonalSettingsTestProvider } from '@/test-utils/personal-settings.test-helper';
import { renderWithQueryClient } from '@/test-utils/render-with-query-client.test-helper';
import { fixtureId, serveFolderListings } from './file-tree-namespace.test-helper';

function PassThrough({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

type FolderListing = (signal?: AbortSignal) => BrainListing | Promise<BrainListing>;

function folderKey(dir: string): string {
  return `files:${dir}`;
}

const ROOT_KEY = folderKey('');

let rootListing: FolderListing = () => listingOf([]);
let listingByKey = new Map<string, FolderListing>();
const listingRequests: string[] = [];

const folderListings = serveFolderListings(async (dir, signal) => {
  const key = folderKey(dir);
  listingRequests.push(key);
  const override = listingByKey.get(key);
  if (override) return (await override(signal)).entries;
  if (key === ROOT_KEY) return (await rootListing(signal)).entries;
  return [docEntry('notes/a.md')];
});

function recursiveListings() {
  return folderListings.listings.filter(({ recursive }) => recursive);
}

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

function assetEntry(path: string) {
  return {
    kind: 'asset',
    path,
    assetExt: path.split('.').pop() ?? 'file',
    mediaKind: null,
    size: 1,
    modified: '2026-06-12T00:00:00.000Z',
    referencedBy: [],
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
  const fallback = globalThis.fetch;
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
    return fallback(input, init);
  });
}

function TreeWithPreviewTabsDisabled() {
  return useSettingValue('editor.previewTabs') ? null : <FileTree />;
}

function treeWithI18n() {
  return (
    <I18nProvider i18n={i18n}>
      <FileTree />
    </I18nProvider>
  );
}

class StubItem {
  readonly path: string;
  private readonly directory: boolean;
  private readonly onChange: () => void;
  expanded = false;
  selected = false;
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
const openTargetMock = vi.fn(() => {});
let listedPages: ReturnType<typeof pageListDouble> | undefined;

vi.mock('next-themes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next-themes')>();
  return {
    ...actual,
    useTheme: () => ({ resolvedTheme: 'light' }),
  };
});
vi.mock('@/editor/DocumentContext', async (importOriginal) => {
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
vi.mock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    usePageList: () =>
      listedPages ??
      pageListDouble({
        pages: new Set(['LICENSE', 'README.md']),
        pageExtensions: new Map([['LICENSE', '']]),
        addPage: vi.fn(() => {}),
      }),
  };
});
vi.mock('./FileSidebarProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./FileSidebarProvider')>();
  return {
    ...actual,
    useFileSidebar: () => ({ notifySidebarFileSelected: vi.fn(() => {}) }),
  };
});
vi.mock('./handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/useInstalledAgents')>();
  return {
    ...actual,
    useInstalledAgents: () => ({ states: {} }),
  };
});
vi.mock('./handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/useHandoffDispatch')>();
  return {
    ...actual,
    buildFolderHandoffInput: () => null,
    buildHandoffInput: () => null,
    useHandoffDispatch: () => ({ dispatch: vi.fn(async () => ({ ok: true as const })) }),
  };
});
vi.mock('./handoff/OpenInAgentContextSubmenu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/OpenInAgentContextSubmenu')>();
  return {
    ...actual,
    OpenInAgentContextSubmenu: () => null,
  };
});
vi.mock('./sidebar-hover-prewarm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./sidebar-hover-prewarm')>();
  return {
    ...actual,
    cancelHoverPrewarm: () => {},
    scheduleHoverPrewarm: () => {},
  };
});
vi.mock('@/components/ui/dialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/dialog')>();
  return {
    ...actual,
    Dialog: PassThrough,
  };
});
vi.mock('@/components/ui/base-dropdown-menu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/base-dropdown-menu')>();
  return {
    ...actual,
    DropdownMenu: PassThrough,
    DropdownMenuCheckboxItem: PassThrough,
    DropdownMenuContent: PassThrough,
    DropdownMenuItem: PassThrough,
    DropdownMenuSeparator: () => <hr />,
    DropdownMenuSub: PassThrough,
    DropdownMenuSubContent: PassThrough,
    DropdownMenuSubTrigger: PassThrough,
    DropdownMenuTrigger: PassThrough,
  };
});
vi.mock('@/components/ui/skeleton', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/skeleton')>();
  return {
    ...actual,
    Skeleton: ({ className }: { className?: string }) => <span className={className} />,
  };
});
vi.mock('@/components/DeleteConfirmationDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/DeleteConfirmationDialog')>();
  return {
    ...actual,
    DeleteConfirmationDialog: () => null,
  };
});
vi.mock('@/components/NewItemDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/NewItemDialog')>();
  return {
    ...actual,
    NewItemDialog: () => null,
  };
});
vi.mock('@/components/use-selection-mirror', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/use-selection-mirror')>();
  return {
    ...actual,
    asDirectoryHandle: (item: StubItem | null) => (item?.isDirectory() ? item : null),
    useSelectionMirror: () => {},
  };
});
vi.mock('@pierre/trees', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/trees')>();
  return {
    ...actual,
    FILE_TREE_TAG_NAME: 'ok-file-tree',
    themeToTreeStyles: () => ({}),
  };
});
vi.mock('@pierre/trees/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/trees/react')>();
  return {
    ...actual,
    useFileTree: () => ({ model }),
    FileTree: ({
      header,
      onClickCapture,
    }: {
      header?: ReactNode;
      onClickCapture?: MouseEventHandler<HTMLDivElement>;
    }) => {
      return (
        <div data-testid="fake-pierre-tree" role="tree" onClickCapture={onClickCapture}>
          {header}
          {[...model.items.values()].map((item) => (
            // oxlint-disable-next-line jsx-a11y/click-events-have-key-events -- stub row standing in for Pierre's own row button; the keyboard path lives in the real library.
            <div
              key={item.path}
              role="treeitem"
              data-item-path={item.path}
              data-item-type={item.isDirectory() ? 'folder' : 'file'}
              aria-selected={model.selectedPaths.includes(item.path) ? 'true' : 'false'}
              tabIndex={-1}
              onClick={() => {
                if (!item.isDirectory()) return;
                if (item.isExpanded()) item.collapse();
                else item.expand();
              }}
            >
              {item.path}
            </div>
          ))}
        </div>
      );
    },
  };
});

const { FileTree } = await import('./FileTree');
const { attachRelaunchStateSubscribers, resetRelaunchStoreForTest } = await import(
  '@/lib/relaunch-store'
);

describe('FileTree showAll lazy root seed', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    rootListing = () => listingOf([]);
    listingByKey = new Map();
    listingRequests.length = 0;
    model.items.clear();
    model.listeners.clear();
    model.focusedPath = null;
    model.selectedPaths = [];
    openTargetMock.mockClear();
    listedPages = undefined;
    window.location.hash = '';
    vi.stubGlobal('fetch', makeFetchMock());
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    consoleWarnSpy.mockRestore();
  });

  test('Show All ON seeds the tree from one depth-1 root fetch, never the recursive walk (QA-001)', async () => {
    rootListing = () =>
      listingOf([folderEntry('team', true), folderEntry('empty', false), docEntry('README.md')]);
    renderWithQueryClient(treeWithI18n());

    await screen.findByTestId('fake-pierre-tree');
    await waitFor(() => expect(listingRequests).toContain(ROOT_KEY));
    await waitFor(() =>
      expect([...model.items.keys()].sort()).toEqual(['README.md', 'empty/', 'team/']),
    );
    expect(recursiveListings()).toEqual([]);
  });

  test('Show hidden files alone gates dot-segment entries in the disk-walk listing', async () => {
    const { Wrapper, reader, endpoint } = filesSettingsFixture();
    rootListing = () => listingOf([docEntry('README.md'), docEntry('.secret-note.md')]);
    render(<Wrapper>{treeWithI18n()}</Wrapper>);

    await screen.findByTestId('fake-pierre-tree');
    await waitFor(() => expect(model.items.has('README.md')).toBe(true));
    expect(model.items.has('.secret-note.md')).toBe(false);

    await act(async () => {
      await reader.change({ set: { 'files.showHidden': true } }, false);
      endpoint.sendEvent('settings');
    });

    await waitFor(() => expect(model.items.has('.secret-note.md')).toBe(true));
    expect(model.items.has('README.md')).toBe(true);
  });

  test('seeded folders are directory items for both hasChildren values; documents are files', async () => {
    rootListing = () =>
      listingOf([folderEntry('team', true), folderEntry('empty', false), docEntry('README.md')]);
    renderWithQueryClient(treeWithI18n());

    await screen.findByTestId('fake-pierre-tree');
    await waitFor(() => expect(model.items.size).toBe(3));
    expect(model.getItem('team/')?.isDirectory()).toBe(true);
    expect(model.getItem('empty/')?.isDirectory()).toBe(true);
    expect(model.getItem('README.md')?.isDirectory()).toBe(false);
  });

  test('selecting the first Markdown sibling uses its full listed name before the next sidebar page arrives', async () => {
    listedPages = pageListDouble({
      pages: new Set(['plan.md', 'plan.mdx']),
      pageExtensions: new Map([
        ['plan.md', ''],
        ['plan.mdx', ''],
      ]),
    });
    rootListing = () => listingOf([docEntry('plan.md')]);
    const view = renderWithQueryClient(treeWithI18n());
    await waitFor(() => expect(model.items.has('plan.md')).toBe(true));
    view.rerender(treeWithI18n());
    fireEvent.click(screen.getByRole('treeitem', { name: /plan.md/ }));
    await waitFor(() =>
      expect(openTargetMock).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'doc', docName: 'plan.md' }),
        expect.objectContaining({ itemId: fixtureId('document', 'plan.md') }),
      ),
    );
  });

  test('selecting an unfinished upload keeps the tab path-based until the listing supplies an ID', async () => {
    rootListing = () => listingOf([{ ...assetEntry('image.png'), state: 'uploading' }]);
    const view = renderWithQueryClient(treeWithI18n());
    await waitFor(() => expect(model.items.has('image.png')).toBe(true));
    view.rerender(treeWithI18n());
    fireEvent.click(screen.getByRole('treeitem', { name: /image.png/ }));
    await waitFor(() =>
      expect(openTargetMock).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'asset', assetPath: 'image.png' }),
        { disposition: 'preview', consumeActiveNewTab: true },
      ),
    );
  });

  test('first click on a bare-name file row outside the text allowlist opens the asset tab', async () => {
    rootListing = () => listingOf([assetEntry('VERSION'), assetEntry('package.json')]);
    const view = renderWithQueryClient(treeWithI18n());

    await waitFor(() => expect(model.items.has('VERSION')).toBe(true));
    view.rerender(treeWithI18n());
    fireEvent.click(screen.getByRole('treeitem', { name: 'VERSION' }));
    await waitFor(() =>
      expect(openTargetMock).toHaveBeenCalledWith(
        {
          kind: 'asset',
          target: 'VERSION',
          assetPath: 'VERSION',
          mediaKind: null,
        },
        {
          itemId: fixtureId('asset', 'VERSION'),
          disposition: 'preview',
          consumeActiveNewTab: true,
        },
      ),
    );
    expect(window.location.hash).toBe('#/__asset__/VERSION');
    window.location.hash = '';
  });

  test('first click on an allowlisted bare-name text file row opens that document', async () => {
    rootListing = () => listingOf([assetEntry('LICENSE'), assetEntry('package.json')]);
    const view = renderWithQueryClient(treeWithI18n());

    await waitFor(() => expect(model.items.has('LICENSE')).toBe(true));
    view.rerender(treeWithI18n());
    fireEvent.click(screen.getByRole('treeitem', { name: 'LICENSE' }));
    await waitFor(() =>
      expect(openTargetMock).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'doc', docName: 'LICENSE' }),
        { disposition: 'preview', consumeActiveNewTab: true },
      ),
    );
    expect(window.location.hash).toBe('#/LICENSE');
    window.location.hash = '';
  });

  test('first click on an editable text file row opens the collaborative editor', async () => {
    rootListing = () => listingOf([assetEntry('LICENSE'), assetEntry('package.json')]);
    const view = renderWithQueryClient(treeWithI18n());

    await waitFor(() => expect(model.items.has('package.json')).toBe(true));
    view.rerender(treeWithI18n());
    fireEvent.click(screen.getByRole('treeitem', { name: 'package.json' }));
    await waitFor(() =>
      expect(openTargetMock).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'doc', docName: 'package.json' }),
        expect.anything(),
      ),
    );
    window.location.hash = '';
  });

  test('first click from one document row to README opens README', async () => {
    rootListing = () => listingOf([docEntry('foo.md'), docEntry('README.md')]);
    const view = renderWithQueryClient(treeWithI18n());

    await waitFor(() => expect(model.items.has('README.md')).toBe(true));
    model.selectedPaths = ['foo.md'];
    view.rerender(treeWithI18n());
    const row = screen.getByRole('treeitem', { name: 'README.md' });
    fireEvent.click(row);

    await waitFor(() =>
      expect(openTargetMock).toHaveBeenCalledWith(
        {
          kind: 'doc',
          target: 'README.md',
          docName: 'README.md',
        },
        {
          itemId: fixtureId('document', 'README.md'),
          disposition: 'preview',
          consumeActiveNewTab: true,
        },
      ),
    );
    expect(window.location.hash).toBe('#/README.md');
  });

  test('with preview tabs disabled, a document click appends a tab', async () => {
    rootListing = () => listingOf([docEntry('foo.md'), docEntry('README.md')]);
    const settings = { 'editor.previewTabs': false };
    const tree = () => (
      <PersonalSettingsTestProvider settings={settings}>
        <TreeWithPreviewTabsDisabled />
      </PersonalSettingsTestProvider>
    );
    const view = render(tree());

    await waitFor(() => expect(model.items.has('README.md')).toBe(true));
    model.selectedPaths = ['foo.md'];
    view.rerender(tree());
    fireEvent.click(screen.getByRole('treeitem', { name: 'README.md' }));

    await waitFor(() =>
      expect(openTargetMock).toHaveBeenCalledWith(
        {
          kind: 'doc',
          target: 'README.md',
          docName: 'README.md',
        },
        {
          itemId: fixtureId('document', 'README.md'),
          disposition: 'permanent',
          consumeActiveNewTab: true,
        },
      ),
    );
    window.location.hash = '';
  });

  test('first click from a document row to a folder opens the folder', async () => {
    rootListing = () =>
      listingOf([docEntry('foo.md'), folderEntry('docs', true), docEntry('docs/nested.md')]);
    const view = renderWithQueryClient(treeWithI18n());

    await waitFor(() => expect(model.items.has('docs/')).toBe(true));
    model.selectedPaths = ['foo.md'];
    view.rerender(treeWithI18n());
    expect(model.getItem('docs/')?.isExpanded()).toBe(false);
    const row = screen.getByRole('treeitem', { name: 'docs/' });
    fireEvent.click(row);

    await waitFor(() =>
      expect(openTargetMock).toHaveBeenCalledWith(
        {
          kind: 'folder',
          target: 'docs',
          folderPath: 'docs',
        },
        { itemId: fixtureId('folder', 'docs'), disposition: 'preview', consumeActiveNewTab: true },
      ),
    );
    expect(window.location.hash).toBe('#/docs/');
    expect(model.getItem('docs/')?.isExpanded()).toBe(true);
  });

  test('an expanded folder collapses on one click even when a child row holds the selection', async () => {
    rootListing = () => listingOf([folderEntry('docs', true), docEntry('docs/nested.md')]);
    const view = renderWithQueryClient(treeWithI18n());

    await waitFor(() => expect(model.items.has('docs/')).toBe(true));
    model.getItem('docs/')?.expand();
    model.selectedPaths = ['docs/nested.md'];
    view.rerender(treeWithI18n());

    fireEvent.click(screen.getByRole('treeitem', { name: 'docs/' }));

    await waitFor(() => expect(model.getItem('docs/')?.isExpanded()).toBe(false));
  });

  test('a refused root listing surfaces its problem title, not the connectivity copy', async () => {
    rootListing = () => {
      throw listingRefused('Folder walk failed mid-stream', 500);
    };
    renderWithQueryClient(treeWithI18n());

    await screen.findByText('Folder walk failed mid-stream');
    expect(screen.queryByText('Could not reach server')).toBeNull();
  });
});

describe('FileTree showAll lazy folder expansion', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    rootListing = () =>
      listingOf([folderEntry('team', true), folderEntry('empty', false), docEntry('README.md')]);
    listingByKey = new Map();
    listingRequests.length = 0;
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
    renderWithQueryClient(treeWithI18n());
    await waitFor(() => expect(model.items.size).toBe(3));
  }

  test('expanding an unloaded folder fetches one level and splices the children in (QA-004)', async () => {
    listingByKey.set(folderKey('team'), () =>
      listingOf([folderEntry('team/sub', true), docEntry('team/notes.md')]),
    );
    await renderSeededTree();

    model.getItem('team/')?.expand();

    await waitFor(() =>
      expect([...model.items.keys()].sort()).toEqual([
        'README.md',
        'empty/',
        'team/',
        'team/notes.md',
        'team/sub/',
      ]),
    );
    expect(listingRequests.filter((key) => key === folderKey('team'))).toHaveLength(1);
    expect(model.getItem('team/')?.isExpanded()).toBe(true);
  });

  test('collapse and re-expand serves the already-loaded children without refetching (QA-005)', async () => {
    listingByKey.set(folderKey('team'), () => listingOf([docEntry('team/notes.md')]));
    await renderSeededTree();

    model.getItem('team/')?.expand();
    await waitFor(() => expect(model.items.has('team/notes.md')).toBe(true));

    model.getItem('team/')?.collapse();
    model.getItem('team/')?.expand();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(listingRequests.filter((key) => key === folderKey('team'))).toHaveLength(1);
    expect(model.items.has('team/notes.md')).toBe(true);
  });

  test('re-expanding a folder while its fetch is still in flight does not start a duplicate', async () => {
    let releaseChildren: () => void = () => {};
    listingByKey.set(
      folderKey('team'),
      () =>
        new Promise<BrainListing>((resolve) => {
          releaseChildren = () => resolve(listingOf([docEntry('team/notes.md')]));
        }),
    );
    await renderSeededTree();

    model.getItem('team/')?.expand();
    model.getItem('team/')?.collapse();
    model.getItem('team/')?.expand();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(listingRequests.filter((key) => key === folderKey('team'))).toHaveLength(1);

    releaseChildren();
    await waitFor(() => expect(model.items.has('team/notes.md')).toBe(true));
    expect([...model.items.keys()].filter((path) => path === 'team/notes.md')).toHaveLength(1);
  });

  test('nested expansion lazily loads three levels, one fetch per folder', async () => {
    listingByKey.set(folderKey('team'), () => listingOf([folderEntry('team/sub', true)]));
    listingByKey.set(folderKey('team/sub'), () => listingOf([docEntry('team/sub/deep.md')]));
    await renderSeededTree();

    model.getItem('team/')?.expand();
    await waitFor(() => expect(model.items.has('team/sub/')).toBe(true));
    expect(model.getItem('team/sub/')?.isDirectory()).toBe(true);

    model.getItem('team/sub/')?.expand();
    await waitFor(() => expect(model.items.has('team/sub/deep.md')).toBe(true));

    expect(listingRequests.filter((key) => key === folderKey('team'))).toHaveLength(1);
    expect(listingRequests.filter((key) => key === folderKey('team/sub'))).toHaveLength(1);
    expect(model.getItem('team/')?.isExpanded()).toBe(true);
    expect(model.getItem('team/sub/')?.isExpanded()).toBe(true);
  });

  test('a child response that loses to a refresh cycle is discarded while revalidation repopulates the folder', async () => {
    let releaseStaleChildren: () => void = () => {};
    let teamRequestCount = 0;
    listingByKey.set(folderKey('team'), () => {
      teamRequestCount += 1;
      if (teamRequestCount === 1) {
        return new Promise<BrainListing>((resolve) => {
          releaseStaleChildren = () => resolve(listingOf([docEntry('team/stale.md')]));
        });
      }
      return listingOf([docEntry('team/fresh.md')]);
    });
    await renderSeededTree();

    model.getItem('team/')?.expand();
    await waitFor(() => expect(teamRequestCount).toBe(1));

    folderListings.changed();
    emitDocumentsChanged(['files']);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(teamRequestCount).toBe(1);

    releaseStaleChildren();
    await waitFor(() => expect(model.items.has('team/fresh.md')).toBe(true));
    expect(teamRequestCount).toBe(2);
    expect(model.items.has('team/stale.md')).toBe(false);
    expect(model.getItem('team/')?.isExpanded()).toBe(true);
    expect([...model.items.keys()].sort()).toEqual([
      'README.md',
      'empty/',
      'team/',
      'team/fresh.md',
    ]);
  });

  test('expanding a folder the server marked childless fetches nothing', async () => {
    await renderSeededTree();
    const requestCountBefore = listingRequests.length;

    model.getItem('empty/')?.expand();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(listingRequests.slice(requestCountBefore)).toEqual([]);
    expect(model.getItem('empty/')?.isExpanded()).toBe(true);
  });

  test('a failed child fetch surfaces the error alert and the folder stays re-expandable (QA-008)', async () => {
    let teamRequestCount = 0;
    listingByKey.set(folderKey('team'), () => {
      teamRequestCount += 1;
      if (teamRequestCount === 1) throw listingRefused('Folder walk failed', 500);
      return listingOf([docEntry('team/notes.md')]);
    });
    await renderSeededTree();

    model.getItem('team/')?.expand();

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent ?? '').toContain('Folder walk failed');
    });
    expect([...model.items.keys()].sort()).toEqual(['README.md', 'empty/', 'team/']);

    model.getItem('team/')?.collapse();
    model.getItem('team/')?.expand();
    await waitFor(() => expect(model.items.has('team/notes.md')).toBe(true));
    expect(teamRequestCount).toBe(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('a network-level child fetch failure surfaces the unreachable-server alert and recovers (QA-008)', async () => {
    let teamRequestCount = 0;
    listingByKey.set(folderKey('team'), () => {
      teamRequestCount += 1;
      if (teamRequestCount === 1) throw listingUnreachable();
      return listingOf([docEntry('team/notes.md')]);
    });
    await renderSeededTree();

    model.getItem('team/')?.expand();

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent ?? '').toContain('Could not reach server');
    });
    expect([...model.items.keys()].sort()).toEqual(['README.md', 'empty/', 'team/']);

    model.getItem('team/')?.collapse();
    model.getItem('team/')?.expand();
    await waitFor(() => expect(model.items.has('team/notes.md')).toBe(true));
    expect(teamRequestCount).toBe(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('FileTree showAll scoped refresh', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    rootListing = () =>
      listingOf([folderEntry('team', true), folderEntry('empty', false), docEntry('README.md')]);
    listingByKey = new Map();
    listingRequests.length = 0;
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

  async function renderTreeWithTeamLoaded() {
    listingByKey.set(folderKey('team'), () => listingOf([docEntry('team/notes.md')]));
    const view = renderWithQueryClient(treeWithI18n());
    await waitFor(() => expect(model.items.size).toBe(3));
    model.getItem('team/')?.expand();
    await waitFor(() => expect(model.items.has('team/notes.md')).toBe(true));
    return view;
  }

  test('a files signal revalidates the root level plus expanded folders only (QA-006 scope)', async () => {
    rootListing = () =>
      listingOf([folderEntry('team', true), folderEntry('empty', false), docEntry('README.md')]);
    await renderTreeWithTeamLoaded();
    const before = listingRequests.length;

    folderListings.changed();
    emitDocumentsChanged(['files']);

    await waitFor(() => expect(listingRequests.slice(before)).toContain(folderKey('team')));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(listingRequests.slice(before).sort()).toEqual([ROOT_KEY, folderKey('team')].sort());
    expect(model.items.has('team/notes.md')).toBe(true);
    expect(model.getItem('team/')?.isExpanded()).toBe(true);
  });

  test('external create and delete inside an expanded folder land after the next files signal', async () => {
    listingByKey.set(folderKey('team'), () =>
      listingOf([docEntry('team/notes.md'), folderEntry('team/sub', true)]),
    );
    listingByKey.set(folderKey('team/sub'), () => listingOf([docEntry('team/sub/deep.md')]));
    renderWithQueryClient(treeWithI18n());
    await waitFor(() => expect(model.items.size).toBe(3));
    model.getItem('team/')?.expand();
    await waitFor(() => expect(model.items.has('team/sub/')).toBe(true));
    model.getItem('team/sub/')?.expand();
    await waitFor(() => expect(model.items.has('team/sub/deep.md')).toBe(true));

    listingByKey.set(folderKey('team'), () =>
      listingOf([docEntry('team/notes.md'), docEntry('team/created.md')]),
    );
    listingByKey.set(folderKey('team/sub'), () => listingOf([]));

    folderListings.changed();
    emitDocumentsChanged(['files']);

    await waitFor(() => expect(model.items.has('team/created.md')).toBe(true));
    expect(model.items.has('team/sub/')).toBe(false);
    expect(model.items.has('team/sub/deep.md')).toBe(false);
    expect(model.items.has('team/notes.md')).toBe(true);
    expect(model.getItem('team/')?.isExpanded()).toBe(true);
  });

  test('a burst of files signals costs at most one in-flight and one trailing read per directory', async () => {
    await renderTreeWithTeamLoaded();
    listingByKey.set(
      ROOT_KEY,
      (signal) =>
        new Promise<BrainListing>((resolve, reject) => {
          const abort = () => reject(new DOMException('aborted', 'AbortError'));
          if (signal?.aborted) {
            abort();
            return;
          }
          signal?.addEventListener('abort', abort);
          setTimeout(() => resolve(rootListing()), 0);
        }),
    );
    const before = listingRequests.length;

    folderListings.changed();
    emitDocumentsChanged(['files']);
    folderListings.changed();
    emitDocumentsChanged(['files']);
    folderListings.changed();
    emitDocumentsChanged(['files']);

    await waitFor(() =>
      expect(listingRequests.slice(before).filter((key) => key === ROOT_KEY)).toHaveLength(1),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(listingRequests.slice(before).filter((key) => key === ROOT_KEY)).toHaveLength(1);
    expect(
      listingRequests.slice(before).filter((key) => key === folderKey('team')).length,
    ).toBeLessThanOrEqual(2);
    expect(model.items.has('team/notes.md')).toBe(true);
  });

  test('a collapsed folder is not revalidated by the signal and refetches on its next expand', async () => {
    await renderTreeWithTeamLoaded();
    model.getItem('team/')?.collapse();
    listingByKey.set(folderKey('team'), () => listingOf([docEntry('team/renamed.md')]));
    const before = listingRequests.length;

    folderListings.changed();
    emitDocumentsChanged(['files']);

    await waitFor(() => expect(listingRequests.slice(before)).toContain(ROOT_KEY));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(listingRequests.slice(before).filter((key) => key === folderKey('team'))).toHaveLength(
      0,
    );

    model.getItem('team/')?.expand();
    await waitFor(() => expect(model.items.has('team/renamed.md')).toBe(true));
    expect(model.items.has('team/notes.md')).toBe(false);
  });

  test('expanded children stay visible while their revalidation is still in flight', async () => {
    await renderTreeWithTeamLoaded();
    let releaseChildren: () => void = () => {};
    listingByKey.set(
      folderKey('team'),
      () =>
        new Promise<BrainListing>((resolve) => {
          releaseChildren = () => resolve(listingOf([docEntry('team/renamed.md')]));
        }),
    );
    const before = listingRequests.length;

    folderListings.changed();
    emitDocumentsChanged(['files']);

    await waitFor(() =>
      expect(listingRequests.slice(before).filter((key) => key === folderKey('team'))).toHaveLength(
        1,
      ),
    );
    expect(model.items.has('team/notes.md')).toBe(true);
    expect(model.getItem('team/')?.isExpanded()).toBe(true);

    releaseChildren();
    await waitFor(() => expect(model.items.has('team/renamed.md')).toBe(true));
    expect(model.items.has('team/notes.md')).toBe(false);
  });
});

describe('FileTree relaunch-aware reconnect (desktop auto-update)', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;
  let fireRelaunching: () => void;
  let fireRelaunchFailed: () => void;
  let detachRelaunch: () => void;

  beforeEach(() => {
    rootListing = () => listingOf([docEntry('README.md')]);
    listingByKey = new Map();
    listingRequests.length = 0;
    model.items.clear();
    model.listeners.clear();
    model.focusedPath = null;
    model.selectedPaths = [];
    vi.stubGlobal('fetch', makeFetchMock());
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fireRelaunching = () => {};
    fireRelaunchFailed = () => {};
    detachRelaunch = attachRelaunchStateSubscribers({
      onUpdateRelaunching: (cb: (info: { version: string }) => void) => {
        fireRelaunching = () => cb({ version: '9.9.9' });
        return () => {};
      },
      onUpdateRelaunchFailed: (cb: (info: { version: string; message?: string }) => void) => {
        fireRelaunchFailed = () => cb({ version: '9.9.9', message: 'aborted' });
        return () => {};
      },
    } as unknown as Parameters<typeof attachRelaunchStateSubscribers>[0]);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    folderListings.setReachable(true);
    detachRelaunch();
    resetRelaunchStoreForTest();
    consoleWarnSpy.mockRestore();
  });

  test('shows a calm relaunch notice instead of the red error while a relaunch is in flight', async () => {
    renderWithQueryClient(treeWithI18n());
    await waitFor(() => expect(model.items.size).toBe(1));

    folderListings.setReachable(false);
    fireRelaunching();

    await waitFor(() =>
      expect(screen.getByRole('status').textContent ?? '').toContain(
        'Relaunching to install the update',
      ),
    );
    expect(screen.queryByText('Could not reach server')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('self-heals when the relaunch aborts and the server returns', async () => {
    renderWithQueryClient(treeWithI18n());
    await waitFor(() => expect(model.items.size).toBe(1));

    folderListings.setReachable(false);
    fireRelaunching();
    await waitFor(() =>
      expect(screen.getByRole('status').textContent ?? '').toContain(
        'Relaunching to install the update',
      ),
    );

    rootListing = () => listingOf([docEntry('README.md'), docEntry('AFTER.md')]);
    folderListings.changed();
    folderListings.setReachable(true);
    fireRelaunchFailed();

    await waitFor(() => expect(model.items.has('AFTER.md')).toBe(true));
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByText('Could not reach server')).toBeNull();
  });

  test('falls back to the honest error when reachability fails with no relaunch underway', async () => {
    renderWithQueryClient(treeWithI18n());
    await waitFor(() => expect(model.items.size).toBe(1));

    rootListing = () => {
      throw listingUnreachable();
    };
    folderListings.changed();
    emitDocumentsChanged(['files']);

    await waitFor(() =>
      expect(screen.getByRole('alert').textContent ?? '').toContain('Could not reach server'),
    );
    expect(screen.queryByText('Relaunching to install the update…')).toBeNull();
  });

  test('a lazy folder-children fetch failure during a relaunch shows the calm notice', async () => {
    fireRelaunching();
    rootListing = () => listingOf([folderEntry('team', true), docEntry('README.md')]);
    listingByKey.set(folderKey('team'), () => {
      throw listingUnreachable();
    });
    renderWithQueryClient(treeWithI18n());
    await waitFor(() => expect(model.items.has('team/')).toBe(true));

    model.getItem('team/')?.expand();

    await waitFor(() =>
      expect(screen.getByRole('status').textContent ?? '').toContain(
        'Relaunching to install the update',
      ),
    );
    expect(screen.queryByText('Could not reach server')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('FileTree empty state', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    rootListing = () => listingOf([]);
    listingByKey = new Map();
    listingRequests.length = 0;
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

  test('a dot-only brain at defaults keeps the pre-feature empty state', async () => {
    rootListing = () => listingOf([folderEntry('.scratch', true), docEntry('.draft.md')]);
    renderWithQueryClient(treeWithI18n());

    await waitFor(() => expect(screen.queryByText('No files yet.')).toBeTruthy());
  });
});

describe('FileTree config folders', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    rootListing = () => listingOf([]);
    listingByKey = new Map();
    listingRequests.length = 0;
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

  test('hidden-files on does not reveal .openknowledge rows and does not request showOk', async () => {
    const { Wrapper, reader } = filesSettingsFixture();
    await reader.change({ set: { 'files.showHidden': true } }, false);
    rootListing = () =>
      listingOf([
        docEntry('README.md'),
        folderEntry('.scratch', true),
        folderEntry('.openknowledge', true),
      ]);
    render(<Wrapper>{treeWithI18n()}</Wrapper>);

    await waitFor(() => expect(model.items.has('.scratch/')).toBe(true));
    expect(model.items.has('.openknowledge/')).toBe(false);
  });
});

expectPageListDoublesToConform('usePageList');

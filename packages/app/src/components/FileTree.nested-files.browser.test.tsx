import type { DirectorySortOrder } from '@inkeep/openknowledge-core/namespace/order';
import { act, cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { isPagePath } from '@/lib/listed-entry';
import { filesSettingsFixture } from '@/settings/root/files-settings-fixture.test-helper';
import { deviceBrainSettingsKey } from '@/settings/root/settings-root';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import type { FileTreeHandle } from './FileTree';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';
import type { FileEntry } from './file-tree-utils';
import type { ResolvedNavigationTarget } from './navigation-targets';

const MODIFIED = '2026-11-04T00:00:00.000Z';

function page(path: string): FileEntry {
  return { kind: 'document', documentPath: path, docExt: '.md', size: 1, modified: MODIFIED };
}

function textDocument(path: string): FileEntry {
  return { kind: 'document', documentPath: path, docExt: '', size: 1, modified: MODIFIED };
}

function image(path: string): FileEntry {
  const assetExt = path.slice(path.lastIndexOf('.') + 1);
  return { kind: 'asset', path, assetExt, mediaKind: 'image', size: 1, modified: MODIFIED };
}

const BRAIN: FileEntry[] = [
  { kind: 'folder', path: 'roadmap', size: 0, modified: MODIFIED },
  page('roadmap/q1.md'),
  page('roadmap.md'),
  page('architecture.md'),
  image('architecture.png'),
  page('architecture-notes.md'),
  page('budget.md'),
  textDocument('budget.csv'),
  image('logo.png'),
];

const scenario = vi.hoisted(() => ({
  sortOrder: 'folders_nests_files' as DirectorySortOrder,
  sortReverse: false,
  pageSize: Number.POSITIVE_INFINITY,
  activeAsset: null as string | null,
  activeDoc: null as string | null,
  opened: [] as string[],
  project: [] as FileEntry[],
  confirmDelete: null as (() => void | Promise<void>) | null,
  listingHeld: null as Promise<void> | null,
}));

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activePath: scenario.activeDoc,
    activeTarget:
      scenario.activeAsset === null
        ? null
        : {
            kind: 'asset',
            target: scenario.activeAsset,
            assetPath: scenario.activeAsset,
            mediaKind: 'image',
          },
    closeTabs: () => {},
    closeDocument: () => {},
    isNewTabActive: false,
    openTarget: (target: { target: string }) => {
      scenario.opened.push(target.target);
    },
    prewarm: () => {},
    reconcileLocalRemoval: async () => {},
    reconcileLocalRename: async () => {},
  }),
}));
vi.mock('@/components/PageListContext', () => ({ usePageList: () => pageListDouble() }));
vi.mock('./FileSidebarProvider', () => ({
  useFileSidebar: () => ({ notifySidebarFileSelected: () => {} }),
}));
vi.mock('./handoff/useInstalledAgents', () => ({ useInstalledAgents: () => ({ states: {} }) }));
vi.mock('./handoff/useHandoffDispatch', () => ({
  buildFolderHandoffInput: () => null,
  buildHandoffInput: () => null,
  useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true as const }) }),
}));
vi.mock('./sidebar-hover-prewarm', () => ({
  cancelHoverPrewarm: () => {},
  scheduleHoverPrewarm: () => {},
}));
vi.mock('@/components/DeleteConfirmationDialog', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  DeleteConfirmationDialog: (props: { onDelete?: () => void | Promise<void> }) => {
    scenario.confirmDelete = props.onDelete ?? null;
    return null;
  },
}));

const { FileTree } = await import('./FileTree');
await import('./file-tree-listing-sources');
await import('@inkeep/openknowledge-core/public-api');
const { emitFileTreeMenuActionDelete, emitFileTreeMenuActionRename } = await import(
  '@/lib/file-tree-menu-action-events'
);

async function requestFields(request: Request): Promise<ReadonlyMap<string, string>> {
  const body: unknown = await request.json();
  if (typeof body !== 'object' || body === null) throw new Error('a write without a JSON body');
  return new Map(Object.entries(body).map(([key, value]) => [key, String(value)]));
}

function withoutDocument(path: string): void {
  scenario.project = scenario.project.filter(
    (entry) => entry.kind !== 'document' || entry.documentPath !== path,
  );
}

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request =
    input instanceof Request ? input : new Request(new URL(String(input), location.origin), init);
  const { pathname } = new URL(request.url);
  if (pathname === 'deleteItem' && request.method === 'POST') {
    const path = (await requestFields(request)).get('path') ?? '';
    withoutDocument(path);
    return Response.json({ deletedPaths: [path], trashEntryId: null });
  }
  if (pathname === 'moveItem' && request.method === 'POST') {
    const fields = await requestFields(request);
    const fromPath = fields.get('fromPath') ?? '';
    const toPath = fields.get('toPath') ?? '';
    withoutDocument(fromPath);
    scenario.project = [
      ...scenario.project,
      isPagePath(toPath) ? page(toPath) : textDocument(toPath),
    ];
    return Response.json({
      renamed: [{ fromPath, toPath }],
      renamedAssets: [],
    });
  }
  const listing = parseNamespaceRequest(request.url, init);
  if (listing === undefined) return Response.json({});
  await scenario.listingHeld;
  return namespaceListingResponse(
    { ...listing, limit: Math.min(listing.limit, scenario.pageSize) },
    scenario.project,
    { revision: 1 },
  );
}

beforeEach(() => {
  scenario.sortOrder = 'folders_nests_files';
  scenario.sortReverse = false;
  scenario.pageSize = Number.POSITIVE_INFINITY;
  scenario.activeAsset = null;
  scenario.activeDoc = null;
  scenario.opened = [];
  scenario.project = BRAIN;
  scenario.confirmDelete = null;
  scenario.listingHeld = null;
  vi.stubGlobal('fetch', vi.fn(answer));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
});

function treeRoot(): ShadowRoot {
  const root = document.querySelector('file-tree-container')?.shadowRoot;
  if (!root) throw new Error('the file tree has not rendered');
  return root;
}

function rows(): HTMLElement[] {
  return [...treeRoot().querySelectorAll<HTMLElement>('[role="treeitem"][data-item-path]')];
}

function visibleOrder(): string[] {
  return rows()
    .sort((left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top)
    .map((row) => row.dataset.itemPath ?? '');
}

function row(path: string): HTMLElement {
  const found = rows().find((candidate) => candidate.dataset.itemPath === path);
  if (!found) throw new Error(`no row for ${path}; rows: ${visibleOrder().join(', ')}`);
  return found;
}

function toggleOf(path: string): HTMLElement {
  const toggle = row(path).querySelector<HTMLElement>('[data-ok-nest-toggle]');
  if (!toggle) throw new Error(`${path} has no disclosure chevron`);
  return toggle;
}

const handle: { current: FileTreeHandle | null } = { current: null };

function tree() {
  return (
    <TooltipProvider>
      <div className="flex h-96 w-72 flex-col">
        <FileTree ref={handle} />
      </div>
    </TooltipProvider>
  );
}

async function mountTree() {
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor('editor'));
  const { Wrapper, reader, endpoint, queries, brain } = filesSettingsFixture();
  const answer = await reader.change(
    {
      set: { 'files.sortOrder': scenario.sortOrder, 'files.sortReverse': scenario.sortReverse },
    },
    false,
  );
  queries.setQueryData(deviceBrainSettingsKey(brain), answer);
  renderWithPersonalSettings(<Wrapper>{tree()}</Wrapper>);
  await waitFor(() => row('logo.png'));
  return async (order: DirectorySortOrder) => {
    scenario.sortOrder = order;
    await act(async () => {
      await reader.change({ set: { 'files.sortOrder': order } }, false);
      endpoint.sendEvent('settings');
    });
  };
}

describe('Folders first, nested files', () => {
  test('a page holds its same-name files under a collapsed disclosure, and folders stay separate', async () => {
    await mountTree();

    await waitFor(() =>
      expect(visibleOrder()).toEqual([
        'roadmap/',
        'architecture-notes.md',
        'architecture.md',
        'budget.md',
        'logo.png',
        'roadmap.md',
      ]),
    );
    expect(row('architecture.md').getAttribute('aria-expanded')).toBe('false');
    expect(row('budget.md').getAttribute('aria-expanded')).toBe('false');
    expect(row('roadmap.md').hasAttribute('aria-expanded')).toBe(false);
    expect(row('logo.png').hasAttribute('aria-expanded')).toBe(false);
  });

  test('the chevron shows the nested files right under their page, one level deeper', async () => {
    await mountTree();

    await userEvent.click(await waitFor(() => toggleOf('architecture.md')));

    await waitFor(() =>
      expect(visibleOrder()).toEqual([
        'roadmap/',
        'architecture-notes.md',
        'architecture.md',
        'architecture.png',
        'budget.md',
        'logo.png',
        'roadmap.md',
      ]),
    );
    expect(row('architecture.md').getAttribute('aria-expanded')).toBe('true');
    expect(row('architecture.png').getAttribute('aria-level')).toBe('2');
    expect(row('architecture.png').getAttribute('aria-posinset')).toBe('1');
    expect(row('architecture.png').getAttribute('aria-setsize')).toBe('1');
    expect(row('architecture-notes.md').getAttribute('aria-level')).toBe('1');
    expect(row('architecture-notes.md').getAttribute('aria-posinset')).toBe('2');
    expect(row('logo.png').getAttribute('aria-setsize')).toBe('6');
    expect(
      row('architecture.png').querySelector('[data-item-section="icon"]')?.getBoundingClientRect()
        .left,
    ).toBeGreaterThan(
      row('architecture-notes.md')
        .querySelector('[data-item-section="icon"]')
        ?.getBoundingClientRect().left ?? Number.POSITIVE_INFINITY,
    );
    expect(scenario.opened).toEqual([]);

    await userEvent.click(toggleOf('architecture.md'));

    await waitFor(() => expect(visibleOrder()).not.toContain('architecture.png'));
    expect(row('architecture.md').getAttribute('aria-expanded')).toBe('false');
  });

  test('clicking the page row itself still opens the page', async () => {
    await mountTree();

    await userEvent.click(row('budget.md'));

    await waitFor(() => expect(scenario.opened).toContain('budget.md'));
    expect(visibleOrder()).not.toContain('budget.csv');
  });

  test('the arrow keys expand a page, walk into its files, and back out', async () => {
    await mountTree();
    await userEvent.click(row('budget.md'));
    await waitFor(() => expect(row('budget.md').getAttribute('tabindex')).toBe('0'));

    await userEvent.keyboard('{ArrowRight}');
    await waitFor(() => expect(row('budget.md').getAttribute('aria-expanded')).toBe('true'));
    expect(row('budget.csv').getAttribute('aria-level')).toBe('2');

    await userEvent.keyboard('{ArrowRight}');
    await waitFor(() => expect(row('budget.csv').getAttribute('tabindex')).toBe('0'));

    await userEvent.keyboard('{ArrowLeft}');
    await waitFor(() => expect(row('budget.md').getAttribute('tabindex')).toBe('0'));

    await userEvent.keyboard('{ArrowLeft}');
    await waitFor(() => expect(visibleOrder()).not.toContain('budget.csv'));
    expect(row('budget.md').getAttribute('aria-expanded')).toBe('false');
  });

  test('an open nested file expands its page and stays highlighted', async () => {
    scenario.activeAsset = 'architecture.png';

    await mountTree();

    await waitFor(() => expect(row('architecture.png').getAttribute('aria-selected')).toBe('true'));
    expect(row('architecture.md').getAttribute('aria-expanded')).toBe('true');
  });

  test('files that arrive on a later listing page nest under their page, in either direction', async () => {
    scenario.pageSize = 2;
    scenario.sortReverse = true;

    await mountTree();
    await waitFor(() => expect(visibleOrder()).toContain('architecture.md'));

    const rootPages = vi
      .mocked(fetch)
      .mock.calls.map(([input, init]) =>
        parseNamespaceRequest(input instanceof Request ? input.url : String(input), init),
      )
      .filter((request) => request?.kind === 'children' && request.parentPath === '');
    expect(rootPages.filter((request) => request?.cursor !== undefined).length).toBeGreaterThan(2);
    expect(visibleOrder()).not.toContain('architecture.png');
    expect(visibleOrder()).not.toContain('budget.csv');
    await userEvent.click(await waitFor(() => toggleOf('architecture.md')));
    await waitFor(() =>
      expect(visibleOrder()).toEqual([
        'roadmap/',
        'roadmap.md',
        'logo.png',
        'budget.md',
        'architecture.md',
        'architecture.png',
        'architecture-notes.md',
      ]),
    );
  });

  test('Collapse all folds pages back up too', async () => {
    await mountTree();
    await userEvent.click(await waitFor(() => toggleOf('architecture.md')));
    await waitFor(() => expect(visibleOrder()).toContain('architecture.png'));

    handle.current?.collapseAll();

    await waitFor(() => expect(visibleOrder()).not.toContain('architecture.png'));
    expect(row('architecture.md').getAttribute('aria-expanded')).toBe('false');
  });

  test('Collapse all keeps the page of the open file expanded', async () => {
    scenario.activeAsset = 'architecture.png';
    await mountTree();
    await waitFor(() => expect(row('architecture.png').getAttribute('aria-selected')).toBe('true'));
    await userEvent.click(await waitFor(() => toggleOf('budget.md')));
    await waitFor(() => expect(visibleOrder()).toContain('budget.csv'));

    handle.current?.collapseAll();

    await waitFor(() => expect(visibleOrder()).not.toContain('budget.csv'));
    expect(row('architecture.md').getAttribute('aria-expanded')).toBe('true');
    expect(visibleOrder()).toContain('architecture.png');
  });

  test('an open text file expands its page too', async () => {
    scenario.activeDoc = 'budget.csv';

    await mountTree();

    await waitFor(() => expect(row('budget.csv').getAttribute('aria-selected')).toBe('true'));
    expect(row('budget.md').getAttribute('aria-expanded')).toBe('true');
    expect(row('budget.csv').getAttribute('aria-level')).toBe('2');
  });

  const architecturePage = {
    kind: 'doc',
    target: 'architecture.md',
    documentPath: 'architecture.md',
  } satisfies ResolvedNavigationTarget;

  test('deleting a collapsed page leaves the file it held as its own row', async () => {
    await mountTree();
    await waitFor(() => expect(row('architecture.md').getAttribute('aria-expanded')).toBe('false'));

    act(() => emitFileTreeMenuActionDelete(architecturePage));
    await waitFor(() => expect(scenario.confirmDelete).not.toBeNull());
    await act(async () => {
      await scenario.confirmDelete?.();
    });

    await waitFor(() => expect(visibleOrder()).not.toContain('architecture.md'));
    expect(visibleOrder()).toContain('architecture.png');
    expect(row('architecture.png').hasAttribute('aria-expanded')).toBe(false);
    expect(row('architecture.png').getAttribute('aria-level')).toBe('1');
  });

  test('renaming a collapsed page leaves the file it held as its own row', async () => {
    await mountTree();
    await waitFor(() => expect(row('architecture.md').getAttribute('aria-expanded')).toBe('false'));

    act(() => emitFileTreeMenuActionRename(architecturePage, 'design.md'));

    await waitFor(() => expect(visibleOrder()).toContain('design.md'));
    expect(visibleOrder()).not.toContain('architecture.md');
    expect(visibleOrder()).toContain('architecture.png');
  });

  test('switching to another sort and back restores the rows each sort draws', async () => {
    const changeOrder = await mountTree();
    await waitFor(() => expect(row('architecture.md').getAttribute('aria-expanded')).toBe('false'));

    await changeOrder('default');

    await waitFor(() => expect(visibleOrder()).toContain('architecture.png'));
    expect(row('architecture.md').hasAttribute('aria-expanded')).toBe(false);
    expect(row('architecture.md').querySelector('[data-ok-nest-toggle]')).toBeNull();

    await changeOrder('folders_nests_files');

    await waitFor(() => expect(visibleOrder()).not.toContain('architecture.png'));
    expect(row('architecture.md').getAttribute('aria-expanded')).toBe('false');
    expect(toggleOf('architecture.md')).toBeDefined();
  });

  test('every other sort keeps same-name files as their own rows', async () => {
    scenario.sortOrder = 'default';

    await mountTree();

    await waitFor(() => expect(visibleOrder()).toContain('architecture.png'));
    expect(visibleOrder()).toContain('budget.csv');
    expect(row('architecture.md').hasAttribute('aria-expanded')).toBe(false);
    expect(row('architecture.md').querySelector('[data-ok-nest-toggle]')).toBeNull();
  });
});

describe('Renaming a page to a text name', () => {
  test('the renamed row keeps the text name before the listing refreshes', async () => {
    await mountTree();
    await waitFor(() => expect(visibleOrder()).toContain('architecture-notes.md'));
    act(() =>
      emitFileTreeMenuActionRename({
        kind: 'doc',
        target: 'architecture-notes.md',
        documentPath: 'architecture-notes.md',
      }),
    );
    const input = await waitFor(() => {
      const found = treeRoot().querySelector<HTMLInputElement>('input[data-item-rename-input]');
      if (!found) throw new Error('the rename input has not opened');
      return found;
    });
    const listing = Promise.withResolvers<void>();
    scenario.listingHeld = listing.promise;
    try {
      await userEvent.fill(input, 'notes.txt');
      await userEvent.keyboard('{Enter}');

      await waitFor(() =>
        expect(vi.mocked(fetch).mock.calls.some(([request]) => request === 'brain:moveItem')).toBe(
          true,
        ),
      );
      await waitFor(() =>
        expect(document.querySelector('file-tree-container')?.getAttribute('data-state')).toBe(
          'idle',
        ),
      );
      expect(visibleOrder()).not.toContain('architecture-notes.md');
      expect(visibleOrder()).toContain('notes.txt');
      expect(visibleOrder()).not.toContain('notes.txt.md');
    } finally {
      listing.resolve();
    }
  });
});

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  callBrainFiles: (await import('@/test-utils/brain-api-fetch.test-helper')).callBrainFilesByFetch,
}));

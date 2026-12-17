import {
  DocumentListEntrySchema,
  type RenamedDocMapping,
} from '@inkeep/openknowledge-core/schemas/api';
import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';
import type { FileEntry } from './file-tree-utils';

const MODIFIED = '2026-11-15T00:00:00.000Z';

function page(path: string): FileEntry {
  return {
    kind: 'document',
    documentPath: path,
    docExt: '.md',
    path,
    size: 1,
    modified: MODIFIED,
  };
}

function folder(path: string): FileEntry {
  return { kind: 'folder', path, size: 0, modified: MODIFIED };
}

const scenario = vi.hoisted(() => ({
  activeDoc: null as string | null,
  project: [] as FileEntry[],
  heldMoves: [] as (() => void)[],
  moveRequests: 0,
  listingsRead: 0,
  holdDestination: null as string | null,
  heldDirectories: [] as (() => void)[],
  releaseMoves: false,
  operations: [] as Promise<unknown>[],
  listings: [] as Promise<unknown>[],
}));

function trackWork<T>(work: Promise<T>, owned: Promise<unknown>[]): Promise<T> {
  owned.push(work);
  return work;
}

vi.mock('@/lib/content-trash', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/content-trash')>();
  return {
    ...actual,
    finishBeforeUndo<T>(operation: Promise<T>): Promise<T> {
      return trackWork(actual.finishBeforeUndo(operation), scenario.operations);
    },
  };
});

vi.mock('./file-tree-listing-source', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./file-tree-listing-source')>();
  return {
    ...actual,
    createFilesListingSource() {
      const source = actual.createFilesListingSource();
      const listPage = source.listPage.bind(source);
      const readRevisions = source.readRevisions.bind(source);
      source.listPage = (request) => trackWork(listPage(request), scenario.listings);
      source.readRevisions = (paths, signal) =>
        trackWork(readRevisions(paths, signal), scenario.listings);
      return source;
    },
  };
});

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activePath: scenario.activeDoc,
    activeTarget: null,
    closeTabs: () => {},
    closeDocument: () => {},
    isNewTabActive: false,
    openTarget: () => {},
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

const { FileTree } = await import('./FileTree');
await import('./file-tree-listing-sources');
await import('@inkeep/openknowledge-core/public-api');
const { emitDocumentsChanged } = await import('@/lib/documents-events');

function parentOf(path: string): string {
  return path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
}

function moveFolder(fromPath: string, toPath: string) {
  const renamed: RenamedDocMapping[] = [];
  const moved = (path: string) =>
    path.startsWith(`${fromPath}/`) ? `${toPath}${path.slice(fromPath.length)}` : path;
  scenario.project = scenario.project.map((entry) => {
    if (entry.kind === 'folder')
      return entry.path === fromPath
        ? { ...entry, path: toPath }
        : { ...entry, path: moved(entry.path) };
    if (entry.kind !== 'document') return entry;
    const toDocumentPath = moved(entry.documentPath);
    if (toDocumentPath === entry.documentPath) return entry;
    renamed.push({ fromPath: entry.documentPath, toPath: toDocumentPath });
    return { ...entry, documentPath: toDocumentPath };
  });
  return renamed;
}

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request =
    input instanceof Request ? input : new Request(new URL(String(input), location.origin), init);
  const { pathname } = new URL(request.url);
  if (pathname === 'moveItem' && request.method === 'POST') {
    const body: { kind: string; fromPath: string; toPath: string } = await request.json();
    if (body.kind !== 'folder') throw new Error(`unexpected ${body.kind} move`);
    const renamed = moveFolder(body.fromPath, body.toPath);
    scenario.moveRequests += 1;
    scenario.listingsRead = 0;
    if (scenario.holdDestination !== null && scenario.moveRequests === 1)
      scenario.project = [...scenario.project, page('Projects/refreshed.md')];
    emitDocumentsChanged(['files'], { dirs: [parentOf(body.fromPath), parentOf(body.toPath)] });
    if (!scenario.releaseMoves)
      await new Promise<void>((resolve) => scenario.heldMoves.push(resolve));
    return Response.json({ renamed, renamedAssets: [] });
  }
  const listing = parseNamespaceRequest(request.url, init);
  if (listing === undefined) return Response.json({});
  if (scenario.moveRequests > 0 && listing.parentPath === scenario.holdDestination)
    await new Promise<void>((resolve) => scenario.heldDirectories.push(resolve));
  return countedWhenRead(
    namespaceListingResponse(
      listing,
      scenario.project.map((entry) => DocumentListEntrySchema.parse(entry)),
      { revision: 1 },
    ),
  );
}

async function countedWhenRead(response: Response): Promise<Response> {
  const bytes = new Uint8Array(await response.arrayBuffer());
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        controller.enqueue(bytes);
        controller.close();
        scenario.listingsRead += 1;
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, { status: response.status, headers: response.headers });
}

beforeEach(() => {
  scenario.activeDoc = 'Projects/alpha/notes/alpha-note.md';
  scenario.project = [
    folder('Projects'),
    folder('Projects/alpha'),
    folder('Projects/alpha/notes'),
    folder('Projects/beta'),
    folder('Projects/beta/notes'),
    folder('Archive'),
    page('Projects/alpha/notes/alpha-note.md'),
    page('Projects/beta/notes/beta-note.md'),
    page('Archive/keep.md'),
  ];
  scenario.heldMoves = [];
  scenario.moveRequests = 0;
  scenario.listingsRead = 0;
  scenario.holdDestination = null;
  scenario.heldDirectories = [];
  scenario.releaseMoves = false;
  scenario.operations = [];
  scenario.listings = [];
  vi.stubGlobal('fetch', vi.fn(answer));
});

afterEach(releaseAndSettle);

function treeRoot(): ShadowRoot {
  const root = document.querySelector('file-tree-container')?.shadowRoot;
  if (!root) throw new Error('the file tree has not rendered');
  return root;
}

function shownPaths(): string[] {
  return [...treeRoot().querySelectorAll<HTMLElement>('[role="treeitem"][data-item-path]')].map(
    (row) => row.dataset.itemPath ?? '',
  );
}

function row(path: string): HTMLElement {
  const found = treeRoot().querySelector<HTMLElement>(
    `[role="treeitem"][data-item-path="${CSS.escape(path)}"]`,
  );
  if (!found) throw new Error(`no row for ${path}; rows: ${shownPaths().join(', ')}`);
  return found;
}

const LISTING_TIMEOUT = { timeout: 10_000 };

async function expandFolder(path: string) {
  await waitFor(() => row(path), LISTING_TIMEOUT);
  if (row(path).getAttribute('aria-expanded') !== 'true') await userEvent.click(row(path));
  await waitFor(
    () => expect(row(path).getAttribute('aria-expanded')).toBe('true'),
    LISTING_TIMEOUT,
  );
}

async function mountTree() {
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor('editor'));
  renderWithPersonalSettings(
    <TooltipProvider>
      <div className="flex h-[40rem] w-72 flex-col">
        <FileTree />
      </div>
    </TooltipProvider>,
  );
  await waitFor(() => row('Projects/alpha/notes/alpha-note.md'));
}

const MOVED_NOTES = [
  'Archive/alpha/notes/alpha-note.md',
  'Archive/beta/notes/beta-note.md',
] as const;

async function afterTheSidebarRefresh() {
  await waitFor(() => expect(scenario.listingsRead).toBeGreaterThan(0), LISTING_TIMEOUT);
  for (let frame = 0; frame < 5; frame += 1)
    await new Promise((resolve) => requestAnimationFrame(resolve));
}

async function expectMovedNotesShown() {
  await waitFor(
    () => expect(shownPaths()).toEqual(expect.arrayContaining([...MOVED_NOTES])),
    LISTING_TIMEOUT,
  );
}

function releaseMove() {
  const release = scenario.heldMoves.shift();
  if (!release) throw new Error('no move is waiting for its response');
  release();
}

async function releaseAndSettle() {
  scenario.releaseMoves = true;
  scenario.holdDestination = null;
  for (const release of scenario.heldDirectories.splice(0)) release();
  for (const release of scenario.heldMoves.splice(0)) release();
  try {
    await Promise.all(scenario.operations);
  } finally {
    cleanup();
    await Promise.allSettled(scenario.listings);
    vi.unstubAllGlobals();
    setBrowserBrainId(null);
  }
}

describe('dragging expanded folders onto another folder', () => {
  test('keeps the whole moved subtree when the source refresh arrives before the destination', async () => {
    await mountTree();
    for (const path of ['Projects/beta/', 'Projects/beta/notes/', 'Archive/'])
      await expandFolder(path);
    await waitFor(() => row('Projects/beta/notes/beta-note.md'), LISTING_TIMEOUT);

    await userEvent.click(row('Projects/alpha/'), { modifiers: ['ControlOrMeta'] });
    await userEvent.click(row('Projects/beta/'), { modifiers: ['ControlOrMeta'] });
    await waitFor(() => expect(row('Projects/beta/').getAttribute('aria-selected')).toBe('true'));
    scenario.holdDestination = 'Archive';
    await userEvent.dragAndDrop(row('Projects/beta/'), row('Archive/'));
    await waitFor(() => expect(scenario.moveRequests).toBe(1));
    await waitFor(() => expect(scenario.heldDirectories.length).toBeGreaterThan(0));
    await waitFor(() => row('Projects/refreshed.md'), LISTING_TIMEOUT);

    expect(shownPaths()).toEqual(expect.arrayContaining([...MOVED_NOTES]));
  });

  test('keeps the renamed subtree while its destination children have not arrived', async () => {
    await mountTree();
    await userEvent.click(row('Projects/alpha/'));
    await userEvent.keyboard('{F2}');
    const input = await waitFor(() => {
      const found = treeRoot().querySelector<HTMLInputElement>('input[data-item-rename-input]');
      if (found === null) throw new Error('rename input missing');
      return found;
    });
    scenario.holdDestination = 'Projects/renamed';
    await userEvent.fill(input, 'renamed');
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(scenario.moveRequests).toBe(1));
    await waitFor(() => expect(scenario.heldDirectories.length).toBeGreaterThan(0));
    await waitFor(() => row('Projects/refreshed.md'), LISTING_TIMEOUT);

    expect(shownPaths()).toContain('Projects/renamed/notes/alpha-note.md');
  });

  test('the folders and their expanded subfolders stay open while the moves run and after', async () => {
    await mountTree();
    for (const path of ['Projects/beta/', 'Projects/beta/notes/', 'Archive/'])
      await expandFolder(path);
    await waitFor(() => row('Projects/beta/notes/beta-note.md'), LISTING_TIMEOUT);

    await userEvent.click(row('Projects/alpha/'), { modifiers: ['ControlOrMeta'] });
    await userEvent.click(row('Projects/beta/'), { modifiers: ['ControlOrMeta'] });
    await waitFor(() => expect(row('Projects/beta/').getAttribute('aria-selected')).toBe('true'));
    await userEvent.dragAndDrop(row('Projects/beta/'), row('Archive/'));

    await waitFor(() => expect(scenario.moveRequests).toBe(1));
    await afterTheSidebarRefresh();
    await expectMovedNotesShown();

    releaseMove();
    await waitFor(() => expect(scenario.moveRequests).toBe(2));
    await afterTheSidebarRefresh();
    await expectMovedNotesShown();

    releaseMove();
    await waitFor(() => expect(scenario.heldMoves).toHaveLength(0));
    scenario.listingsRead = 0;
    emitDocumentsChanged(['files'], { dirs: ['Projects', 'Archive'] });
    await afterTheSidebarRefresh();
    await expectMovedNotesShown();
  });

  test('a moved folder the user collapses while the batch runs stays collapsed after a refresh', async () => {
    await mountTree();
    for (const path of ['Projects/beta/', 'Projects/beta/notes/', 'Archive/'])
      await expandFolder(path);
    await waitFor(() => row('Projects/beta/notes/beta-note.md'), LISTING_TIMEOUT);

    await userEvent.click(row('Projects/alpha/'), { modifiers: ['ControlOrMeta'] });
    await userEvent.click(row('Projects/beta/'), { modifiers: ['ControlOrMeta'] });
    await waitFor(() => expect(row('Projects/beta/').getAttribute('aria-selected')).toBe('true'));
    await userEvent.dragAndDrop(row('Projects/beta/'), row('Archive/'));
    await waitFor(() => expect(scenario.moveRequests).toBe(1));
    await afterTheSidebarRefresh();

    await userEvent.click(row('Archive/beta/'));
    await waitFor(() => expect(row('Archive/beta/').getAttribute('aria-expanded')).toBe('false'));
    scenario.project = [...scenario.project, page('Archive/fresh.md')];
    emitDocumentsChanged(['files'], { dirs: ['Archive'] });
    await waitFor(() => row('Archive/fresh.md'), LISTING_TIMEOUT);

    expect(row('Archive/beta/').getAttribute('aria-expanded')).toBe('false');
    expect(shownPaths()).not.toContain('Archive/beta/notes/');
    releaseMove();
    await waitFor(() => expect(scenario.moveRequests).toBe(2));
    releaseMove();
  });
});

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  callBrainFiles: (await import('@/test-utils/brain-api-fetch.test-helper')).callBrainFilesByFetch,
}));

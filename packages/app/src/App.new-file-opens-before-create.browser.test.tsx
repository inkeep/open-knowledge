import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { isMacOS } from '@tiptap/core';
import { type ReactNode, useSyncExternalStore } from 'react';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { userEvent } from 'vitest/browser';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { TooltipProvider } from '@/components/ui/tooltip';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { readRecoveredEdits, removeRecoveredEdit } from '@/editor/recovered-edits';
import { localBrainScope, TEST_LOCAL_BRAIN_ID } from '@/editor/stored-names.test-helper';
import { BRAIN_OPEN, type BrainOpenState, setBrainOpenState } from '@/lib/brain-open-store';
import { rememberBrowserLocalBrainId } from '@/lib/brain-scope';
import { clearDocRefusedForStorage, markDocRefusedForStorage } from '@/lib/brain-storage-store';
import { queryClient } from '@/lib/data/query-client';
import type { SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { rememberNewDocumentIntent } from '@/lib/new-doc-intent';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { toast } from '@/lib/toast';
import { brainApiRoute, publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { recordLiveRegions } from '@/test-utils/live-region-frames.test-helper';
import { renderWithI18n } from '../tests/foundation/render-with-i18n.test-helper';

const OPEN_PAGE = 'notes/page-a.md';
const CREATE_FAILED = /^Couldn.t create untitled$/;
const STILL_REFUSED = "Still couldn't create untitled";
const PAGE_MAY_EXIST = 'Your page may already be created. Check Files before trying again.';
const KEPT_ON_DEVICE =
  'Its text is kept on this device as you type, and offered as a recovery copy if you close the window or leave the brain.';
const FAILED_OPEN: BrainOpenState = {
  phase: 'failed',
  failures: [{ file: 'notes.md', mismatch: 'stored-copy' }],
  failureCount: 1,
};

vi.doMock('@/lib/perf', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    ProfilerBoundary: ({ children }: { children: ReactNode }) => children,
  };
});

const FIRST_COLLAB_URL = 'ws://localhost:1/collab';
let collabUrl = FIRST_COLLAB_URL;
const collabUrlSubscribers = new Set<() => void>();

function useShownCollabUrl(): string {
  return useSyncExternalStore(
    (notify) => {
      collabUrlSubscribers.add(notify);
      return () => {
        collabUrlSubscribers.delete(notify);
      };
    },
    () => collabUrl,
  );
}

function showCollabUrl(next: string): void {
  collabUrl = next;
  for (const notify of collabUrlSubscribers) notify();
}

vi.doMock('@/lib/use-collab-url', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    useCollabUrl: () => ({
      collabUrl: useShownCollabUrl(),
      attempts: 0,
      terminal: false,
      lastError: null,
      retry: () => {},
    }),
  };
});

function listingOf(pages: readonly string[], { loading = false } = {}): PageList {
  return pageListDouble({
    pages: new Set(pages),
    pageMeta: new Map(pages.map((page) => [page, { size: 0, modified: '', docExt: '.md' }])),
    folderPaths: new Set(['notes']),
    addPage: listPage,
    loading,
  });
}

let listing = listingOf([OPEN_PAGE]);
const listingSubscribers = new Set<() => void>();

function listPage(documentPath: string): void {
  if (listing.pages.has(documentPath)) return;
  showListing(listingOf([...listing.pages, documentPath]));
}

function publishListing(next: PageList): void {
  setPageListCache({
    pages: next.pages,
    folderPaths: next.folderPaths,
    pagesBySlug: next.pagesBySlug,
    pageExtensions: next.pageExtensions,
    documentIndex: next.documentIndex,
  });
}

function showListing(next: PageList): void {
  listing = next;
  publishListing(next);
  for (const notify of listingSubscribers) notify();
}

function subscribeToListing(notify: () => void): () => void {
  listingSubscribers.add(notify);
  return () => {
    listingSubscribers.delete(notify);
  };
}

function useShownListing(): PageList {
  return useSyncExternalStore(subscribeToListing, () => listing);
}

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    PageListProvider: ({ children }: { children: ReactNode }) => children,
    usePageList: useShownListing,
    useOptionalPageList: useShownListing,
  };
});

vi.doMock('@/components/handoff/TerminalLaunchContext', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, TerminalLaunchProvider: ({ children }: { children: ReactNode }) => children };
});

vi.doMock('@/lib/api-config', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    fetchApiConfig: () =>
      Promise.resolve({
        status: 'ok' as const,
        config: { collabUrl: null, previewUrl: null, port: 0, singleFile: false },
      }),
  };
});

vi.doMock('@/lib/use-server-keepalive', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, useServerKeepalive: () => {} };
});

vi.doMock('@/lib/single-file-mode', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    SingleFileModeProvider: ({ children }: { children: ReactNode }) => children,
    useSingleFileMode: () => false,
  };
});

vi.doMock('@/components/ConnectingBanner', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, ConnectingBanner: () => null };
});

vi.doMock('@/components/SystemDocSubscriber', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, SystemDocSubscriber: () => null };
});

vi.doMock('@/editor/EditorLifecycleFlush', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, EditorLifecycleFlush: () => null };
});

vi.doMock('@/editor/BackgroundThrottleReporter', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, BackgroundThrottleReporter: () => null };
});

vi.doMock('@/editor/StaleTabReloadPrompt', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, StaleTabReloadPrompt: () => null };
});

vi.doMock('@/components/CommandPalette', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, CommandPalette: () => null };
});

vi.doMock('@/components/FileSidebar', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, FileSidebar: () => null };
});

vi.doMock('@/components/acp/AgentThreadClientBinder', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, AgentThreadClientBinder: () => null };
});

vi.doMock('@/components/SessionsHost', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, SessionsHost: () => null };
});

const { App } = await import('./App');
const { usePendingTreeCreates } = await import('@/components/file-tree-pending-creates');

function PendingRows() {
  const rows = usePendingTreeCreates();
  return (
    <ul data-testid="pending-tree-rows">
      {rows.map((row) => (
        <li key={row.treePath}>{row.treePath}</li>
      ))}
    </ul>
  );
}

function pendingRows(): string[] {
  return [...screen.getByTestId('pending-tree-rows').querySelectorAll('li')].map(
    (row) => row.textContent ?? '',
  );
}
const { installSettingsApi } = await import('@/lib/data/settings-api.test-helper');

interface HeldCreate {
  readonly path: string;
  readonly key: string | undefined;
  readonly answer: (response: Response) => void;
}

let creates: HeldCreate[] = [];
let answerEveryCreate: (() => Response) | null = null;
let settingsApi: SettingsApiFake | undefined;

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  if (brainApiRoute(input) === 'documents' && method === 'POST') {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      path?: string;
      idempotencyKey?: string;
    };
    if (answerEveryCreate !== null) {
      creates.push({ path: body.path ?? '', key: body.idempotencyKey, answer: () => {} });
      return answerEveryCreate();
    }
    const { promise, resolve } = Promise.withResolvers<Response>();
    creates.push({ path: body.path ?? '', key: body.idempotencyKey, answer: resolve });
    return promise;
  }
  return new Response(null, { status: 204 });
}

function createdAs(path: string): Response {
  return Response.json({ document: documentItem(path) }, { status: 201 });
}

function nameTaken(): Response {
  return publicApiError(409, 'CONFLICT', 'File already exists.', { reason: 'already_exists' });
}

function tabNamed(name: string): HTMLElement | null {
  return screen.queryByRole('button', { name: new RegExp(`^${name}(\\.md)?$`) });
}

function heldCreate(index: number): Promise<HeldCreate> {
  return waitFor(() => {
    const held = creates[index];
    if (held === undefined) throw new Error(`no create request number ${index + 1} was sent`);
    return held;
  });
}

function renderAppShell(): void {
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <App />
        <BaseToaster />
        <PendingRows />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

async function renderApp(): Promise<void> {
  renderAppShell();
  await waitFor(() => expect(window.document.querySelector('.ProseMirror')).not.toBeNull(), {
    timeout: 10_000,
  });
}

async function pressNewFileShortcut(): Promise<void> {
  await userEvent.keyboard(isMacOS() ? '{Meta>}n{/Meta}' : '{Control>}n{/Control}');
}

function focusedEditor(): HTMLElement | null {
  return window.document.activeElement?.closest<HTMLElement>('.ProseMirror') ?? null;
}

function visibleEditorTexts(): string[] {
  return [...window.document.querySelectorAll<HTMLElement>('.ProseMirror')]
    .filter((editor) => editor.checkVisibility())
    .map((editor) => editor.textContent ?? '');
}

rememberBrowserLocalBrainId(TEST_LOCAL_BRAIN_ID);

const RECOVERY_SCOPE = { namespace: null, storageScope: localBrainScope() };

beforeEach(async () => {
  for (const edit of await readRecoveredEdits(RECOVERY_SCOPE))
    await removeRecoveredEdit(RECOVERY_SCOPE, edit.id);
  creates = [];
  answerEveryCreate = null;
  listing = listingOf([OPEN_PAGE]);
  settingsApi = installSettingsApi({ brainSettings: { local: {} } });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => answer(input, init)),
  );
  window.history.replaceState(null, '', `${window.location.pathname}#/${OPEN_PAGE}`);
  setBrainRuntime(true);
  publishListing(listing);
});

afterEach(() => {
  __resetPageListCacheForTests();
  toast.clearAll();
  cleanup();
  act(() => setBrainOpenState(BRAIN_OPEN));
  presentPendingBrain(null);
  collabUrl = FIRST_COLLAB_URL;
  queryClient.clear();
  setBrainRuntime(false);
  window.localStorage.clear();
  window.history.replaceState(null, '', window.location.pathname);
  settingsApi?.uninstall();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.stubGlobal('fetch', answer);
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe('the New file shortcut', () => {
  test('opens the new page focused and typeable before the server has answered the create', async () => {
    await renderApp();

    await pressNewFileShortcut();

    await waitFor(() => expect(window.location.hash).toBe('#/notes/untitled.md'));
    await waitFor(() => expect(focusedEditor()).not.toBeNull());
    await waitFor(() =>
      expect(creates.map((create) => create.path)).toEqual(['notes/untitled.md']),
    );
    await userEvent.keyboard('Written while the create is out');
    expect(focusedEditor()?.textContent).toBe('Written while the create is out');
    expect(screen.queryByRole('dialog', { name: 'New file' })).toBeNull();

    (await heldCreate(0)).answer(createdAs('notes/untitled.md'));
    await waitFor(() => expect(window.location.hash).toBe('#/notes/untitled.md'));
    expect(visibleEditorTexts()).toContain('Written while the create is out');
  });

  test('an .mdx page named on Home opens for typing before the server has answered the create', async () => {
    rememberNewDocumentIntent(window.location.pathname, 'plan.mdx');
    window.history.replaceState(null, '', `${window.location.pathname}#new-doc`);

    await renderApp();

    const create = await heldCreate(0);
    expect(create.path).toMatch(/(^|\/)plan\.mdx$/);
    await waitFor(() => expect(window.location.hash).toBe(`#/${create.path}`));
    await waitFor(() => expect(focusedEditor()).not.toBeNull());
    expect(screen.queryByRole('heading', { name: 'Page not found' })).toBeNull();
  });

  test('moves the open page and what was typed to the next free name when the name is taken', async () => {
    await renderApp();
    await pressNewFileShortcut();
    await waitFor(() => expect(focusedEditor()).not.toBeNull());
    await userEvent.keyboard('Kept across the rename');

    (await heldCreate(0)).answer(nameTaken());

    await waitFor(() => expect(window.location.hash).toBe('#/notes/untitled-2.md'));
    expect((await heldCreate(1)).path).toBe('notes/untitled-2.md');
    expect(visibleEditorTexts()).toContain('Kept across the rename');
    expect(screen.queryByRole('dialog', { name: 'New file' })).toBeNull();
  });

  test('keeps the page and its text when the server refuses, and Try again sends the create again', async () => {
    await renderApp();
    await pressNewFileShortcut();
    await waitFor(() => expect(focusedEditor()).not.toBeNull());
    await userEvent.keyboard('Not lost to a refusal');

    (await heldCreate(0)).answer(publicApiError(403, 'FORBIDDEN', 'Project access denied', {}));

    expect(
      (await screen.findAllByRole('heading', { name: CREATE_FAILED }, { timeout: 10_000 })).length,
    ).toBeGreaterThan(0);
    expect(screen.getAllByText('Project access denied').length).toBeGreaterThan(0);
    expect(screen.getAllByText(KEPT_ON_DEVICE).length).toBeGreaterThan(0);
    expect(window.location.hash).toBe('#/notes/untitled.md');
    expect(visibleEditorTexts()).toContain('Not lost to a refusal');
    expect(screen.queryByRole('dialog', { name: 'New file' })).toBeNull();

    const tryAgain = screen.getAllByRole('button', { name: 'Try again' })[0] as HTMLElement;
    await userEvent.click(tryAgain);
    await waitFor(() => expect(creates).toHaveLength(2));
    expect(tryAgain.isConnected).toBe(true);
    expect(window.document.activeElement).toBe(tryAgain);
    expect(tryAgain.textContent).toBe('Trying again');
    const retried = await heldCreate(1);
    expect(retried.path).toBe('notes/untitled.md');
    retried.answer(createdAs('notes/untitled.md'));
    await waitFor(() =>
      expect(screen.queryAllByRole('heading', { name: CREATE_FAILED })).toEqual([]),
    );
    expect(visibleEditorTexts()).toContain('Not lost to a refusal');
  });

  test('a Try again the server refuses once more says it still could not create the page', async () => {
    await renderApp();
    await pressNewFileShortcut();
    await waitFor(() => expect(focusedEditor()).not.toBeNull());
    await userEvent.keyboard('Refused twice');
    (await heldCreate(0)).answer(publicApiError(403, 'FORBIDDEN', 'Project access denied', {}));
    expect(
      (await screen.findAllByRole('heading', { name: CREATE_FAILED }, { timeout: 10_000 })).length,
    ).toBeGreaterThan(0);
    expect(screen.queryAllByRole('heading', { name: STILL_REFUSED })).toEqual([]);

    await userEvent.click(screen.getAllByRole('button', { name: 'Try again' })[0] as HTMLElement);
    (await heldCreate(1)).answer(publicApiError(403, 'FORBIDDEN', 'Project access denied', {}));

    expect(
      (await screen.findAllByRole('heading', { name: STILL_REFUSED }, { timeout: 10_000 })).length,
    ).toBeGreaterThan(0);
    expect(visibleEditorTexts()).toContain('Refused twice');
  });

  test('retrying a dismissed create from its secondary card announces each result while storage still leads', async () => {
    await renderApp();
    await act(async () => markDocRefusedForStorage(OPEN_PAGE));
    onTestFinished(() => clearDocRefusedForStorage(OPEN_PAGE));
    await pressNewFileShortcut();
    const refusal = () => publicApiError(403, 'FORBIDDEN', 'Project access denied', {});
    (await heldCreate(0)).answer(refusal());
    const tray = await screen.findByRole('region', { name: 'Notifications' });
    const notice = await within(tray).findByRole('dialog', { name: CREATE_FAILED });
    await userEvent.click(within(notice).getByRole('button', { name: 'Close toast' }));
    await waitFor(() => expect(notice).not.toBeInTheDocument());
    const dot = screen.getByTestId('sync-status-dot');
    const lead = "This computer's disk is full";
    expect(dot).toHaveAccessibleName(lead);
    await userEvent.click(dot);
    const popover = await screen.findByTestId('sync-status-popover');
    const retry = () => within(popover).getByRole('button', { name: 'Try again' });
    const events = recordLiveRegions();
    const status = screen.getByTestId('sync-status-announcer');
    expect(status).toHaveTextContent(lead);
    const writes = (text: string) =>
      events().filter(
        (event) =>
          event.kind === 'write' &&
          event.element === status &&
          event.state.exposed &&
          !event.state.busy &&
          event.state.text.includes(text),
      );
    await userEvent.click(retry());
    const firstRetry = await heldCreate(1);
    const trying = 'Trying again to create untitled';
    await waitFor(() => expect(writes(trying)).toHaveLength(1));
    firstRetry.answer(refusal());
    await within(popover).findByRole('heading', { name: STILL_REFUSED });
    await waitFor(() => expect(writes(STILL_REFUSED)).toHaveLength(1));
    expect(within(tray).queryByRole('dialog', { name: /couldn.t create untitled/i })).toBeNull();
    await userEvent.click(retry());
    const secondRetry = await heldCreate(2);
    await waitFor(() => expect(writes(trying)).toHaveLength(2));
    secondRetry.answer(nameTaken());
    const renamed = await heldCreate(3);
    expect(renamed.path).toBe('notes/untitled-2.md');
    await waitFor(() =>
      expect(within(popover).queryByRole('heading', { name: STILL_REFUSED })).toBeNull(),
    );
    expect(writes('Page created')).toHaveLength(0);
    renamed.answer(createdAs('notes/untitled-2.md'));
    await waitFor(() => expect(writes('Page created')).toHaveLength(1));
    expect(dot).toHaveAccessibleName(lead);
    expect(within(popover).queryByRole('heading', { name: STILL_REFUSED })).toBeNull();
    expect(within(tray).queryByRole('dialog', { name: /couldn.t create untitled/i })).toBeNull();
    expect(
      events().filter(
        (event) =>
          event.kind === 'write' &&
          event.element === tray &&
          /couldn.t create untitled/i.test(event.state.text),
      ),
    ).toEqual([]);
  });

  test("a pool rebuilt while a create is out takes the new page's pending row away", async () => {
    await renderApp();
    await pressNewFileShortcut();
    await waitFor(() => expect(creates).toHaveLength(1));
    await waitFor(() => expect(pendingRows()).toEqual(['notes/untitled.md']));

    act(() => showCollabUrl('ws://localhost:2/collab'));

    await waitFor(() => expect(pendingRows()).toEqual([]));
  });

  test('a second press while the first create is out opens another page under the next name', async () => {
    await renderApp();
    await pressNewFileShortcut();
    await waitFor(() => expect(window.location.hash).toBe('#/notes/untitled.md'));
    await waitFor(() => expect(focusedEditor()).not.toBeNull());
    focusedEditor()?.blur();

    await pressNewFileShortcut();

    await waitFor(() => expect(window.location.hash).toBe('#/notes/untitled-2.md'));
    await waitFor(() =>
      expect(creates.map((create) => create.path)).toEqual([
        'notes/untitled.md',
        'notes/untitled-2.md',
      ]),
    );
  });

  test('a name taken while the person is typing keeps the cursor in the page under its new name', async () => {
    await renderApp();
    await pressNewFileShortcut();
    await waitFor(() => expect(focusedEditor()).not.toBeNull());
    await userEvent.keyboard('Typed before ');
    const editorUnderFirstName = focusedEditor();

    (await heldCreate(0)).answer(nameTaken());
    await waitFor(() => expect(window.location.hash).toBe('#/notes/untitled-2.md'));
    await waitFor(() => {
      const editor = focusedEditor();
      expect(editor).not.toBeNull();
      expect(editor).not.toBe(editorUnderFirstName);
      expect(editor?.textContent).toBe('Typed before ');
    });
    await userEvent.keyboard('and after the move');

    expect(focusedEditor()?.textContent).toBe('Typed before and after the move');
  });

  test('a page still waiting for its create keeps its tab when another new page is listed first', async () => {
    await renderApp();
    await pressNewFileShortcut();
    await waitFor(() => expect(focusedEditor()).not.toBeNull());
    await userEvent.keyboard('Still mine');
    focusedEditor()?.blur();
    await pressNewFileShortcut();
    await waitFor(() => expect(window.location.hash).toBe('#/notes/untitled-2.md'));

    (await heldCreate(1)).answer(createdAs('notes/untitled-2.md'));
    await waitFor(() => expect(listing.pages.has('notes/untitled-2.md')).toBe(true));

    expect(tabNamed('untitled')).not.toBeNull();
    await userEvent.click(tabNamed('untitled') as HTMLElement);
    await waitFor(() => expect(window.location.hash).toBe('#/notes/untitled.md'));
    await waitFor(() => expect(visibleEditorTexts()).toContain('Still mine'));
  });

  test('closing the tab of a page still waiting for its create does not cancel it', async () => {
    await renderApp();
    await pressNewFileShortcut();
    await waitFor(() => expect(focusedEditor()).not.toBeNull());
    await userEvent.keyboard('Closed before it was created');

    await userEvent.click(
      screen.getByRole('button', { name: /^Close (notes\/)?untitled(\.md)?$/ }),
    );
    await waitFor(() => expect(tabNamed('untitled')).toBeNull());
    (await heldCreate(0)).answer(createdAs('notes/untitled.md'));

    await waitFor(() => expect(listing.pages.has('notes/untitled.md')).toBe(true));
    expect(screen.queryAllByRole('heading', { name: CREATE_FAILED })).toEqual([]);
    window.location.hash = '#/notes/untitled.md';
    await waitFor(() => expect(visibleEditorTexts()).toContain('Closed before it was created'));
  });

  test('closing the tab of a refused page takes its card away', async () => {
    await renderApp();
    await pressNewFileShortcut();
    await waitFor(() => expect(focusedEditor()).not.toBeNull());
    await userEvent.keyboard('Refused, then closed');
    (await heldCreate(0)).answer(publicApiError(403, 'FORBIDDEN', 'Project access denied', {}));
    expect(
      (await screen.findAllByRole('heading', { name: CREATE_FAILED }, { timeout: 10_000 })).length,
    ).toBeGreaterThan(0);

    await userEvent.click(
      screen.getByRole('button', { name: /^Close (notes\/)?untitled(\.md)?$/ }),
    );

    await waitFor(() =>
      expect(screen.queryAllByRole('heading', { name: CREATE_FAILED })).toEqual([]),
    );
  });

  test('a press while the page list is loading opens the page at once, and a name taken before the list arrives moves it to the next free name', async () => {
    await renderApp();
    act(() => showListing(listingOf([OPEN_PAGE], { loading: true })));

    await pressNewFileShortcut();
    await waitFor(() => expect(tabNamed('untitled')).not.toBeNull());
    await waitFor(() => expect(focusedEditor()).not.toBeNull());
    expect(window.location.hash).toBe('#/notes/untitled.md');
    await waitFor(() =>
      expect(creates.map((create) => create.path)).toEqual(['notes/untitled.md']),
    );
    await userEvent.keyboard('Typed while the list loads');

    (await heldCreate(0)).answer(nameTaken());
    await waitFor(() => expect(window.location.hash).toBe('#/notes/untitled-2.md'));
    await waitFor(() =>
      expect(creates.map((create) => create.path)).toEqual([
        'notes/untitled.md',
        'notes/untitled-2.md',
      ]),
    );

    act(() => showListing(listingOf([OPEN_PAGE, 'notes/untitled.md'])));
    (await heldCreate(1)).answer(createdAs('notes/untitled-2.md'));
    await waitFor(() => expect(listing.pages.has('notes/untitled-2.md')).toBe(true));
    expect(window.location.hash).toBe('#/notes/untitled-2.md');
    expect(tabNamed('untitled-2')).not.toBeNull();
    expect(visibleEditorTexts()).toContain('Typed while the list loads');
  });

  test('each press while the page list is loading opens its own page, and both keep their tabs once the list arrives', async () => {
    await renderApp();
    act(() => showListing(listingOf([OPEN_PAGE], { loading: true })));

    await pressNewFileShortcut();
    await waitFor(() => expect(focusedEditor()).not.toBeNull());
    focusedEditor()?.blur();
    await pressNewFileShortcut();
    await waitFor(() => expect(window.location.hash).toBe('#/notes/untitled-2.md'));
    await waitFor(() =>
      expect(creates.map((create) => create.path)).toEqual([
        'notes/untitled.md',
        'notes/untitled-2.md',
      ]),
    );
    expect(tabNamed('untitled')).not.toBeNull();
    expect(tabNamed('untitled-2')).not.toBeNull();

    act(() => showListing(listingOf([OPEN_PAGE, 'notes/page-b'])));

    expect(tabNamed('untitled')).not.toBeNull();
    expect(tabNamed('untitled-2')).not.toBeNull();
  });

  test('a name taken after Back while the page list is loading leaves the person on the page they went back to', async () => {
    await renderApp();
    act(() => showListing(listingOf([OPEN_PAGE], { loading: true })));

    await pressNewFileShortcut();
    await waitFor(() => expect(tabNamed('untitled')).not.toBeNull());
    expect(window.location.hash).toBe('#/notes/untitled.md');
    await waitFor(() =>
      expect(creates.map((create) => create.path)).toEqual(['notes/untitled.md']),
    );
    window.history.back();
    await waitFor(() => expect(window.location.hash).toBe('#/notes/page-a.md'));

    (await heldCreate(0)).answer(nameTaken());
    await waitFor(() =>
      expect(creates.map((create) => create.path)).toEqual([
        'notes/untitled.md',
        'notes/untitled-2.md',
      ]),
    );
    expect(window.location.hash).toBe('#/notes/page-a.md');
    await waitFor(() => expect(tabNamed('untitled-2')).not.toBeNull());

    act(() => showListing(listingOf([OPEN_PAGE, 'notes/untitled.md'])));

    await waitFor(() =>
      expect(
        tabNamed('page-a')?.closest('[data-editor-tab-sortable]')?.getAttribute('aria-current'),
      ).toBe('page'),
    );
    expect(window.location.hash).toBe('#/notes/page-a.md');
    expect(tabNamed('untitled-2')).not.toBeNull();
  });

  test('a name taken after the page opened leaves Back going to the page before the press', async () => {
    await renderApp();
    await pressNewFileShortcut();
    await waitFor(() => expect(creates).toHaveLength(1));
    await waitFor(() => expect(tabNamed('untitled')).not.toBeNull());
    expect(window.location.hash).toBe('#/notes/untitled.md');

    (await heldCreate(0)).answer(nameTaken());
    await waitFor(() => expect(window.location.hash).toBe('#/notes/untitled-2.md'));
    await waitFor(() =>
      expect(creates.map((create) => create.path)).toEqual([
        'notes/untitled.md',
        'notes/untitled-2.md',
      ]),
    );
    window.history.back();

    await waitFor(() => expect(window.location.hash).toBe('#/notes/page-a.md'));
  });

  test('a name taken after the person moved to another page leaves them on that page', async () => {
    await renderApp();
    await pressNewFileShortcut();
    await waitFor(() => expect(creates).toHaveLength(1));
    await waitFor(() => expect(tabNamed('untitled')).not.toBeNull());
    await userEvent.click(tabNamed('page-a') as HTMLElement);
    await waitFor(() => expect(window.location.hash).toBe('#/notes/page-a.md'));

    (await heldCreate(0)).answer(nameTaken());

    await waitFor(() =>
      expect(creates.map((create) => create.path)).toEqual([
        'notes/untitled.md',
        'notes/untitled-2.md',
      ]),
    );
    expect(window.location.hash).toBe('#/notes/page-a.md');
    await waitFor(() => expect(tabNamed('untitled-2')).not.toBeNull());
  });

  test('sends every try of one new page with the same idempotency key', async () => {
    let tries = 0;
    answerEveryCreate = () => {
      tries += 1;
      return tries === 1
        ? publicApiError(503, 'SERVICE_UNAVAILABLE', 'Busy', {})
        : createdAs('notes/untitled.md');
    };
    await renderApp();

    await pressNewFileShortcut();

    await waitFor(() => expect(creates).toHaveLength(2), { timeout: 10_000 });
    const [first] = creates;
    expect(first?.key).toEqual(expect.any(String));
    expect(creates.map(({ path, key }) => ({ path, key }))).toEqual([
      { path: 'notes/untitled.md', key: first?.key },
      { path: 'notes/untitled.md', key: first?.key },
    ]);
  });

  test('in a brain still being set up, the tab does not open before the page is recorded on this device', async () => {
    await renderApp();
    act(() => presentPendingBrain('brain-being-set-up'));

    await pressNewFileShortcut();

    expect(
      await screen.findByRole('dialog', { name: 'New file' }, { timeout: 10_000 }),
    ).toBeTruthy();
    expect(window.location.hash).toBe('#/notes/page-a.md');
    expect(creates).toEqual([]);
  });

  test('in a brain that did not finish opening, the tab waits for the create answer as before', async () => {
    await renderApp();
    act(() => setBrainOpenState(FAILED_OPEN));

    await pressNewFileShortcut();
    await waitFor(() => expect(creates).toHaveLength(1));

    expect(window.location.hash).toBe('#/notes/page-a.md');
    (await heldCreate(0)).answer(createdAs('notes/untitled.md'));
    await waitFor(() => expect(window.location.hash).toBe('#/notes/untitled.md'));
  });

  test('in a brain that did not finish opening, a refused create from Home reopens New file with the name it tried', async () => {
    showListing(listingOf([OPEN_PAGE, 'Meeting notes.md', 'notes/Meeting notes.md']));
    act(() => setBrainOpenState(FAILED_OPEN));
    rememberNewDocumentIntent(window.location.pathname, 'Meeting notes.md');
    window.history.replaceState(null, '', `${window.location.pathname}#new-doc`);
    renderAppShell();

    const create = await heldCreate(0);
    expect(create.path).toMatch(/(^|\/)Meeting notes-2\.md$/);
    create.answer(publicApiError(403, 'FORBIDDEN', 'Project access denied', {}));

    const dialog = await screen.findByRole('dialog', { name: 'New file' }, { timeout: 10_000 });
    await waitFor(() =>
      expect(
        within(dialog).getByRole<HTMLInputElement>('textbox', { name: 'File name' }).value,
      ).toBe('Meeting notes-2.md'),
    );
  });

  test('in a brain that did not finish opening, an unconfirmed create says so and the tab does not open', async () => {
    await renderApp();
    act(() => setBrainOpenState(FAILED_OPEN));

    answerEveryCreate = () => publicApiError(504, 'GATEWAY_TIMEOUT', 'Gateway Timeout', {});

    await pressNewFileShortcut();

    expect(await screen.findByText(PAGE_MAY_EXIST, {}, { timeout: 15_000 })).toBeTruthy();
    expect(window.location.hash).toBe('#/notes/page-a.md');
  });
});

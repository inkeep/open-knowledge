import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { type ReactNode, useSyncExternalStore } from 'react';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import {
  type RecoveredEdit,
  readRecoveredEdits,
  removeRecoveredEdit,
  saveRecoveredEdit,
} from '@/editor/recovered-edits';
import { recoveryCopyOffers } from '@/editor/recovery-copy-offers';
import { localBrainScope, TEST_LOCAL_BRAIN_ID } from '@/editor/stored-names.test-helper';
import { BRAIN_OPEN, setBrainOpenState } from '@/lib/brain-open-store';
import { rememberBrowserLocalBrainId } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import type { SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { toast } from '@/lib/toast';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../tests/foundation/render-with-i18n.test-helper';

const OPEN_PAGE = 'notes/page-a';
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

function heldCreate(index: number): Promise<HeldCreate> {
  return waitFor(() => {
    const held = creates[index];
    if (held === undefined) throw new Error(`no create request number ${index + 1} was sent`);
    return held;
  });
}

async function renderApp() {
  renderWithI18n(<BaseToaster />);
  const app = renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <App />
        <PendingRows />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  await waitFor(() => expect(window.document.querySelector('.ProseMirror')).not.toBeNull(), {
    timeout: 10_000,
  });
  return app;
}

function visibleEditorTexts(): string[] {
  return [...window.document.querySelectorAll<HTMLElement>('.ProseMirror')]
    .filter((editor) => editor.checkVisibility())
    .map((editor) => editor.textContent ?? '');
}

rememberBrowserLocalBrainId(TEST_LOCAL_BRAIN_ID);

const RECOVERY_SCOPE = { namespace: null, storageScope: localBrainScope() };
const HELD_PAGE = 'notes/untitled.md';
const HELD_DOCUMENT = documentItem(HELD_PAGE, { brainId: TEST_LOCAL_BRAIN_ID });
const KEY_OF_THE_CRASHED_WINDOW = crypto.randomUUID();
const FORGOTTEN_KEY = crypto.randomUUID();
const KEPT_TEXT = 'Kept through a crash';

const recoveryTitleStart = 'Unsent edits to notes/untitled were saved on this device';

function expectNoRecoveryOffer(): void {
  expect(recoveryCopyOffers().map(({ documentPath }) => documentPath)).not.toContain(HELD_PAGE);
  expect(shownNotices().filter(({ title }) => title?.startsWith(recoveryTitleStart))).toHaveLength(
    0,
  );
}

function heldPageState(text: string): Uint8Array {
  const doc = new Y.Doc();
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(text)]);
  doc.getXmlFragment('default').push([paragraph]);
  const state = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return state;
}

async function keepCopyOfCrashedWindow(resume: RecoveredEdit['resume']): Promise<void> {
  await saveRecoveredEdit(RECOVERY_SCOPE, {
    documentPath: HELD_PAGE,
    branch: '_unknown_',
    markdown: `${KEPT_TEXT}\n`,
    reason: 'page-not-created',
    editorKind: undefined,
    heldBy: `ok-held-page-copy:${crypto.randomUUID()}`,
    heldState: heldPageState(KEPT_TEXT),
    ...(resume === undefined ? {} : { resume }),
  });
}

async function copiesOfHeldPage(): Promise<RecoveredEdit[]> {
  return (await readRecoveredEdits(RECOVERY_SCOPE)).filter(
    (edit) => edit.documentPath === HELD_PAGE,
  );
}

beforeEach(async () => {
  for (const edit of await readRecoveredEdits(RECOVERY_SCOPE))
    await removeRecoveredEdit(RECOVERY_SCOPE, edit.id);
  creates = [];
  answerEveryCreate = null;
  listing = listingOf([OPEN_PAGE]);
  settingsApi = installSettingsApi({ brainSettings: { local: {} } });
  settingsApi.replaceEveryAnswer('brains.documents.get', HELD_DOCUMENT);
  settingsApi.failEvery(
    'brains.documents.get',
    { status: 404, message: 'Document not found', data: { resource: 'document' } },
    (request) => request.params.documentId !== HELD_DOCUMENT.id,
  );
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => answer(input, init)),
  );
  window.history.replaceState(null, '', `${window.location.pathname}#/${HELD_PAGE}`);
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

describe('a new page a window was still creating when it crashed', () => {
  test('opens again with what was typed, and its create is sent once, under the key the crashed window used', async () => {
    await keepCopyOfCrashedWindow({
      create: 'sending',
      idempotencyKey: KEY_OF_THE_CRASHED_WINDOW,
      keyFirstSentAt: Date.now() - 60_000,
    });

    await renderApp();

    await waitFor(
      () =>
        expect(creates.map(({ path, key }) => ({ path, key }))).toEqual([
          { path: HELD_PAGE, key: KEY_OF_THE_CRASHED_WINDOW },
        ]),
      { timeout: 10_000 },
    );
    await waitFor(() => expect(visibleEditorTexts()).toContain(KEPT_TEXT));
    expect(pendingRows()).toEqual([HELD_PAGE]);
    expectNoRecoveryOffer();

    (await heldCreate(0)).answer(Response.json({ document: HELD_DOCUMENT }, { status: 201 }));

    await waitFor(() => expect(pendingRows()).toEqual([]));
    expect(visibleEditorTexts()).toContain(KEPT_TEXT);
    expect(creates).toHaveLength(1);
    expectNoRecoveryOffer();
  });

  test('offers the draft for recovery once the original key has expired', async () => {
    await keepCopyOfCrashedWindow({
      create: 'sending',
      idempotencyKey: FORGOTTEN_KEY,
      keyFirstSentAt: Date.now() - 20 * 60_000,
    });

    await renderApp();

    await waitFor(
      () =>
        expect(recoveryCopyOffers().map(({ documentPath }) => documentPath)).toContain(HELD_PAGE),
      { timeout: 10_000 },
    );
    expect(creates).toEqual([]);
    expect(pendingRows()).toEqual([]);
    expect((await copiesOfHeldPage()).map(({ markdown }) => markdown)).toEqual([`${KEPT_TEXT}\n`]);
  });

  test('a page whose create was refused before the crash is offered as a recovery copy and not created again', async () => {
    await keepCopyOfCrashedWindow(undefined);

    const app = await renderApp();

    await waitFor(
      () =>
        expect(recoveryCopyOffers().map(({ documentPath }) => documentPath)).toContain(HELD_PAGE),
      { timeout: 10_000 },
    );
    expect(creates).toEqual([]);
    expect(pendingRows()).toEqual([]);
    expect(await copiesOfHeldPage()).toHaveLength(1);

    app.unmount();
    await waitFor(() =>
      expect(shownNotices()).toContainEqual(
        expect.objectContaining({
          type: 'warning',
          title: `${recoveryTitleStart} because the page wasn't created.`,
        }),
      ),
    );
  });
});

import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { installSettingsApi, type SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { anchorFromHash, hashFromDocPath, pushHashWithoutNavigation } from '@/lib/doc-hash';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

function pageHash(docName: string, anchor?: string | null): string {
  return hashFromDocPath(storedDocumentPath(`${docName}.md`), anchor);
}

vi.mock('@/lib/use-collab-url', () => ({
  useCollabUrl: () => ({
    collabUrl: 'ws://localhost:1/collab',
    attempts: 0,
    terminal: false,
    lastError: null,
    retry: () => {},
  }),
}));

setBrainRuntime(false);

const { DocumentProvider, useDocumentContext } = await import('./DocumentContext');
const { docTabId } = await import('./editor-tabs');
const { ProviderPool } = await import('./provider-pool');
const { documentIndexOf } = await import('./document-index');
const { __resetPageListCacheForTests, setPageListCache } = await import('./page-list-cache');

function listPages(...docNames: readonly string[]): void {
  setPageListCache({
    pages: new Set(docNames),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    documentIndex: documentIndexOf(
      new Map(docNames.map((docName) => [docName, storedDocumentPath(`${docName}.md`)])),
      true,
    ),
  });
}

const START = 'guide/start';
const DRAFT = 'guide/draft';
const FINAL = 'guide/final';
const OTHER = 'guide/other';
const ARCHIVED_START = 'archive/start';
const DRAFT_SECTION = 'intro';

type RenameState = 'idle' | 'pending' | 'settled' | 'failed';

function Harness() {
  const ctx = useDocumentContext();
  const [renameState, setRenameState] = useState<RenameState>('idle');
  const open = (docName: string, anchor?: string) => {
    ctx.openTarget(
      { kind: 'doc', target: docName, docName },
      { disposition: 'permanent', consumeActiveNewTab: false },
    );
    pushHashWithoutNavigation(pageHash(docName, anchor), 'permanent');
  };
  const move = (fromDocName: string, toDocName: string) => {
    setRenameState('pending');
    void ctx.reconcileLocalRename({ renamed: [{ fromDocName, toDocName }] }).then(
      () => setRenameState('settled'),
      () => setRenameState('failed'),
    );
  };
  return (
    <>
      <span data-testid="tab-session">{ctx.tabSessionLoaded ? 'loaded' : 'loading'}</span>
      <span data-testid="open-tabs">{ctx.openTabs.join('|')}</span>
      <span data-testid="active-tab">{ctx.activeTabId ?? ''}</span>
      <span data-testid="rename-state">{renameState}</span>
      <Button onClick={() => open(START)}>Open start</Button>
      <Button onClick={() => open(DRAFT)}>Open draft</Button>
      <Button onClick={() => open(DRAFT, DRAFT_SECTION)}>Open draft at its intro section</Button>
      <Button onClick={() => open(OTHER)}>Open other</Button>
      <Button onClick={() => move(DRAFT, FINAL)}>Move draft to final</Button>
      <Button onClick={() => move(START, ARCHIVED_START)}>Move start to the archive</Button>
    </>
  );
}

async function renderHarness() {
  renderWithI18n(
    <DocumentProvider>
      <Harness />
    </DocumentProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('tab-session').textContent).toBe('loaded'));
}

async function click(name: string) {
  await userEvent.click(screen.getByRole('button', { name }));
}

async function openAndAwaitAddress(name: string, docName: string) {
  await click(name);
  await waitFor(() => expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(docName)));
  expect(window.location.hash).toBe(`#/${docName}.md`);
}

async function awaitRenameSettled() {
  await waitFor(() => expect(screen.getByTestId('rename-state').textContent).toBe('settled'));
}

async function goBack(): Promise<void> {
  const traversed = new Promise<void>((resolve) => {
    window.addEventListener('popstate', () => resolve(), { once: true });
  });
  window.history.back();
  await traversed;
}

function holdRenamePersistence() {
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  const persistence = vi
    .spyOn(ProviderPool.prototype, 'renameAndClearPersistence')
    .mockImplementation(() => held);
  onTestFinished(() => release());
  return { persistence, release };
}

let settingsApi: SettingsApiFake | undefined;

beforeEach(() => {
  listPages(START, DRAFT, OTHER);
  window.history.pushState(null, '', window.location.pathname);
  settingsApi = installSettingsApi();
});

afterEach(() => {
  cleanup();
  __resetPageListCacheForTests();
  settingsApi?.uninstall();
  vi.restoreAllMocks();
  window.localStorage.clear();
  window.history.replaceState(null, '', window.location.pathname);
});

describe('browser history when a page is moved on this device', () => {
  test('Back after moving the open page returns to the page opened before it, leaving no entry at the old name', async () => {
    await renderHarness();
    await openAndAwaitAddress('Open start', START);
    await openAndAwaitAddress('Open draft', DRAFT);

    await click('Move draft to final');
    await awaitRenameSettled();

    expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(FINAL));
    expect(window.location.hash).toBe('#/guide/draft.md');

    listPages(START, FINAL, OTHER);
    await waitFor(() => expect(window.location.hash).toBe('#/guide/final.md'));

    await goBack();

    expect(window.location.hash).toBe('#/guide/start.md');
  });

  test('Back after moving a page opened at one of its sections returns to the page opened before it', async () => {
    await renderHarness();
    await openAndAwaitAddress('Open start', START);
    await click('Open draft at its intro section');
    await waitFor(() => expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(DRAFT)));
    expect(window.location.hash).toBe('#/guide/draft.md#intro');

    await click('Move draft to final');
    await awaitRenameSettled();

    expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(FINAL));
    listPages(START, FINAL, OTHER);
    await waitFor(() => expect(window.location.hash.startsWith('#/guide/final.md')).toBe(true));
    expect(anchorFromHash(window.location.hash)).toBeNull();

    await goBack();

    expect(window.location.hash).toBe('#/guide/start.md');
  });

  test('moving a page that is not the one in front leaves the address and history unchanged', async () => {
    await renderHarness();
    await openAndAwaitAddress('Open start', START);
    await openAndAwaitAddress('Open draft', DRAFT);

    await click('Move start to the archive');
    await awaitRenameSettled();

    expect(screen.getByTestId('open-tabs').textContent).toContain(docTabId(ARCHIVED_START));
    expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(DRAFT));
    expect(window.location.hash).toBe('#/guide/draft.md');
    listPages(ARCHIVED_START, DRAFT, OTHER);
    expect(window.location.hash).toBe('#/guide/draft.md');

    await goBack();

    expect(window.location.hash).toBe('#/guide/start.md');
  });

  test('a page opened while a move of the previous page is still saving keeps its address once the move finishes', async () => {
    const { persistence, release } = holdRenamePersistence();
    await renderHarness();
    await openAndAwaitAddress('Open start', START);
    await openAndAwaitAddress('Open draft', DRAFT);

    await click('Move draft to final');
    await waitFor(() => expect(persistence).toHaveBeenCalledWith(DRAFT, FINAL));
    expect(screen.getByTestId('rename-state').textContent).toBe('pending');
    await openAndAwaitAddress('Open other', OTHER);

    release();
    await awaitRenameSettled();

    expect(screen.getByTestId('open-tabs').textContent).toContain(docTabId(FINAL));
    expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(OTHER));
    expect(window.location.hash).toBe('#/guide/other.md');
    listPages(START, FINAL, OTHER);
    expect(window.location.hash).toBe('#/guide/other.md');
  });
});

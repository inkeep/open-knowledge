import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import {
  __resetPageListCacheForTests,
  invalidatePageListCache,
  setPageListCache,
} from '@/editor/page-list-cache';
import { brainDirectoryScope } from '@/lib/brain-directory-scope';
import type { ListingRefreshOutcome } from './PageListContext';

interface FakePoolEntry {
  documentPath: string;
  provider: {
    document: Y.Doc;
    awareness: Awareness;
    configuration: { name: string };
    on(event: string, listener: () => void): void;
    off(event: string, listener: () => void): void;
  };
  poolEventId: string;
  lastAccessedAt: number;
}

const poolEntries: FakePoolEntry[] = [];
let pageList = pageListDouble();

vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
  useOptionalDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
}));
vi.doMock('./PageListContext', () => ({
  usePageList: () => pageList,
}));
vi.doMock('@/editor/TiptapEditor', () => ({
  TiptapEditor: () => (
    <div
      data-markdown-editor="wysiwyg"
      className="ProseMirror"
      contentEditable
      suppressContentEditableWarning
    />
  ),
}));
const { promise: sourceEditorLoaded, resolve: releaseSourceEditor } = Promise.withResolvers<void>();
vi.doMock('@/editor/SourceEditor', async () => {
  await sourceEditorLoaded;
  return {
    SourceEditor: () => (
      <div
        data-source-editor
        className="cm-content"
        contentEditable
        suppressContentEditableWarning
      />
    ),
  };
});
vi.doMock('./PageHeader', () => ({
  PageHeader: () => <div data-markdown-editor="page-header" />,
}));
vi.doMock('./PropertyPanel', () => ({
  PropertyPanel: () => <div data-markdown-editor="properties" />,
}));
vi.doMock('./DocumentBoundary', () => ({
  DocumentBoundary: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.doMock('./DocumentErrorBoundary', () => ({
  DocumentErrorBoundary: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

await import('./TextDocEditor');
const { EditorActivityPool } = await import('./EditorActivityPool');
const { ConflictsProvider } = await import('@/hooks/use-conflicts');
const { __resetRenameSnapshotStore, __resetCacheForTests } = await import('@/editor/editor-cache');

const MAKEFILE = 'Makefile';
const README = 'README';
const RECIPE = 'build:\n\techo building\n';

function makeEntry(documentPath: string): FakePoolEntry {
  const document = new Y.Doc();
  document.getText('source').insert(0, RECIPE);
  return {
    documentPath,
    provider: {
      document,
      awareness: new Awareness(document),
      configuration: { name: documentPath },
      on: () => {},
      off: () => {},
    },
    poolEventId: `pool-${documentPath}`,
    lastAccessedAt: 1,
  };
}

function listMakefileAsFile(): void {
  setPageListCache({
    pages: new Set(),
    folderPaths: new Set(),
    filePaths: new Set([MAKEFILE]),
    pagesBySlug: new Map(),
    scope: brainDirectoryScope(),
  });
}

function listReadmeAsPage(): void {
  setPageListCache({
    pages: new Set([README]),
    folderPaths: new Set(),
    filePaths: new Set(),
    pagesBySlug: new Map(),
    pageExtensions: new Map([[README, '.md']]),
    scope: brainDirectoryScope(),
  });
}

function resetListingScope(): void {
  invalidatePageListCache();
}

function watchMarkdownEditors(): () => boolean {
  let mounted = false;
  const observer = new MutationObserver(() => {
    if (document.querySelector('[data-markdown-editor]') !== null) mounted = true;
  });
  observer.observe(document.body, { childList: true, subtree: true });
  onTestFinished(() => observer.disconnect());
  return () => mounted || document.querySelector('[data-markdown-editor]') !== null;
}

function pool(documentPath = MAKEFILE, focusedPath = documentPath, isSourceMode = false) {
  return (
    <ConflictsProvider>
      <EditorActivityPool
        activePath={documentPath}
        focusedPath={focusedPath}
        isSourceMode={isSourceMode}
        onRecycle={() => {}}
      />
    </ConflictsProvider>
  );
}

function laidOut(): void {
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(
    () => [new DOMRect(0, 0, 100, 20)] as unknown as DOMRectList,
  );
  const style = document.createElement('style');
  style.textContent = '.ok-mode-hidden { visibility: hidden; }';
  document.head.append(style);
  onTestFinished(() => style.remove());
}

async function retryListingThenPlace(
  place: () => void,
  refetch: () => Promise<ListingRefreshOutcome>,
) {
  const retry = await screen.findByRole('button', { name: 'Try again' });
  await waitFor(() => expect(document.activeElement).toBe(retry));
  await act(async () => retry.click());
  pageList = pageListDouble({ refetch });
  act(() => place());
}

function focusElsewhere(): HTMLElement {
  const elsewhere = document.createElement('button');
  elsewhere.textContent = 'another pane';
  document.body.append(elsewhere);
  onTestFinished(() => elsewhere.remove());
  elsewhere.focus();
  return elsewhere;
}

function textEditorContents(): string[] {
  return [...document.querySelectorAll<HTMLElement>('[data-text-doc-editor] .cm-content')].map(
    (content) => content.textContent ?? '',
  );
}

function paneAnnouncementRegion(): Element {
  const region = document.querySelector('[data-slot="editor-pane-announcement"]');
  if (region === null) throw new Error('The editor pane mounted no live region');
  return region;
}

describe('an extensionless name listed as a text document', () => {
  beforeEach(() => {
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response('{"conflicts":[]}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )) as typeof fetch;
    __resetPageListCacheForTests();
    __resetRenameSnapshotStore();
    poolEntries.length = 0;
    pageList = pageListDouble();
  });

  afterEach(() => {
    cleanup();
    __resetCacheForTests();
    __resetRenameSnapshotStore();
    __resetPageListCacheForTests();
    for (const entry of poolEntries) {
      entry.provider.awareness.destroy();
      entry.provider.document.destroy();
    }
    poolEntries.length = 0;
    vi.restoreAllMocks();
  });

  test('a restored Makefile tab mounts no editor until the listing places it, then only the text editor', async () => {
    let markdownEditorMounted = false;
    const observer = new MutationObserver(() => {
      if (document.querySelector('[data-markdown-editor]') !== null) markdownEditorMounted = true;
    });
    observer.observe(document.body, { childList: true, subtree: true });
    onTestFinished(() => observer.disconnect());
    poolEntries.push(makeEntry(MAKEFILE));

    render(pool());
    expect(await screen.findByTestId('editor-scroll-container')).toBeTruthy();
    await act(async () => {});
    expect(textEditorContents()).toEqual([]);
    expect(markdownEditorMounted).toBe(false);
    expect(screen.getByRole('status', { name: 'Loading document' })).toBeTruthy();

    act(() => listMakefileAsFile());

    await waitFor(() => expect(textEditorContents()).toEqual([RECIPE.replaceAll('\n', '')]));
    expect(markdownEditorMounted).toBe(false);
  });

  test('a restored Makefile tab shows the failed listing with a retry, mounts no Markdown editor, and opens once the retried listing places it', async () => {
    const markdownEditorMounted = watchMarkdownEditors();
    const attempts: Array<(outcome: ListingRefreshOutcome) => void> = [];
    const refetch = vi.fn(
      () =>
        new Promise<ListingRefreshOutcome>((resolve) => {
          attempts.push(resolve);
        }),
    );
    pageList = pageListDouble({ error: 'Failed to load pages', refetch });
    poolEntries.push(makeEntry(MAKEFILE));

    const { rerender } = render(pool());
    const failure = await screen.findByRole('region', { name: "Couldn't open document" });
    expect(failure.textContent).toContain('Failed to load pages');
    expect(screen.queryByRole('status', { name: 'Loading document' })).toBeNull();
    expect(markdownEditorMounted()).toBe(false);
    expect(textEditorContents()).toEqual([]);

    const region = paneAnnouncementRegion();
    const firstAnnouncement = region.firstElementChild;
    expect(firstAnnouncement?.textContent).toBe('Failed to load pages');
    act(() => screen.getByRole('button', { name: 'Try again' }).click());
    const pending = screen.getByRole('button', { name: 'Retrying' });
    expect(pending.getAttribute('aria-disabled')).toBe('true');
    act(() => pending.click());
    expect(refetch).toHaveBeenCalledTimes(1);

    await act(async () => attempts[0]?.('failed'));
    expect(
      screen.getByRole('button', { name: 'Try again' }).getAttribute('aria-disabled'),
    ).toBeNull();
    const repeatedAnnouncement = region.firstElementChild;
    expect(repeatedAnnouncement?.textContent).toBe('Failed to load pages');
    expect(repeatedAnnouncement).not.toBe(firstAnnouncement);

    act(() => screen.getByRole('button', { name: 'Try again' }).click());
    expect(refetch).toHaveBeenCalledTimes(2);
    pageList = pageListDouble({ refetch });
    act(() => listMakefileAsFile());
    rerender(pool());
    await act(async () => attempts[1]?.('loaded'));

    await waitFor(() => expect(textEditorContents()).toEqual([RECIPE.replaceAll('\n', '')]));
    expect(screen.queryByRole('region', { name: "Couldn't open document" })).toBeNull();
    expect(markdownEditorMounted()).toBe(false);
  });

  test('a failed listing is announced through the pane’s pre-mounted live node, and Try again sits in no live region', async () => {
    poolEntries.push(makeEntry(MAKEFILE));
    const { rerender } = render(pool());
    await screen.findByRole('status', { name: 'Loading document' });
    const region = paneAnnouncementRegion();
    expect(region.getAttribute('role')).toBe('status');
    expect(region.textContent).toBe('');
    const announced: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes) announced.push(node.textContent ?? '');
    });
    observer.observe(region, { childList: true, subtree: true });
    onTestFinished(() => observer.disconnect());

    pageList = pageListDouble({ error: 'Failed to load pages' });
    rerender(pool());

    const failure = await screen.findByRole('region', { name: "Couldn't open document" });
    const retry = within(failure).getByRole('button', { name: 'Try again' });
    expect(retry.closest('[role="alert"], [role="status"], [aria-live]')).toBeNull();
    await waitFor(() => expect(announced).toEqual(['Failed to load pages']));
    expect(region.textContent).toBe('Failed to load pages');
  });

  test('a retry that settles without a new failure re-enables Try again without announcing the failure again', async () => {
    const attempts: Array<(outcome: ListingRefreshOutcome) => void> = [];
    const refetch = vi.fn(
      () =>
        new Promise<ListingRefreshOutcome>((resolve) => {
          attempts.push(resolve);
        }),
    );
    pageList = pageListDouble({ error: 'Failed to load pages', refetch });
    poolEntries.push(makeEntry(MAKEFILE));

    render(pool());
    await screen.findByRole('region', { name: "Couldn't open document" });
    const region = paneAnnouncementRegion();
    const announcement = region.firstElementChild;
    expect(announcement?.textContent).toBe('Failed to load pages');
    act(() => screen.getByRole('button', { name: 'Try again' }).click());
    expect(screen.getByRole('button', { name: 'Retrying' })).toBeTruthy();

    await act(async () => attempts[0]?.('superseded'));

    expect(
      screen.getByRole('button', { name: 'Try again' }).getAttribute('aria-disabled'),
    ).toBeNull();
    expect(region.firstElementChild).toBe(announcement);
  });

  test('a Try again that held focus hands it to the text editor the retried listing opens', async () => {
    laidOut();
    const refetch = vi.fn(async (): Promise<ListingRefreshOutcome> => 'loaded');
    pageList = pageListDouble({ error: 'Failed to load pages', refetch });
    poolEntries.push(makeEntry(MAKEFILE));

    const { rerender } = render(pool());
    await retryListingThenPlace(listMakefileAsFile, refetch);
    rerender(pool());

    await waitFor(() => expect(textEditorContents()).toEqual([RECIPE.replaceAll('\n', '')]));
    await waitFor(() =>
      expect(
        document
          .querySelector('[data-text-doc-editor] .cm-content')
          ?.contains(document.activeElement),
      ).toBe(true),
    );
  });

  test('a Try again that held focus hands it to the page editor the retried listing opens', async () => {
    laidOut();
    const refetch = vi.fn(async (): Promise<ListingRefreshOutcome> => 'loaded');
    pageList = pageListDouble({ error: 'Failed to load pages', refetch });
    poolEntries.push(makeEntry(README));

    const { rerender } = render(pool(README));
    await retryListingThenPlace(listReadmeAsPage, refetch);
    rerender(pool(README));

    await waitFor(() =>
      expect(document.activeElement).toBe(document.querySelector('.ProseMirror')),
    );
  });

  test('a Try again that held focus stops waiting for the editor once the person presses a key', async () => {
    const refetch = vi.fn(async (): Promise<ListingRefreshOutcome> => 'loaded');
    pageList = pageListDouble({ error: 'Failed to load pages', refetch });
    poolEntries.push(makeEntry(README));

    const { rerender } = render(pool(README));
    await retryListingThenPlace(listReadmeAsPage, refetch);
    rerender(pool(README));
    const editor = await waitFor(() => {
      const mounted = document.querySelector<HTMLElement>('.ProseMirror');
      if (mounted === null) throw new Error('the page editor has not mounted');
      return mounted;
    });
    await act(async () => {});
    expect(document.activeElement).not.toBe(editor);

    fireEvent.keyDown(document.body, { key: 'a' });
    laidOut();
    await act(async () => editor.setAttribute('style', 'min-height: 1px'));

    expect(document.activeElement).not.toBe(editor);
  });

  test('in source mode a Try again that held focus waits for the source editor instead of the hidden page editor', async () => {
    laidOut();
    const refetch = vi.fn(async (): Promise<ListingRefreshOutcome> => 'loaded');
    pageList = pageListDouble({ error: 'Failed to load pages', refetch });
    poolEntries.push(makeEntry(README));

    const { rerender } = render(pool(README, README, true));
    await retryListingThenPlace(listReadmeAsPage, refetch);
    rerender(pool(README, README, true));
    await waitFor(() =>
      expect(document.querySelector('.ok-mode-hidden .ProseMirror')).not.toBeNull(),
    );
    await act(async () => {});
    expect(document.activeElement?.closest('.ok-mode-hidden')).toBeNull();

    await act(async () => releaseSourceEditor());

    await waitFor(() =>
      expect(document.activeElement).toBe(document.querySelector('[data-source-editor]')),
    );
  });

  test('the failed listing leaves focus in the pane that owns it', async () => {
    const elsewhere = focusElsewhere();
    pageList = pageListDouble({ error: 'Failed to load pages' });
    poolEntries.push(makeEntry(MAKEFILE));

    render(pool(MAKEFILE, 'notes/other'));

    await screen.findByRole('region', { name: "Couldn't open document" });
    await act(async () => {});
    expect(document.activeElement).toBe(elsewhere);
  });

  test('the failed listing takes focus when its pane owns the focused input', async () => {
    const elsewhere = focusElsewhere();
    pageList = pageListDouble({ error: 'Failed to load pages' });
    poolEntries.push(makeEntry(MAKEFILE));

    render(pool());

    const retry = await screen.findByRole('button', { name: 'Try again' });
    await waitFor(() => expect(document.activeElement).not.toBe(elsewhere));
    expect(document.activeElement).toBe(retry);
  });

  test('an open Makefile keeps its text editor when the listing scope resets', async () => {
    const markdownEditorMounted = watchMarkdownEditors();
    listMakefileAsFile();
    poolEntries.push(makeEntry(MAKEFILE));
    render(pool());
    await waitFor(() => expect(textEditorContents()).toEqual([RECIPE.replaceAll('\n', '')]));
    const editor = document.querySelector('[data-text-doc-editor]');

    act(() => resetListingScope());
    await act(async () => {});

    expect(document.querySelector('[data-text-doc-editor]')).toBe(editor);
    expect(markdownEditorMounted()).toBe(false);
  });

  test('a Makefile the listing shows as a file opens in the text editor', async () => {
    listMakefileAsFile();
    poolEntries.push(makeEntry(MAKEFILE));
    render(pool());
    await waitFor(() => expect(textEditorContents()).toEqual([RECIPE.replaceAll('\n', '')]));
  });
});

describe('an allowlisted bare name listed as a page', () => {
  beforeEach(() => {
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response('{"conflicts":[]}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )) as typeof fetch;
    __resetPageListCacheForTests();
    __resetRenameSnapshotStore();
    poolEntries.length = 0;
    pageList = pageListDouble();
  });

  afterEach(() => {
    cleanup();
    __resetCacheForTests();
    __resetRenameSnapshotStore();
    __resetPageListCacheForTests();
    for (const entry of poolEntries) {
      entry.provider.awareness.destroy();
      entry.provider.document.destroy();
    }
    poolEntries.length = 0;
  });

  test('an open README page keeps its mounted editor when the listing scope resets', async () => {
    listReadmeAsPage();
    poolEntries.push(makeEntry(README));
    render(pool(README));
    const editor = await waitFor(() => {
      const mounted = document.querySelector('[data-markdown-editor="wysiwyg"]');
      expect(mounted).not.toBeNull();
      return mounted;
    });

    act(() => resetListingScope());
    await act(async () => {});

    expect(document.querySelector('[data-markdown-editor="wysiwyg"]')).toBe(editor);
    expect(screen.queryByRole('status', { name: 'Loading document' })).toBeNull();
  });
});

expectPageListDoublesToConform('usePageList');

import { EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { cleanup, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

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

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
  useOptionalDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
}));
vi.mock('./PageListContext', () => ({
  usePageList: () => pageListDouble(),
}));
vi.mock('./DocumentBoundary', () => ({
  DocumentBoundary: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock('./DocumentErrorBoundary', () => ({
  DocumentErrorBoundary: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

const { EditorActivityPool } = await import('./EditorActivityPool');
const { ConflictsProvider } = await import('@/hooks/use-conflicts');
const { __resetRenameSnapshotStore, __resetCacheForTests } = await import('@/editor/editor-cache');
const { beginDomOwnedRenameFocus, cancelRenameFocusIntent, clearRenameFocusIdentity } =
  await import('@/editor/rename-focus-intent');

const OPEN_DOC = 'config.json';
const RENAMED_DOC = 'settings/config.json';
const TEXT = '{"a":2}\n';
const realFetch = globalThis.fetch;
const created: FakePoolEntry[] = [];

function makeEntry(documentPath: string): FakePoolEntry {
  const document = new Y.Doc();
  document.getText('source').insert(0, TEXT);
  const entry = {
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
  created.push(entry);
  return entry;
}

function textOf(entry: FakePoolEntry): string {
  return entry.provider.document.getText('source').toString();
}

function pool(documentPath: string) {
  return (
    <ConflictsProvider>
      <EditorActivityPool
        activePath={documentPath}
        focusedPath={documentPath}
        isSourceMode={false}
        onRecycle={() => {}}
      />
    </ConflictsProvider>
  );
}

function textEditors(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('[data-text-doc-editor] .cm-content')];
}

async function onlyTextEditor(): Promise<EditorView> {
  const content = await waitFor(() => {
    const editors = textEditors();
    expect(editors).toHaveLength(1);
    return editors[0] as HTMLElement;
  });
  const view = EditorView.findFromDOM(content);
  if (view === null) throw new Error('the text editor has no CodeMirror view');
  return view;
}

async function focusedOpenEditor(): Promise<{ opened: FakePoolEntry; view: EditorView }> {
  const opened = makeEntry(OPEN_DOC);
  poolEntries.push(opened);
  const rendered = renderWithI18n(pool(OPEN_DOC));
  rerenderPool = rendered.rerender;
  const view = await onlyTextEditor();
  view.focus();
  view.dispatch({ selection: EditorSelection.cursor(TEXT.length) });
  await userEvent.keyboard('x');
  expect(textOf(opened)).toBe(`${TEXT}x`);
  return { opened, view };
}

let rerenderPool: (ui: ReactNode) => void = () => {};

describe('keys typed while an open text document is renamed', () => {
  beforeEach(() => {
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response('{"conflicts":[]}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )) as typeof fetch;
    __resetRenameSnapshotStore();
    poolEntries.length = 0;
  });

  afterEach(() => {
    cleanup();
    clearRenameFocusIdentity();
    __resetCacheForTests();
    __resetRenameSnapshotStore();
    for (const entry of created) {
      entry.provider.awareness.destroy();
      entry.provider.document.destroy();
    }
    created.length = 0;
    poolEntries.length = 0;
    globalThis.fetch = realFetch;
  });

  test("a key typed into the closing editor and one typed before the renamed document's editor mounts both land in that editor, in order", async () => {
    const { opened, view: openView } = await focusedOpenEditor();

    beginDomOwnedRenameFocus(OPEN_DOC, RENAMED_DOC);
    await userEvent.keyboard('g');

    poolEntries.splice(0, 1);
    rerenderPool(pool(RENAMED_DOC));
    await waitFor(() => expect(textEditors()).toHaveLength(0));
    expect(document.activeElement).toBe(document.body);
    await userEvent.keyboard('h');

    const renamed = makeEntry(RENAMED_DOC);
    poolEntries.push(renamed);
    rerenderPool(pool(RENAMED_DOC));
    const renamedView = await waitFor(async () => {
      const view = await onlyTextEditor();
      expect(view).not.toBe(openView);
      return view;
    });
    await waitFor(() => expect(renamedView.contentDOM.contains(document.activeElement)).toBe(true));
    await userEvent.keyboard('i');

    expect(textOf(renamed)).toBe(`${TEXT}ghi`);
    expect(textOf(opened)).toBe(`${TEXT}x`);
  });

  test("Enter and Backspace typed during the swap replay through the renamed document's editor keymap", async () => {
    await focusedOpenEditor();

    beginDomOwnedRenameFocus(OPEN_DOC, RENAMED_DOC);
    await userEvent.keyboard('ab{Backspace}{Enter}c');

    poolEntries.splice(0, 1);
    const renamed = makeEntry(RENAMED_DOC);
    poolEntries.push(renamed);
    rerenderPool(pool(RENAMED_DOC));
    const renamedView = await onlyTextEditor();
    await waitFor(() => expect(renamedView.contentDOM.contains(document.activeElement)).toBe(true));

    expect(textOf(renamed)).toBe(`${TEXT}a\nc`);
  });

  test('keys held for a swap that fails go back to the editor that is still open', async () => {
    const { opened, view } = await focusedOpenEditor();

    const generation = beginDomOwnedRenameFocus(OPEN_DOC, RENAMED_DOC);
    await userEvent.keyboard('g');
    cancelRenameFocusIntent(generation);
    await userEvent.keyboard('h');

    expect(textOf(opened)).toBe(`${TEXT}xgh`);
    expect(view.contentDOM.contains(document.activeElement)).toBe(true);
  });

  test('typing on the page with no swap in flight is left alone', async () => {
    const { opened } = await focusedOpenEditor();
    const outside = document.createElement('input');
    document.body.append(outside);
    outside.focus();

    await userEvent.keyboard('q');

    expect(outside.value).toBe('q');
    expect(textOf(opened)).toBe(`${TEXT}x`);
    outside.remove();
  });
});

expectPageListDoublesToConform('usePageList');

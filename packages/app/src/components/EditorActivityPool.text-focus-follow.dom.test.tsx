import { EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { cleanup, render, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';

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

vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
  useOptionalDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
}));
vi.doMock('./PageListContext', () => ({
  usePageList: () => pageListDouble(),
}));
vi.doMock('./DocumentBoundary', () => ({
  DocumentBoundary: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.doMock('./DocumentErrorBoundary', () => ({
  DocumentErrorBoundary: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

const { EditorActivityPool } = await import('./EditorActivityPool');
const { ConflictsProvider } = await import('@/hooks/use-conflicts');
const { __resetRenameSnapshotStore, __resetCacheForTests } = await import('@/editor/editor-cache');
const { beginDomOwnedRenameFocus, clearRenameFocusIdentity } = await import(
  '@/editor/rename-focus-intent'
);

const OPEN_DOC = 'config.json';
const RENAMED_DOC = 'settings/config.json';
const TEXT = '{"a":2}\n';

function makeEntry(documentPath: string): FakePoolEntry {
  const document = new Y.Doc();
  document.getText('source').insert(0, TEXT);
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

function textEditors(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('[data-text-doc-editor] .cm-content')];
}

describe('a text document renamed while open keeps keyboard focus', () => {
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
    for (const entry of poolEntries) {
      entry.provider.awareness.destroy();
      entry.provider.document.destroy();
    }
    poolEntries.length = 0;
    vi.restoreAllMocks();
  });

  test('the editor of a text document renamed while open takes focus and the caret', async () => {
    poolEntries.push(makeEntry(OPEN_DOC));
    const { rerender } = render(pool(OPEN_DOC));
    const openView = await onlyTextEditor();
    openView.focus();
    openView.dispatch({ selection: EditorSelection.cursor(5) });
    expect(openView.contentDOM.contains(document.activeElement)).toBe(true);

    beginDomOwnedRenameFocus(OPEN_DOC, RENAMED_DOC);
    const opened = poolEntries.splice(0, 1)[0];
    poolEntries.push(makeEntry(RENAMED_DOC));
    rerender(pool(RENAMED_DOC));
    opened?.provider.awareness.destroy();
    opened?.provider.document.destroy();

    const renamedView = await waitFor(async () => {
      const view = await onlyTextEditor();
      expect(view).not.toBe(openView);
      return view;
    });
    await waitFor(() => expect(renamedView.contentDOM.contains(document.activeElement)).toBe(true));
    expect(renamedView.state.selection.main.head).toBe(5);
  });

  test('a text document renamed while its editor did not have focus leaves focus where it was', async () => {
    const outside = document.createElement('input');
    document.body.append(outside);
    poolEntries.push(makeEntry(OPEN_DOC));
    const { rerender } = render(pool(OPEN_DOC));
    await onlyTextEditor();
    outside.focus();

    beginDomOwnedRenameFocus(OPEN_DOC, RENAMED_DOC);
    const opened = poolEntries.splice(0, 1)[0];
    poolEntries.push(makeEntry(RENAMED_DOC));
    rerender(pool(RENAMED_DOC));
    opened?.provider.awareness.destroy();
    opened?.provider.document.destroy();

    await onlyTextEditor();
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });
});

expectPageListDoublesToConform('usePageList');

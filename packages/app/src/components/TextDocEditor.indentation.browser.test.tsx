import { language } from '@codemirror/language';
import { EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import {
  codeLanguageForExtension,
  EDITABLE_TEXT_EXTRA_LANGUAGE,
} from '@inkeep/openknowledge-core/constants/code-languages';
import { extensionOf } from '@inkeep/openknowledge-core/utils/extension';
import { cleanup, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { brainDirectoryScope } from '@/lib/brain-directory-scope';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { loadCodeMirrorLanguageForExtension } from './text-viewer-languages';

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
await import('./TextDocEditor');
const { ConflictsProvider } = await import('@/hooks/use-conflicts');
const { __resetRenameSnapshotStore, __resetCacheForTests } = await import('@/editor/editor-cache');
const { clearRenameFocusIdentity } = await import('@/editor/rename-focus-intent');

const MOD = /Mac/.test(navigator.platform) ? 'Meta' : 'Control';
const realFetch = globalThis.fetch;
const created: FakePoolEntry[] = [];

function makeEntry(documentPath: string, text: string): FakePoolEntry {
  const document = new Y.Doc();
  document.getText('source').insert(0, text);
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

function storedBytes(entry: FakePoolEntry): string {
  return JSON.stringify(entry.provider.document.getText('source').toString());
}

async function onlyTextEditor(): Promise<EditorView> {
  const content = await waitFor(() => {
    const editors = [
      ...document.querySelectorAll<HTMLElement>('[data-text-doc-editor] .cm-content'),
    ];
    expect(editors).toHaveLength(1);
    return editors[0] as HTMLElement;
  });
  const view = EditorView.findFromDOM(content);
  if (view === null) throw new Error('the text editor has no CodeMirror view');
  return view;
}

async function openThroughPool(documentPath: string, text: string) {
  const entry = makeEntry(documentPath, text);
  poolEntries.push(entry);
  renderWithI18n(
    <ConflictsProvider>
      <EditorActivityPool
        activePath={documentPath}
        focusedPath={documentPath}
        isSourceMode={false}
        onRecycle={() => {}}
      />
    </ConflictsProvider>,
  );
  return { entry, view: await onlyTextEditor() };
}

async function grammarLoaded(view: EditorView, documentPath: string): Promise<void> {
  const extension = extensionOf(documentPath);
  const grammar = await loadCodeMirrorLanguageForExtension(
    extension,
    EDITABLE_TEXT_EXTRA_LANGUAGE[extension] ?? codeLanguageForExtension(extension),
  );
  expect(grammar).not.toBeNull();
  await expect.poll(() => view.state.facet(language)).toBe(grammar);
}

function caretAtEndOfLine(view: EditorView, lineNumber: number): void {
  const caret = view.state.doc.line(lineNumber).to;
  view.focus();
  view.dispatch({ selection: EditorSelection.cursor(caret) });
  expect(view.hasFocus).toBe(true);
  expect(view.state.selection.main.head).toBe(caret);
}

function appendFromPeer(entry: FakePoolEntry, text: string): void {
  const local = entry.provider.document;
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(local));
  const source = peer.getText('source');
  source.insert(source.length, text);
  Y.applyUpdate(local, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(local)), 'peer');
  peer.destroy();
}

async function enterThenType(entry: FakePoolEntry, typed: string): Promise<void> {
  await userEvent.keyboard('{Enter}');
  await userEvent.keyboard(typed);
  await waitFor(() =>
    expect(entry.provider.document.getText('source').toString()).toContain(typed),
  );
}

describe('editing commands in a text document keep its tab indentation', () => {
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

  test('Enter at the end of a tab-indented line of a plain text file starts the new line with a tab', async () => {
    const { entry, view } = await openThroughPool('notes.txt', 'list:\n\titem\n');
    caretAtEndOfLine(view, 2);

    await enterThenType(entry, 'next');

    expect(storedBytes(entry)).toBe(JSON.stringify('list:\n\titem\n\tnext\n'));
  });

  test('Enter at the end of a tab-indented Go statement starts the new line with a tab once the grammar has loaded', async () => {
    const { entry, view } = await openThroughPool('main.go', 'func main() {\n\tfmt.Println()\n}\n');
    await grammarLoaded(view, entry.documentPath);
    caretAtEndOfLine(view, 2);

    await enterThenType(entry, 'return');

    expect(storedBytes(entry)).toBe(
      JSON.stringify('func main() {\n\tfmt.Println()\n\treturn\n}\n'),
    );
  });

  test('Enter at the end of a recipe line of a .makefile file starts the new line with a tab', async () => {
    const { entry, view } = await openThroughPool('build.makefile', 'all:\n\techo first\n');
    caretAtEndOfLine(view, 2);

    await enterThenType(entry, 'echo second');

    expect(storedBytes(entry)).toBe(JSON.stringify('all:\n\techo first\n\techo second\n'));
  });

  test('Enter at the end of a recipe line of a file named Makefile whose other indented lines use spaces starts the new line with a tab', async () => {
    onTestFinished(() => __resetPageListCacheForTests());
    setPageListCache({
      pages: new Set(),
      folderPaths: new Set(),
      filePaths: new Set(['Makefile']),
      pagesBySlug: new Map(),
      scope: brainDirectoryScope(),
    });
    const { entry, view } = await openThroughPool(
      'Makefile',
      'SRC = a \\\n    b \\\n    c\nall:\n\techo first\n',
    );
    caretAtEndOfLine(view, 5);

    await enterThenType(entry, 'echo second');

    expect(storedBytes(entry)).toBe(
      JSON.stringify('SRC = a \\\n    b \\\n    c\nall:\n\techo first\n\techo second\n'),
    );
  });

  test('indenting a tab-indented line one more level adds a tab', async () => {
    const { entry, view } = await openThroughPool('notes.txt', 'list:\n\titem\n');
    caretAtEndOfLine(view, 2);

    await userEvent.keyboard(`{${MOD}>}[BracketRight]{/${MOD}}`);

    expect(storedBytes(entry)).toBe(JSON.stringify('list:\n\t\titem\n'));
  });

  test('indenting a line indented with two tabs one level less leaves one tab', async () => {
    const { entry, view } = await openThroughPool('notes.txt', 'list:\n\titem\n\t\tsub\n');
    caretAtEndOfLine(view, 3);

    await userEvent.keyboard(`{${MOD}>}[BracketLeft]{/${MOD}}`);

    expect(storedBytes(entry)).toBe(JSON.stringify('list:\n\titem\n\tsub\n'));
  });

  test('reindenting a tab-indented TypeScript file indents its lines with tabs', async () => {
    const { entry, view } = await openThroughPool(
      'util.ts',
      'function f() {\n\tconst a = 1;\nreturn a;\n}\n',
    );
    await grammarLoaded(view, entry.documentPath);
    caretAtEndOfLine(view, 1);
    await userEvent.keyboard(`{${MOD}>}[KeyA]{/${MOD}}`);
    expect(view.state.selection.main.from).toBe(0);
    expect(view.state.selection.main.to).toBe(view.state.doc.length);

    await userEvent.keyboard(`{${MOD}>}{Alt>}\\{/Alt}{/${MOD}}`);

    expect(storedBytes(entry)).toBe(
      JSON.stringify('function f() {\n\tconst a = 1;\n\treturn a;\n}\n'),
    );
  });

  test('typing a closing brace on its own line in a tab-indented TypeScript file reindents it with a tab', async () => {
    const { entry, view } = await openThroughPool(
      'util.ts',
      'function f() {\n\tif (a) {\n\t\tb();\n\t\t\n}\n',
    );
    await grammarLoaded(view, entry.documentPath);
    caretAtEndOfLine(view, 4);

    await userEvent.keyboard('}');
    await waitFor(() => expect(view.state.doc.line(4).text.trim()).toBe('}'));

    expect(storedBytes(entry)).toBe(
      JSON.stringify('function f() {\n\tif (a) {\n\t\tb();\n\t}\n}\n'),
    );
  });

  test('Enter at the end of a tab-indented line a peer wrote after the document opened starts the new line with a tab', async () => {
    const { entry, view } = await openThroughPool('notes.txt', 'list:\n');
    expect(view.state.doc.toString()).toBe('list:\n');

    appendFromPeer(entry, '\titem\n');
    await waitFor(() => expect(view.state.doc.toString()).toBe('list:\n\titem\n'));
    caretAtEndOfLine(view, 2);

    await enterThenType(entry, 'next');

    expect(storedBytes(entry)).toBe(JSON.stringify('list:\n\titem\n\tnext\n'));
  });

  test('Enter at the end of an indented line of a YAML file continues it with spaces even when most of its lines hold tabs', async () => {
    const { entry, view } = await openThroughPool(
      'ci.yml',
      'job:\n  script: |\n    \tbuild\n    \ttest\n    \tdeploy\n    \tclean\n  vars:\n    owner: me\n',
    );
    await grammarLoaded(view, entry.documentPath);
    caretAtEndOfLine(view, 8);

    await enterThenType(entry, 'team: docs');

    expect(storedBytes(entry)).toBe(
      JSON.stringify(
        'job:\n  script: |\n    \tbuild\n    \ttest\n    \tdeploy\n    \tclean\n  vars:\n    owner: me\n    team: docs\n',
      ),
    );
  });

  test('Enter at the end of a space-indented line of a plain text file continues it with spaces', async () => {
    const { entry, view } = await openThroughPool('notes.txt', 'list:\n    item\n');
    caretAtEndOfLine(view, 2);

    await enterThenType(entry, 'next');

    expect(storedBytes(entry)).toBe(JSON.stringify('list:\n    item\n    next\n'));
  });
});

expectPageListDoublesToConform('usePageList');

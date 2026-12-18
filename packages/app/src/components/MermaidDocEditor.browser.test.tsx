import { EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { act, cleanup, waitFor, within } from '@testing-library/react';
import { ThemeProvider } from 'next-themes';
import { StrictMode } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import type { MermaidSourceBinding } from '@/editor/components/Mermaid';
import { FULL_PAGE_CM_HOST_SELECTORS } from '@/editor/document-scrollports';
import { evictCmEditor } from '@/editor/editor-cache';
import { getFullPageCmEntryForDoc, getMarkdownSourceViewForDoc } from '@/editor/full-page-cm-views';
import { __resetSyncPromiseCache } from '@/editor/sync-promise';
import { ConflictsProvider } from '@/hooks/use-conflicts';
import { dynamicActivate } from '@/lib/activate-locale';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { EditorActivityPool } from './EditorActivityPool';
import {
  acquireMermaidUndoManager,
  MERMAID_DIAGRAM_EDIT_ORIGIN,
  MermaidDocEditor,
} from './MermaidDocEditor';
import { expectPageListDoublesToConform } from './page-list-contract.test-helper';
import { pageListDouble } from './page-list-double.test-helper';

const pool = vi.hoisted(() => ({
  entries: [] as Array<{
    documentPath: string;
    provider: unknown;
    poolEventId: string;
    lastAccessedAt: number;
  }>,
}));

const themeKey = 'mermaid-test-theme';
function switchTheme(newValue: 'light' | 'dark') {
  window.dispatchEvent(new StorageEvent('storage', { key: themeKey, newValue }));
}

vi.mock('@/editor/DocumentContext', () => {
  const documentContext = () => ({
    poolEntries: pool.entries,
    serverRestartRecovery: { kind: 'idle' },
  });
  return { useDocumentContext: documentContext, useOptionalDocumentContext: documentContext };
});
vi.mock('./PageListContext', () => ({
  usePageList: () => pageListDouble(),
  useOptionalPageList: () => null,
}));
expectPageListDoublesToConform('usePageList', 'useOptionalPageList');

let diagramEditBinding: MermaidSourceBinding | undefined;

vi.mock('@/editor/components/Mermaid', () => ({
  MermaidView: ({ editBinding }: { editBinding?: MermaidSourceBinding }) => {
    diagramEditBinding = editBinding;
    return null;
  },
}));

const DIAGRAM = 'flowchart.mmd';
const OTHER_DIAGRAM = 'other-flowchart.mmd';

const SOURCE = 'graph TD\n  A --> B';

const LONG_SOURCE = [
  'graph TD',
  ...Array.from({ length: 300 }, (_, index) => `  N${index} --> N${index + 1}`),
].join('\n');

const LINES_ADDED_ABOVE = Array.from(
  { length: 40 },
  (_, index) => `  P${index} --> P${index + 1}\n`,
).join('');

const MOD = /Mac/.test(navigator.platform) ? 'Meta' : 'Control';

afterEach(async () => {
  await act(() => dynamicActivate('en'));
  cleanup();
  document.documentElement.removeAttribute('data-mermaid-theme');
  diagramEditBinding = undefined;
  __resetSyncPromiseCache();
  evictCmEditor(DIAGRAM);
  evictCmEditor(OTHER_DIAGRAM);
  pool.entries.length = 0;
  await userEvent.cleanup();
});

function poolEntry(documentPath: string, source: string, lastAccessedAt: number) {
  const ydoc = new Y.Doc();
  ydoc.getText('source').insert(0, source);
  const awareness = new Awareness(ydoc);
  onTestFinished(() => {
    awareness.destroy();
    ydoc.destroy();
  });
  return {
    documentPath,
    provider: {
      synced: true,
      document: ydoc,
      awareness,
      configuration: { name: documentPath },
      on() {},
      off() {},
      connect() {},
      disconnect() {},
      destroy() {},
    },
    poolEventId: `pool-${documentPath}`,
    lastAccessedAt,
  };
}

function entryHost(documentPath: string): string {
  return `[data-ok-activity-host="${documentPath}"]`;
}

function settled(view: EditorView): Promise<void> {
  return new Promise((resolve) => {
    view.requestMeasure({ read: () => undefined, write: () => resolve() });
  });
}

function lineAtTop(view: EditorView): number {
  return view.state.doc.lineAt(view.lineBlockAtHeight(view.scrollDOM.scrollTop).from).number;
}

async function mermaidSourceIn(paneMount: HTMLElement, documentPath: string): Promise<EditorView> {
  return vi.waitFor(
    () => {
      const editor = paneMount.querySelector<HTMLElement>(
        `${entryHost(documentPath)} [data-mermaid-doc-editor] .cm-editor`,
      );
      const view = editor ? EditorView.findFromDOM(editor) : null;
      if (!view)
        throw new Error(`${documentPath} has no Mermaid source pane in the visible pane yet`);
      return view;
    },
    { timeout: 10_000 },
  );
}

async function diagramWorkspace(source: string) {
  const entry = poolEntry(DIAGRAM, source, 2);
  pool.entries.push(entry, poolEntry(OTHER_DIAGRAM, SOURCE, 1));
  const paneMount = document.createElement('div');
  paneMount.style.height = '240px';
  const parkingHost = document.createElement('div');
  parkingHost.style.display = 'none';
  parkingHost.inert = true;
  document.body.append(paneMount, parkingHost);
  onTestFinished(() => {
    paneMount.remove();
    parkingHost.remove();
  });
  const workspace = (activePath: string) => (
    <StrictMode>
      <ThemeProvider
        storageKey={themeKey}
        attribute="data-mermaid-theme"
        enableSystem={false}
        enableColorScheme={false}
      >
        <ConflictsProvider>
          <EditorActivityPool
            activePath={activePath}
            activityHosts={new Map([[activePath, paneMount]])}
            parkingHost={parkingHost}
            isSourceMode
            onRecycle={() => {}}
          />
        </ConflictsProvider>
      </ThemeProvider>
    </StrictMode>
  );
  await document.fonts.ready;

  const { rerender } = await act(async () => renderWithI18n(workspace(DIAGRAM)));
  const view = await mermaidSourceIn(paneMount, DIAGRAM);
  await settled(view);

  return {
    view,
    ytext: entry.provider.document.getText('source'),
    paneMount,
    parkingHost,
    show: (documentPath: string) => rerender(workspace(documentPath)),
  };
}

async function scrolledLongDiagramWorkspace() {
  const workspace = await diagramWorkspace(LONG_SOURCE);
  const { view } = workspace;
  expect(view.scrollDOM.scrollHeight - view.scrollDOM.clientHeight).toBeGreaterThan(2000);

  let lastReportedScrollTop: number | null = null;
  view.scrollDOM.addEventListener('scroll', () => {
    lastReportedScrollTop = view.scrollDOM.scrollTop;
  });
  await userEvent.wheel(view.scrollDOM, { delta: { y: 1500 } });
  await vi.waitFor(
    () => {
      expect(view.scrollDOM.scrollTop).toBeGreaterThan(1000);
      expect(lastReportedScrollTop).toBe(view.scrollDOM.scrollTop);
    },
    { timeout: 5_000 },
  );
  await settled(view);
  const topLine = lineAtTop(view);
  expect(topLine).toBeGreaterThan(20);

  return { ...workspace, topLine };
}

test('a source-mode Mermaid document keeps its scroll position when its tab is hidden and shown again', async () => {
  const { topLine, paneMount, parkingHost, show } = await scrolledLongDiagramWorkspace();

  await act(async () => show(OTHER_DIAGRAM));
  await mermaidSourceIn(paneMount, OTHER_DIAGRAM);
  expect(parkingHost.querySelector(entryHost(DIAGRAM))).not.toBeNull();
  await act(async () => show(DIAGRAM));

  const after = await mermaidSourceIn(paneMount, DIAGRAM);
  await settled(after);
  expect(lineAtTop(after)).toBe(topLine);
});

test('a scroll the browser reports after the tab was hidden does not move the restored position', async () => {
  const { view, topLine, paneMount, show } = await scrolledLongDiagramWorkspace();
  let scrollerHeightWhenReported: number | null = null;
  view.scrollDOM.addEventListener(
    'scroll',
    () => {
      scrollerHeightWhenReported = view.scrollDOM.clientHeight;
    },
    { once: true },
  );

  await act(async () => {
    view.scrollDOM.scrollTop += 1;
    show(OTHER_DIAGRAM);
  });
  await mermaidSourceIn(paneMount, OTHER_DIAGRAM);
  await vi.waitFor(() => expect(scrollerHeightWhenReported).toBe(0));
  await act(async () => show(DIAGRAM));

  const after = await mermaidSourceIn(paneMount, DIAGRAM);
  await settled(after);
  expect(lineAtTop(after)).toBe(topLine);
});

test('the restored scroll position follows lines added above it while the tab was hidden', async () => {
  const { view, ytext, topLine, paneMount, show } = await scrolledLongDiagramWorkspace();
  const topLineText = view.state.doc.line(topLine).text;

  await act(async () => show(OTHER_DIAGRAM));
  await mermaidSourceIn(paneMount, OTHER_DIAGRAM);
  await act(async () => {
    ytext.insert(ytext.toString().indexOf('\n') + 1, LINES_ADDED_ABOVE);
  });
  await act(async () => show(DIAGRAM));

  const after = await mermaidSourceIn(paneMount, DIAGRAM);
  await settled(after);
  expect(after.state.doc.line(topLine).text).not.toBe(topLineText);
  expect(after.state.doc.line(lineAtTop(after)).text).toBe(topLineText);
});

test('a source-mode Mermaid document that had focus gets it back when its tab is shown again', async () => {
  const { view, paneMount, show } = await diagramWorkspace(LONG_SOURCE);
  view.focus();
  expect(document.activeElement).toBe(view.contentDOM);

  await act(async () => show(OTHER_DIAGRAM));
  await mermaidSourceIn(paneMount, OTHER_DIAGRAM);
  expect(document.activeElement).not.toBe(view.contentDOM);
  await act(async () => show(DIAGRAM));

  const after = await mermaidSourceIn(paneMount, DIAGRAM);
  expect(document.activeElement).toBe(after.contentDOM);
});

test('a source-mode Mermaid document hidden without focus leaves focus where it was when its tab is shown again', async () => {
  const { paneMount, show } = await diagramWorkspace(LONG_SOURCE);
  const elsewhere = document.createElement('button');
  document.body.append(elsewhere);
  onTestFinished(() => elsewhere.remove());
  elsewhere.focus();
  expect(document.activeElement).toBe(elsewhere);

  await act(async () => show(OTHER_DIAGRAM));
  await mermaidSourceIn(paneMount, OTHER_DIAGRAM);
  await act(async () => show(DIAGRAM));

  await mermaidSourceIn(paneMount, DIAGRAM);
  expect(document.activeElement).toBe(elsewhere);
});

test('a source-mode Mermaid document keeps the selection the user left in it when its tab is hidden and shown again', async () => {
  const { view, paneMount, show } = await diagramWorkspace(SOURCE);
  view.focus();
  view.dispatch({ selection: EditorSelection.range(2, 7) });

  await act(async () => show(OTHER_DIAGRAM));
  await mermaidSourceIn(paneMount, OTHER_DIAGRAM);
  await act(async () => show(DIAGRAM));

  const after = await mermaidSourceIn(paneMount, DIAGRAM);
  await settled(after);
  expect(after.state.selection.main.anchor).toBe(2);
  expect(after.state.selection.main.head).toBe(7);
});

test('the undo shortcut in a source-mode Mermaid document undoes the edit typed before its tab was hidden', async () => {
  const { view, ytext, paneMount, show } = await diagramWorkspace(SOURCE);
  view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length) });
  view.focus();
  await userEvent.keyboard(';');
  await vi.waitFor(() => expect(ytext.toString()).toBe(`${SOURCE};`));

  await act(async () => show(OTHER_DIAGRAM));
  await mermaidSourceIn(paneMount, OTHER_DIAGRAM);
  await act(async () => show(DIAGRAM));

  const after = await mermaidSourceIn(paneMount, DIAGRAM);
  after.focus();
  await userEvent.keyboard(`{${MOD}>}z{/${MOD}}`);
  await vi.waitFor(() => expect(ytext.toString()).toBe(SOURCE));
});

test('a source-mode Mermaid document shows edits that arrived while its tab was hidden', async () => {
  const { ytext, paneMount, show } = await diagramWorkspace(SOURCE);

  await act(async () => show(OTHER_DIAGRAM));
  await mermaidSourceIn(paneMount, OTHER_DIAGRAM);
  await act(async () => {
    ytext.insert(ytext.length, '\n  B --> C');
  });
  await act(async () => show(DIAGRAM));

  const after = await mermaidSourceIn(paneMount, DIAGRAM);
  expect(after.state.doc.toString()).toBe(`${SOURCE}\n  B --> C`);
});

test('a source-mode Mermaid document follows the app theme, including a switch made while its tab was hidden', async () => {
  const { view, paneMount, show } = await diagramWorkspace(SOURCE);
  expect(view.state.facet(EditorView.darkTheme)).toBe(false);

  await act(async () => switchTheme('dark'));
  const dark = await mermaidSourceIn(paneMount, DIAGRAM);
  expect(dark.state.facet(EditorView.darkTheme)).toBe(true);

  await act(async () => show(OTHER_DIAGRAM));
  await mermaidSourceIn(paneMount, OTHER_DIAGRAM);
  await act(async () => switchTheme('light'));
  await act(async () => show(DIAGRAM));

  const after = await mermaidSourceIn(paneMount, DIAGRAM);
  expect(after.state.facet(EditorView.darkTheme)).toBe(false);
});

test('a source-mode Mermaid document follows the app language, including a switch made while its tab was hidden', async () => {
  const { view, paneMount, show } = await diagramWorkspace(SOURCE);
  expect(within(paneMount).getByRole('textbox', { name: 'Mermaid diagram' })).toBe(view.contentDOM);

  await act(() => dynamicActivate('es'));
  expect(within(paneMount).getByRole('textbox', { name: 'Diagrama de Mermaid' })).toBe(
    view.contentDOM,
  );

  await act(async () => show(OTHER_DIAGRAM));
  await mermaidSourceIn(paneMount, OTHER_DIAGRAM);
  await act(() => dynamicActivate('en'));
  await act(async () => show(DIAGRAM));

  await mermaidSourceIn(paneMount, DIAGRAM);
  expect(within(paneMount).getByRole('textbox', { name: 'Mermaid diagram' })).toBe(view.contentDOM);
});

const HOST_SELECTOR = FULL_PAGE_CM_HOST_SELECTORS.mermaidDocEditor;

function mountMermaidDocEditor(isSourceMode: boolean, initial = '') {
  const entry = poolEntry(DIAGRAM, initial, 1);
  const provider = entry.provider as unknown as HocuspocusProvider;
  const { container, unmount } = renderWithI18n(
    <MermaidDocEditor documentPath={DIAGRAM} provider={provider} isSourceMode={isSourceMode} />,
  );
  return { container, unmount, provider, ytext: provider.document.getText('source') };
}

describe('MermaidDocEditor host contract', () => {
  test('MermaidDocEditor host contract names the source-mode CodeMirror textbox', async () => {
    const { container, unmount } = mountMermaidDocEditor(true);

    await waitFor(() => {
      expect(container.querySelector('.cm-content')).not.toBeNull();
    });
    const content = container.querySelector('.cm-content');
    expect(within(container).getByRole('textbox', { name: /\S/ })).toBe(content);

    unmount();
  });

  test('renders the host attribute used by the composer-inset selector', () => {
    const { container, unmount } = mountMermaidDocEditor(false);

    expect(container.querySelector(HOST_SELECTOR)).not.toBeNull();

    unmount();
  });

  test('registers its source pane CodeMirror under the mermaidDocEditor host in source mode', () => {
    const { container, unmount } = mountMermaidDocEditor(true);

    const entry = getFullPageCmEntryForDoc(DIAGRAM);

    expect(
      entry,
      'a mermaid doc in source mode that registers nothing is unreachable from the composer caret ' +
        'reveal, so opening the composer over a mid-document caret buries it',
    ).not.toBeNull();
    expect(entry?.host).toBe('mermaidDocEditor');
    expect(
      entry?.view.scrollDOM,
      'the registered view must be the CodeMirror the source pane mounted, and its scrollDOM must ' +
        'be the element the mermaidDocEditor scrollport selector matches',
    ).toBe(container.querySelector(`${HOST_SELECTOR} .cm-scroller`));

    unmount();
  });

  test('leaves the markdown source-editor accessor empty in source mode', () => {
    const { unmount } = mountMermaidDocEditor(true);

    expect(
      getMarkdownSourceViewForDoc(DIAGRAM),
      'a mermaid source pane holds no markdown, so the markdown outline and landing resolvers must ' +
        'not find it here',
    ).toBeNull();

    unmount();
  });

  test('registers nothing in diagram mode, where there is no caret to reveal', () => {
    const { unmount } = mountMermaidDocEditor(false);

    expect(getFullPageCmEntryForDoc(DIAGRAM)).toBeNull();

    unmount();
  });

  test('unregisters its source pane CodeMirror when it unmounts', () => {
    const { unmount } = mountMermaidDocEditor(true);
    expect(getFullPageCmEntryForDoc(DIAGRAM)).not.toBeNull();

    unmount();

    expect(
      getFullPageCmEntryForDoc(DIAGRAM),
      'a registration that outlives its view leaves the reveal scrolling a destroyed CodeMirror',
    ).toBeNull();
  });

  test('diagram insertion uses the CRLF source envelope and remains one undoable splice', () => {
    const initial = '\uFEFFflowchart TD\r\n    A[Start] --> B[Center]\r\n    B --> C[End]\r\n';
    const next = 'flowchart TD\n    A[Start] --> B[Center]\n    B --> C[End]\n    D[Added]\n';
    const expected = `${initial}    D[Added]\r\n`;
    const { provider, ytext, unmount } = mountMermaidDocEditor(false, initial);
    const transactions: Array<{ delta: Y.YTextEvent['delta']; origin: unknown }> = [];
    ytext.observe((event, transaction) => {
      transactions.push({ delta: event.delta, origin: transaction.origin });
    });
    const binding = diagramEditBinding;
    if (!binding) throw new Error('the diagram did not expose its edit binding');

    act(() => binding.commitChart(next, [{ start: 56, end: 56, text: '\n    D[Added]' }]));

    expect(ytext.toString()).toBe(expected);
    expect(transactions).toEqual([
      {
        delta: [{ retain: 59 }, { insert: '\r\n    D[Added]' }],
        origin: MERMAID_DIAGRAM_EDIT_ORIGIN,
      },
    ]);
    const undoManager = acquireMermaidUndoManager(provider, ytext);
    expect(undoManager.canUndo()).toBe(true);
    act(() => undoManager.undo());
    expect(ytext.toString()).toBe(initial);

    unmount();
  });

  test('diagram insertion uses the first line ending in a dominant tie without touching mixed bytes', () => {
    const initial = '\uFEFFflowchart TD\r\n    A --> B\n    B --> C';
    const next = 'flowchart TD\n    A --> B\n    X --> Y\n    B --> C';
    const expected = '\uFEFFflowchart TD\r\n    A --> B\n    X --> Y\r\n    B --> C';
    const { ytext, unmount } = mountMermaidDocEditor(false, initial);
    const binding = diagramEditBinding;
    if (!binding) throw new Error('the diagram did not expose its edit binding');

    const insertionPoint = 'flowchart TD\n    A --> B\n'.length;
    act(() =>
      binding.commitChart(next, [
        { start: insertionPoint, end: insertionPoint, text: '    X --> Y\n' },
      ]),
    );

    expect(ytext.toString()).toBe(expected);
    expect(ytext.toString().startsWith('\uFEFFflowchart TD\r\n    A --> B\n')).toBe(true);
    expect(ytext.toString().endsWith('    B --> C')).toBe(true);

    unmount();
  });
});

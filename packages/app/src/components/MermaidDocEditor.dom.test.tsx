import type { HocuspocusProvider } from '@hocuspocus/provider';
import * as actualLinguiMacro from '@lingui/react/macro';
import { act, cleanup, render, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import type { MermaidSourceBinding } from '@/editor/components/Mermaid';
import { FULL_PAGE_CM_HOST_SELECTORS } from '@/editor/document-scrollports';
import { evictCmEditor } from '@/editor/editor-cache';
import {
  getFullPageCmEntryForDoc,
  getMarkdownSourceViewForDoc,
  unregisterFullPageCmView,
} from '@/editor/full-page-cm-views';
import { renderLinguiTemplate } from '@/test-utils/lingui-mock';

vi.doMock('@lingui/react/macro', () => ({
  ...actualLinguiMacro,
  useLingui: () => ({ t: renderLinguiTemplate }),
}));

vi.doMock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light' }),
}));

let diagramEditBinding: MermaidSourceBinding | undefined;

vi.doMock('@/editor/components/Mermaid', () => ({
  MermaidView: ({ editBinding }: { editBinding?: MermaidSourceBinding }) => {
    diagramEditBinding = editBinding;
    return <div data-testid="mermaid-view" />;
  },
}));

const { acquireMermaidUndoManager, MermaidDocEditor, MERMAID_DIAGRAM_EDIT_ORIGIN } = await import(
  './MermaidDocEditor'
);

const DOC_NAME = 'diagram.mmd';

const HOST_SELECTOR = FULL_PAGE_CM_HOST_SELECTORS.mermaidDocEditor;

function mountMermaidDocEditor(
  isSourceMode: boolean,
  initial = '',
): {
  container: HTMLElement;
  document: Y.Doc;
  provider: HocuspocusProvider;
  ytext: Y.Text;
  unmount: () => void;
  dispose: () => void;
} {
  const document = new Y.Doc();
  const ytext = document.getText('source');
  ytext.insert(0, initial);
  const awareness = new Awareness(document);
  const provider = {
    document,
    awareness,
    on() {},
    off() {},
    destroy() {},
  } as unknown as HocuspocusProvider;
  const { container, unmount } = render(
    <MermaidDocEditor documentPath={DOC_NAME} provider={provider} isSourceMode={isSourceMode} />,
  );
  return {
    container,
    document,
    provider,
    ytext,
    unmount,
    dispose: () => {
      awareness.destroy();
      document.destroy();
    },
  };
}

afterEach(() => {
  cleanup();
  diagramEditBinding = undefined;
  evictCmEditor(DOC_NAME);
  const entry = getFullPageCmEntryForDoc(DOC_NAME);
  if (entry) unregisterFullPageCmView(DOC_NAME, entry.view);
});

describe('MermaidDocEditor host contract', () => {
  test('MermaidDocEditor host contract names the source-mode CodeMirror textbox', async () => {
    const { container, unmount, dispose } = mountMermaidDocEditor(true);

    await waitFor(() => {
      expect(container.querySelector('.cm-content')).not.toBeNull();
    });
    const content = container.querySelector('.cm-content');
    expect(within(container).getByRole('textbox', { name: /\S/ })).toBe(content);

    unmount();
    dispose();
  });

  test('renders the host attribute used by the composer-inset selector', () => {
    const { container, unmount, dispose } = mountMermaidDocEditor(false);

    expect(container.querySelector(HOST_SELECTOR)).not.toBeNull();

    unmount();
    dispose();
  });

  test('registers its source pane CodeMirror under the mermaidDocEditor host in source mode', () => {
    const { container, unmount, dispose } = mountMermaidDocEditor(true);

    const entry = getFullPageCmEntryForDoc(DOC_NAME);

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
    dispose();
  });

  test('leaves the markdown source-editor accessor empty in source mode', () => {
    const { unmount, dispose } = mountMermaidDocEditor(true);

    expect(
      getMarkdownSourceViewForDoc(DOC_NAME),
      'a mermaid source pane holds no markdown, so the markdown outline and landing resolvers must ' +
        'not find it here',
    ).toBeNull();

    unmount();
    dispose();
  });

  test('registers nothing in diagram mode, where there is no caret to reveal', () => {
    const { unmount, dispose } = mountMermaidDocEditor(false);

    expect(getFullPageCmEntryForDoc(DOC_NAME)).toBeNull();

    unmount();
    dispose();
  });

  test('unregisters its source pane CodeMirror when it unmounts', () => {
    const { unmount, dispose } = mountMermaidDocEditor(true);
    expect(getFullPageCmEntryForDoc(DOC_NAME)).not.toBeNull();

    unmount();

    expect(
      getFullPageCmEntryForDoc(DOC_NAME),
      'a registration that outlives its view leaves the reveal scrolling a destroyed CodeMirror',
    ).toBeNull();

    dispose();
  });

  test('diagram insertion uses the CRLF source envelope and remains one undoable splice', () => {
    const initial = '\uFEFFflowchart TD\r\n    A[Start] --> B[Center]\r\n    B --> C[End]\r\n';
    const next = 'flowchart TD\n    A[Start] --> B[Center]\n    B --> C[End]\n    D[Added]\n';
    const expected = `${initial}    D[Added]\r\n`;
    const { provider, ytext, unmount, dispose } = mountMermaidDocEditor(false, initial);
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
    dispose();
  });

  test('diagram insertion uses the first line ending in a dominant tie without touching mixed bytes', () => {
    const initial = '\uFEFFflowchart TD\r\n    A --> B\n    B --> C';
    const next = 'flowchart TD\n    A --> B\n    X --> Y\n    B --> C';
    const expected = '\uFEFFflowchart TD\r\n    A --> B\n    X --> Y\r\n    B --> C';
    const { ytext, unmount, dispose } = mountMermaidDocEditor(false, initial);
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
    dispose();
  });
});

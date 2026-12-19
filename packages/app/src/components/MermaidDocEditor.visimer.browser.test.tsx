import type { HocuspocusProvider } from '@hocuspocus/provider';
import { act, cleanup, waitFor } from '@testing-library/react';
import type { ChangeEvent, MermaidWysiwygEditor } from '@visimer/core';
import type { ComponentProps } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

vi.doMock('next-themes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next-themes')>();
  return {
    ...actual,
    useTheme: () => ({ resolvedTheme: 'light', theme: 'light' }),
  };
});

vi.doMock('@/lib/mermaid-renderer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/mermaid-renderer')>();
  const loadMermaid = async () => ({
    initialize() {},
    async render() {
      return { svg: '<svg viewBox="0 0 100 100"></svg>' };
    },
  });
  return { ...actual, loadMermaid, loadMermaidInstance: loadMermaid };
});

vi.doMock('@panzoom/panzoom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@panzoom/panzoom')>();
  return {
    ...actual,
    default: () => ({
      destroy() {},
    }),
  };
});

let producer: MermaidWysiwygEditor | undefined;
let boundChart: string | undefined;

vi.doMock('@/editor/components/Mermaid', async () => {
  const actual = await vi.importActual<typeof import('@/editor/components/Mermaid')>(
    '@/editor/components/Mermaid',
  );
  return {
    ...actual,
    MermaidView: (props: ComponentProps<typeof actual.MermaidView>) => {
      boundChart = props.chart;
      return <actual.MermaidView {...props} />;
    },
  };
});

vi.doMock('@visimer/dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@visimer/dom')>();
  return {
    ...actual,
    MermaidCanvasView: class extends actual.MermaidCanvasView {
      constructor(options: ConstructorParameters<typeof actual.MermaidCanvasView>[0]) {
        super(options);
        producer = options.editor;
      }
    },
  };
});

const { acquireMermaidUndoManager, MermaidDocEditor, MERMAID_DIAGRAM_EDIT_ORIGIN } = await import(
  './MermaidDocEditor'
);

function mountDiagram(initial: string) {
  const document = new Y.Doc();
  const ytext = document.getText('source');
  ytext.insert(0, initial);
  const awareness = new Awareness(document);
  const provider = {
    document,
    awareness,
    on() {},
    off() {},
  } as unknown as HocuspocusProvider;
  const mounted = render(
    <MermaidDocEditor documentPath="diagram.mmd" provider={provider} isSourceMode={false} />,
  );
  return {
    ...mounted,
    document,
    provider,
    ytext,
    dispose() {
      mounted.unmount();
      awareness.destroy();
      document.destroy();
    },
  };
}

afterEach(() => {
  cleanup();
  producer = undefined;
  boundChart = undefined;
});

test('a real diagram insertion uses the source CRLF envelope', async () => {
  const initial = '\uFEFFflowchart TD\r\n    A[Start] --> B[Center]\r\n    B --> C[End]\r\n';
  const expected = `${initial}    D[Added]\r\n`;
  const { provider, ytext, dispose } = mountDiagram(initial);

  await waitFor(() => expect(producer).toBeDefined());
  const editor = producer;
  if (!editor) throw new Error('the real Visimer producer did not initialize');
  let change: ChangeEvent | undefined;
  const off = editor.on('change', (event) => {
    if (event.origin === 'canvas') change = event;
  });

  act(() => editor.dispatch({ type: 'addNode', id: 'D', label: 'Added' }));

  expect(change?.edits).toEqual([{ start: 56, end: 56, text: '\n    D[Added]' }]);
  expect(ytext.toString()).toBe(expected);
  const undoManager = acquireMermaidUndoManager(provider, ytext);
  expect(undoManager.canUndo()).toBe(true);
  act(() => undoManager.undo());
  expect(ytext.toString()).toBe(initial);

  off();
  dispose();
});

test('a real multi-span diagram edit preserves untouched mixed line endings', async () => {
  const initial = '\uFEFFgraph TD\r\n    A --> B\r\n    X --> Y\n    B --> C\r\n';
  const expected = '\uFEFFgraph TD\r\n    A\r\n    X --> Y\n    C\r\n';
  const { provider, ytext, dispose } = mountDiagram(initial);
  const transactions: Array<{ delta: Y.YTextEvent['delta']; origin: unknown }> = [];
  ytext.observe((event, transaction) => {
    transactions.push({ delta: event.delta, origin: transaction.origin });
  });

  await waitFor(() => expect(producer).toBeDefined());
  const editor = producer;
  if (!editor) throw new Error('the real Visimer producer did not initialize');
  const changes: ChangeEvent[] = [];
  const off = editor.on('change', (event) => {
    changes.push(event);
  });

  act(() => editor.dispatch({ type: 'deleteNode', id: 'B' }));

  const change = changes.find(({ origin }) => origin === 'canvas');
  expect(change?.origin).toBe('canvas');
  expect(change?.edits).toEqual([
    { start: 9, end: 20, text: '    A' },
    { start: 33, end: 44, text: '    C' },
  ]);
  expect(ytext.toString()).toBe(expected);
  expect(transactions).toHaveLength(1);
  expect(transactions[0]?.origin).toBe(MERMAID_DIAGRAM_EDIT_ORIGIN);
  expect(transactions[0]?.delta).toEqual([
    { retain: 11 },
    { delete: 11 },
    { insert: '    A' },
    { retain: 14 },
    { delete: 11 },
    { insert: '    C' },
  ]);
  const undoManager = acquireMermaidUndoManager(provider, ytext);
  expect(undoManager.canUndo()).toBe(true);
  act(() => undoManager.undo());
  expect(ytext.toString()).toBe(initial);

  off();
  dispose();
});

test('rapid real selection deletes keep producer and source snapshots aligned', async () => {
  const initial = '\uFEFFgraph TD\r\n    A --> B\r\n    X --> Y\n    B --> C\r\n';
  const afterFirst = '\uFEFFgraph TD\r\n    A\r\n    X --> Y\n    C\r\n';
  const afterSecond = '\uFEFFgraph TD\r\n    A\r\n    Y\n    C\r\n';
  const initialEditor = 'graph TD\n    A --> B\n    X --> Y\n    B --> C\n';
  const afterFirstEditor = 'graph TD\n    A\n    X --> Y\n    C\n';
  const afterSecondEditor = 'graph TD\n    A\n    Y\n    C\n';
  const { provider, ytext, dispose } = mountDiagram(initial);

  await waitFor(() => expect(producer).toBeDefined());
  const editor = producer;
  if (!editor) throw new Error('the real Visimer producer did not initialize');
  const sourceAcknowledgements: string[] = [];
  const census: Array<{
    eventCode: string;
    eventEdits: ChangeEvent['edits'];
    producerCode: string;
    boundChart: string | undefined;
    sourceText: string;
    sourceAcknowledgements: string[];
  }> = [];
  const off = editor.on('change', (event) => {
    if (event.origin === 'external') {
      sourceAcknowledgements.push(event.code);
      return;
    }
    if (event.origin !== 'canvas') return;
    census.push({
      eventCode: event.code,
      eventEdits: event.edits,
      producerCode: editor.code,
      boundChart,
      sourceText: ytext.toString(),
      sourceAcknowledgements: [...sourceAcknowledgements],
    });
  });

  act(() => editor.deleteEntities(['node:B', 'node:X']));

  expect(census).toEqual([
    {
      eventCode: afterFirstEditor,
      eventEdits: [
        { start: 9, end: 20, text: '    A' },
        { start: 33, end: 44, text: '    C' },
      ],
      producerCode: afterFirstEditor,
      boundChart: initialEditor,
      sourceText: afterFirst,
      sourceAcknowledgements: [],
    },
    {
      eventCode: afterSecondEditor,
      eventEdits: [{ start: 15, end: 26, text: '    Y' }],
      producerCode: afterSecondEditor,
      boundChart: initialEditor,
      sourceText: afterSecond,
      sourceAcknowledgements: [],
    },
  ]);
  expect(ytext.toString()).toBe(afterSecond);
  const undoManager = acquireMermaidUndoManager(provider, ytext);
  act(() => undoManager.undo());
  expect(ytext.toString()).toBe(initial);
  expect(editor.code).toBe(initialEditor);
  act(() => undoManager.redo());
  expect(ytext.toString()).toBe(afterSecond);
  expect(editor.code).toBe(afterSecondEditor);

  off();
  dispose();
});

test('a stale real canvas event preserves a newer peer source snapshot', async () => {
  const initial = '\uFEFFgraph TD\r\n    A --> B\r\n    B --> C\r\n';
  const peerSource = '\uFEFFgraph TD\r\n    Peer --> A\r\n    A --> B\r\n    B --> C\r\n';
  const peerEditor = 'graph TD\n    Peer --> A\n    A --> B\n    B --> C\n';
  const { document, ytext, dispose } = mountDiagram(initial);
  const diagramTransactions: Y.YTextEvent[] = [];
  ytext.observe((event, transaction) => {
    if (transaction.origin === MERMAID_DIAGRAM_EDIT_ORIGIN) diagramTransactions.push(event);
  });

  await waitFor(() => expect(producer).toBeDefined());
  const editor = producer;
  if (!editor) throw new Error('the real Visimer producer did not initialize');
  const changes: Array<{
    origin: ChangeEvent['origin'];
    producerCode: string;
    sourceText: string;
  }> = [];
  const off = editor.on('change', (event) => {
    changes.push({ origin: event.origin, producerCode: editor.code, sourceText: ytext.toString() });
  });

  act(() => {
    document.transact(() => {
      ytext.insert('\uFEFFgraph TD\r\n'.length, '    Peer --> A\r\n');
    }, Symbol('peer'));
    editor.dispatch({ type: 'deleteNode', id: 'B' });
  });

  expect(ytext.toString()).toBe(peerSource);
  expect(editor.code).toBe(peerEditor);
  expect(boundChart).toBe(peerEditor);
  expect(diagramTransactions).toEqual([]);
  expect(changes).toEqual([
    { origin: 'external', producerCode: peerEditor, sourceText: peerSource },
    { origin: 'canvas', producerCode: peerEditor, sourceText: peerSource },
  ]);

  off();
  dispose();
});

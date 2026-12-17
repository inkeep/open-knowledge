import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { yCollab } from 'y-codemirror.next';
import * as Y from 'yjs';
import {
  forgetSidebarDragPayload,
  type SidebarDragPayload,
  writeSidebarDragPayload,
} from '@/lib/sidebar-drag';
import { applySidebarDropSlideDeck, createSidebarDropSourceExtension } from './sidebar-drop-source';

const disposers: (() => void)[] = [];

afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose();
  forgetSidebarDragPayload();
  vi.restoreAllMocks();
});

function mountSource(markdown: string, slideDeck: boolean) {
  const ydoc = new Y.Doc();
  const ytext = ydoc.getText('source');
  ytext.insert(0, markdown);
  const undoManager = new Y.UndoManager(ytext);
  const host = document.createElement('div');
  document.body.append(host);
  const view = new EditorView({
    parent: host,
    state: EditorState.create({
      doc: ytext.toString(),
      extensions: [
        yCollab(ytext, null, { undoManager }),
        createSidebarDropSourceExtension({ documentPath: 'talks/launch', undoManager, slideDeck }),
      ],
    }),
  });
  disposers.push(() => {
    view.destroy();
    undoManager.destroy();
    ydoc.destroy();
    host.remove();
  });
  return { view, ytext };
}

function sidebarDragData(payload: SidebarDragPayload) {
  const data = new Map<string, string>([['text/plain', 'dragged/tree/path']]);
  const transfer = {
    dropEffect: 'none' as DataTransfer['dropEffect'],
    files: [],
    get types() {
      return [...data.keys()];
    },
    setData: (type: string, value: string) => {
      data.set(type, value);
    },
    getData: (type: string) => data.get(type) ?? '',
  };
  writeSidebarDragPayload(transfer, payload);
  return transfer;
}

const CHART: SidebarDragPayload = {
  v: 2,
  kind: 'asset',
  assetPath: 'images/chart.png',
  mediaKind: 'image',
};

function dropAt(view: EditorView, pos: number, payload: SidebarDragPayload): void {
  vi.spyOn(view, 'posAtCoords').mockReturnValue(pos);
  const target = view.contentDOM.querySelector('.cm-line');
  if (!target) throw new Error('source editor has no line to drop on');
  const event = new MouseEvent('drop', {
    bubbles: true,
    cancelable: true,
    clientX: 40,
    clientY: 24,
  });
  Object.defineProperty(event, 'dataTransfer', { value: sidebarDragData(payload) });
  target.dispatchEvent(event);
  vi.restoreAllMocks();
}

describe('createSidebarDropSourceExtension in a slide deck', () => {
  test('a sidebar image dropped into a deck lands as a Markdown image block, selected', () => {
    const { view, ytext } = mountSource('# Title\n\nBravo\n', true);

    dropAt(view, '# Title\n\nBravo\n'.length, CHART);

    const item = '![chart](/images/chart.png)';
    expect(ytext.toString()).toBe(`# Title\n\nBravo\n\n${item}\n`);
    const { from, to } = view.state.selection.main;
    expect(view.state.sliceDoc(from, to)).toBe(item);
  });

  test('a page that becomes a deck while its source editor is open takes a Markdown image on the next drop', () => {
    const { view, ytext } = mountSource('Bravo\n', false);

    dropAt(view, 'Bravo\n'.length, CHART);
    expect(ytext.toString()).toBe('Bravo\n\n<img src="/images/chart.png" />\n');

    applySidebarDropSlideDeck(view, true);
    dropAt(view, ytext.length, CHART);
    expect(ytext.toString()).toBe(
      'Bravo\n\n<img src="/images/chart.png" />\n\n![chart](/images/chart.png)\n',
    );
  });
});

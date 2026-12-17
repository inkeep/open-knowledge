import type { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, type MockInstance, test, vi } from 'vitest';
import * as Y from 'yjs';
import { pasteChunkedIntoSource } from '../../src/editor/clipboard/source-clipboard';
import { applyRemoteSourceEdit, mountSourceUndoEditor } from './source-undo-rig.test-helper';

const cleanups: Array<() => void> = [];
let warn: MockInstance<typeof console.warn>;

beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  vi.restoreAllMocks();
});

interface MountedSource {
  doc: Y.Doc;
  ytext: Y.Text;
  view: EditorView;
}

function mountSource(initial: string): MountedSource {
  const doc = new Y.Doc();
  const ytext = doc.getText('source');
  ytext.insert(0, initial);
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const { view, destroy } = mountSourceUndoEditor({ ytext, wiring: 'production', parent });
  cleanups.push(() => {
    destroy();
    parent.remove();
    doc.destroy();
  });
  return { doc, ytext, view };
}

function failNextPasteWrite(ytext: Y.Text): void {
  vi.spyOn(ytext, 'insert').mockImplementationOnce(() => {
    throw new Error('injected write failure');
  });
}

function loggedChunkedInsertFailure(): boolean {
  return warn.mock.calls.some(
    (call) => typeof call[0] === 'string' && call[0].includes('clipboard-chunked-insert-failed'),
  );
}

function pasteAtSelection(
  source: MountedSource,
  markdown: string,
  chunkSizeBytes: number,
  steps: ReadonlyArray<() => void>,
): { done: Promise<void>; seenAtYield: string[] } {
  const seenAtYield: string[] = [];
  const { from, to } = source.view.state.selection.main;
  let yields = 0;
  const done = pasteChunkedIntoSource({
    view: source.view,
    deps: { ydoc: source.doc, ytext: source.ytext, documentPath: 'chunked-rollback.md' },
    from,
    to,
    markdown,
    html: '<p>pasted</p>',
    source: 'generic',
    chunking: {
      thresholdBytes: 0,
      chunkSizeBytes,
      yieldFn: async () => {
        seenAtYield.push(source.ytext.toString());
        steps[yields]?.();
        yields++;
      },
    },
  });
  return { done, seenAtYield };
}

describe('a failed chunked paste in the Markdown Source editor puts back the original line-ending bytes', () => {
  test('rollback of a paste over a selection between a bare CR and an LF restores the selection between them', async () => {
    const original = 'p\r\na\rQ\nb\r\n';
    const source = mountSource(original);
    source.view.dispatch({ selection: { anchor: 4, head: 5 } });
    expect(source.view.state.sliceDoc(4, 5)).toBe('Q');

    const { done, seenAtYield } = pasteAtSelection(source, 'x0x1y0y1', 4, [
      () => failNextPasteWrite(source.ytext),
    ]);
    await done;

    expect(seenAtYield[0]).toBe('p\r\na\rx0x1\nb\r\n');
    expect(loggedChunkedInsertFailure()).toBe(true);
    expect(source.ytext.toString()).toBe(original);
  });

  test('rollback keeps a CR that a peer deletion left beside a pasted LF', async () => {
    const source = mountSource('P\rQ');
    source.view.dispatch({ selection: { anchor: 3 } });

    const { done, seenAtYield } = pasteAtSelection(source, 'A\nBCDEFG', 4, [
      () => {
        applyRemoteSourceEdit(source.doc, (text) => text.delete(2, 2));
        failNextPasteWrite(source.ytext);
      },
    ]);
    await done;

    expect(seenAtYield[0]).toBe('P\rQA\nBC');
    expect(loggedChunkedInsertFailure()).toBe(true);
    expect(source.ytext.toString()).toBe('P\r');
  });
});

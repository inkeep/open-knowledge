import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { describe, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import {
  createSourceUndoFlipExtension,
  setSourceViewUndoFlipActive,
} from './source-undo-mode-flip';

const UNTRACKED_ORIGIN = Object.freeze({ kind: 'source-undo-flip-untracked' });

function mountRig() {
  const doc = new Y.Doc();
  onTestFinished(() => doc.destroy());
  const ytext = doc.getText('source');
  const undoManager = new Y.UndoManager(ytext);
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  onTestFinished(() => parent.remove());
  const view = new EditorView({
    state: EditorState.create({
      extensions: [
        createSourceUndoFlipExtension({ documentPath: 'source-undo-flip', ytext, undoManager }),
      ],
    }),
    parent,
  });
  onTestFinished(() => view.destroy());
  return { doc, ytext, undoManager, view };
}

describe('createSourceUndoFlipExtension plugin lifecycle', () => {
  test('the view plugin registers a tracker the accessor can reach', () => {
    const { doc, ytext, undoManager, view } = mountRig();
    setSourceViewUndoFlipActive(view, true);
    doc.transact(() => ytext.insert(0, 'one'));
    expect(undoManager.undoStack.length).toBe(1);

    setSourceViewUndoFlipActive(view, false);
    doc.transact(() => ytext.insert(ytext.length, ' rewritten'), UNTRACKED_ORIGIN);
    setSourceViewUndoFlipActive(view, true);

    expect(undoManager.undoStack.length).toBe(0);
  });

  test('a destroyed view stops arming, so a later reactivation keeps the stack', () => {
    const { doc, ytext, undoManager, view } = mountRig();
    setSourceViewUndoFlipActive(view, true);
    doc.transact(() => ytext.insert(0, 'one'));
    expect(undoManager.undoStack.length).toBe(1);

    setSourceViewUndoFlipActive(view, false);
    view.destroy();

    doc.transact(() => ytext.insert(ytext.length, ' rewritten'), UNTRACKED_ORIGIN);
    setSourceViewUndoFlipActive(view, true);

    expect(undoManager.undoStack.length).toBe(1);
    undoManager.undo();
    expect(ytext.toString()).toBe(' rewritten');
  });
});

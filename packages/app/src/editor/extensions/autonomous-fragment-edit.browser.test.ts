import type { Editor, EditorEvents } from '@tiptap/core';
import type { Transaction } from '@tiptap/pm/state';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { insertLocal, mountCollabEditor } from '../editor-rig.test-helper.ts';
import { insertParagraphAt, seedFragmentParagraph } from '../y-fragment-seed.test-helper.ts';
import { isLocalUserActivityOrigin } from './autonomous-fragment-edit.ts';

const mounted: { editor: Editor; ydoc: Y.Doc }[] = [];

afterEach(() => {
  for (const { editor, ydoc } of mounted.splice(0)) {
    editor.destroy();
    ydoc.destroy();
  }
  document.body.replaceChildren();
});

async function mountSeeded(text: string): Promise<{ editor: Editor; ydoc: Y.Doc }> {
  const ydoc = new Y.Doc();
  seedFragmentParagraph(ydoc, text);
  const editor = mountCollabEditor(ydoc, []);
  mounted.push({ editor, ydoc });
  await expect.poll(() => editor.state.doc.textContent).toBe(text);
  return { editor, ydoc };
}

function documentChangesDuring(editor: Editor, act: () => void): Transaction[] {
  const changes: Transaction[] = [];
  const record = ({ transaction }: EditorEvents['transaction']) => {
    if (transaction.docChanged) changes.push(transaction);
  };
  editor.on('transaction', record);
  try {
    act();
  } finally {
    editor.off('transaction', record);
  }
  return changes;
}

describe('isLocalUserActivityOrigin on a collaboration-bound editor', () => {
  test("the tab's own undo and redo are user activity", async () => {
    const { editor } = await mountSeeded('seed');
    insertLocal(editor, 'x', 1);
    expect(editor.state.doc.textContent).toBe('xseed');

    const undo = documentChangesDuring(editor, () => editor.commands.undo());
    expect(editor.state.doc.textContent).toBe('seed');
    expect(undo.length).toBeGreaterThan(0);
    expect(undo.every(isLocalUserActivityOrigin)).toBe(true);

    const redo = documentChangesDuring(editor, () => editor.commands.redo());
    expect(editor.state.doc.textContent).toBe('xseed');
    expect(redo.length).toBeGreaterThan(0);
    expect(redo.every(isLocalUserActivityOrigin)).toBe(true);
  });

  test("a peer's update is not user activity", async () => {
    const { editor, ydoc } = await mountSeeded('seed');
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(ydoc));
    insertParagraphAt(peer.getXmlFragment('default'), 1, 'peer');

    const update = documentChangesDuring(editor, () =>
      Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(ydoc)), peer),
    );
    peer.destroy();
    expect(editor.state.doc.textContent).toBe('seedpeer');
    expect(update.length).toBeGreaterThan(0);
    expect(update.some(isLocalUserActivityOrigin)).toBe(false);
  });
});

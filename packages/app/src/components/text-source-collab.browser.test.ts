import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { assert, expect, onTestFinished, test } from 'vitest';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { editorTextForSource, textSourceCollab } from './text-source-collab';

function mountTextEditor(text: string) {
  const localDoc = new Y.Doc();
  const ytext = localDoc.getText('source');
  ytext.insert(0, text);
  const peerDoc = new Y.Doc();
  Y.applyUpdate(peerDoc, Y.encodeStateAsUpdate(localDoc));
  peerDoc.on('update', (update: Uint8Array) => Y.applyUpdate(localDoc, update));
  const peerText = peerDoc.getText('source');
  const strayDoc = new Y.Doc();

  const localAwareness = new Awareness(localDoc);
  const publish = (awareness: Awareness, cursor: unknown) => {
    awareness.setLocalStateField('cursor', cursor);
    applyAwarenessUpdate(
      localAwareness,
      encodeAwarenessUpdate(awareness, [awareness.clientID]),
      'remote',
    );
  };
  const peerAwareness = new Awareness(peerDoc);
  peerAwareness.setLocalStateField('user', { name: 'Omar', color: '#2563eb' });
  const strayAwareness = new Awareness(strayDoc);
  strayAwareness.setLocalStateField('user', { name: 'Ines', color: '#16a34a' });

  const host = document.createElement('div');
  document.body.append(host);
  const view = new EditorView({
    parent: host,
    state: EditorState.create({
      doc: editorTextForSource(ytext.toString()),
      extensions: [
        textSourceCollab(ytext, localAwareness, { undoManager: new Y.UndoManager(ytext) }),
      ],
    }),
  });
  onTestFinished(() => {
    view.destroy();
    host.remove();
    localDoc.destroy();
    peerDoc.destroy();
    strayDoc.destroy();
  });

  const peerCaretAt = (index: number) => {
    const position = Y.relativePositionToJSON(
      Y.createRelativePositionFromTypeIndex(peerText, index),
    );
    publish(peerAwareness, { anchor: position, head: position });
  };
  const publishStray = (position: unknown) =>
    publish(strayAwareness, { anchor: position, head: position });
  const caretLabels = () =>
    Array.from(view.dom.querySelectorAll('.cm-ySelectionInfo'), (label) => label.textContent);
  const publishedHead = () => {
    const cursor: unknown = localAwareness.getLocalState()?.cursor;
    if (typeof cursor !== 'object' || cursor === null || !('head' in cursor)) return null;
    return Y.createAbsolutePositionFromRelativePosition(
      Y.createRelativePositionFromJSON(cursor.head),
      localDoc,
    )?.index;
  };

  return { view, peerText, peerCaretAt, publishStray, caretLabels, publishedHead };
}

function halfClockPastTheEnd(text: Y.Text): unknown {
  const end = Y.createRelativePositionFromTypeIndex(text, text.length, -1);
  assert(end.item);
  return {
    ...Y.relativePositionToJSON(end),
    item: { client: end.item.client, clock: end.item.clock + 0.5 },
  };
}

test.for<(text: Y.Text) => unknown>([
  () => ({}),
  () => ({ item: { client: 7, clock: -1 } }),
  () => ({ type: { client: 7, clock: -1 } }),
  halfClockPastTheEnd,
])(
  'a peer whose caret cannot be placed leaves the other carets, remote edits and the local caret working (case %#)',
  async (strayPosition) => {
    const { view, peerText, peerCaretAt, publishStray, caretLabels, publishedHead } =
      mountTextEditor('alpha beta gamma');
    view.focus();
    view.dispatch({ selection: EditorSelection.cursor(2) });
    await expect.poll(publishedHead).toBe(2);
    peerCaretAt(6);
    await expect.poll(caretLabels).toEqual(['Omar']);

    publishStray(strayPosition(peerText));
    peerText.insert(0, 'so ');
    peerCaretAt(9);
    view.dispatch({ selection: EditorSelection.cursor(12) });

    expect(view.state.doc.toString()).toBe('so alpha beta gamma');
    await expect.poll(caretLabels).toEqual(['Omar']);
    await expect.poll(publishedHead).toBe(12);
    const caret = view.dom.querySelector('.cm-ySelectionCaret');
    assert(caret);
    expect(view.posAtDOM(caret)).toBe(9);
  },
);

import { describe, expect, onTestFinished, test } from 'vitest';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { bindTemporaryCaretLabels } from './cursor-label-visibility.ts';

const PEER_NAME = 'Ada Lovelace';

function addSourceLabel(): HTMLElement {
  const caret = document.createElement('span');
  caret.className = 'cm-ySelectionCaret';
  const label = document.createElement('div');
  label.className = 'cm-ySelectionInfo';
  label.textContent = PEER_NAME;
  caret.append(label);
  document.body.append(caret);
  return label;
}

function connectPeer() {
  const local = new Awareness(new Y.Doc());
  const remoteDoc = new Y.Doc();
  const remote = new Awareness(remoteDoc);
  const unbind = bindTemporaryCaretLabels(local);
  onTestFinished(() => {
    unbind();
    local.destroy();
    remote.destroy();
    document.body.replaceChildren();
  });
  const publish = (cursor: unknown) => {
    remote.setLocalState({ user: { name: PEER_NAME }, cursor });
    applyAwarenessUpdate(local, encodeAwarenessUpdate(remote, [remote.clientID]), 'peer');
  };
  return { local, remote, remoteDoc, publish };
}

describe('caret labels for a peer cursor received over awareness', () => {
  test.each([
    {
      shape: 'an item ID on one end and no item key on the other',
      cursor: { anchor: { item: { client: 1, clock: 1 } }, head: {} },
    },
    {
      shape: 'a type ID on one end and no type key on the other',
      cursor: { anchor: {}, head: { type: { client: 1, clock: 0 } } },
    },
  ])('treats a cursor with $shape as no selection', ({ cursor }) => {
    const label = addSourceLabel();
    const { local, remote, publish } = connectPeer();

    expect(() => publish(cursor)).not.toThrow();

    expect(local.getStates().get(remote.clientID)?.cursor).toEqual(cursor);
    expect(label.classList.contains('is-temporarily-visible')).toBe(true);
    expect(label.classList.contains('has-active-selection')).toBe(false);
  });

  test('keeps a label visible for a peer range selection and lets it lapse when collapsed', () => {
    const label = addSourceLabel();
    const { remoteDoc, publish } = connectPeer();
    const text = remoteDoc.getText('source');
    text.insert(0, 'Ada');
    const anchor = Y.createRelativePositionFromTypeIndex(text, 0);
    const head = Y.createRelativePositionFromTypeIndex(text, 3);

    publish({ anchor, head });
    expect(label.classList.contains('has-active-selection')).toBe(true);
    expect(label.classList.contains('is-temporarily-visible')).toBe(false);

    publish({ anchor, head: anchor });
    expect(label.classList.contains('has-active-selection')).toBe(false);
    expect(label.classList.contains('is-temporarily-visible')).toBe(true);
  });
});

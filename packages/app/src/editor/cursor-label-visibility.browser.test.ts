import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import {
  bindCaretClickActivity,
  bindTemporaryCaretLabels,
  CARET_LABEL_VISIBLE_MS,
  revealCaretLabel,
  revealCaretLabels,
} from './cursor-label-visibility.ts';

const PEER_NAME = 'Ada Lovelace';
const VISIBLE = 'is-temporarily-visible';
const ACTIVE_SELECTION = 'has-active-selection';

function addCaret(
  kind: 'source' | 'wysiwyg',
  name = PEER_NAME,
): { caret: HTMLElement; label: HTMLElement } {
  const caret = document.createElement('span');
  const label = document.createElement('div');
  if (kind === 'source') {
    caret.className = 'cm-ySelectionCaret';
    label.className = 'cm-ySelectionInfo';
  } else {
    caret.className = 'collaboration-cursor__caret';
    label.className = 'collaboration-cursor__label';
  }
  label.textContent = name;
  caret.append(label);
  document.body.append(caret);
  onTestFinished(() => caret.remove());
  return { caret, label };
}

function createAwareness() {
  const doc = new Y.Doc();
  const awareness = new Awareness(doc);
  onTestFinished(() => doc.destroy());
  return { doc, awareness };
}

function remotePeer(local: Awareness, name: string) {
  const { doc: remoteDoc, awareness: remote } = createAwareness();
  const publish = (cursor: unknown) => {
    remote.setLocalState({ user: { name }, cursor });
    applyAwarenessUpdate(local, encodeAwarenessUpdate(remote, [remote.clientID]), 'peer');
  };
  return { remote, remoteDoc, publish };
}

function connectPeer() {
  const { awareness: local } = createAwareness();
  const unbind = bindTemporaryCaretLabels(local);
  onTestFinished(unbind);
  return { local, unbind, ...remotePeer(local, PEER_NAME) };
}

beforeEach(({ onTestFinished }) => {
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
  });
  onTestFinished(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
});

describe('temporary caret labels', () => {
  test('uses a three-second activity window', () => {
    expect(CARET_LABEL_VISIBLE_MS).toBe(3_000);
  });

  test('reveals matching WYSIWYG and source labels, then hides them', () => {
    const { label: wysiwyg } = addCaret('wysiwyg');
    const { label: source } = addCaret('source');
    const { label: other } = addCaret('source', 'Grace Hopper');

    revealCaretLabels({ name: PEER_NAME });

    expect(wysiwyg.classList.contains(VISIBLE)).toBe(true);
    expect(source.classList.contains(VISIBLE)).toBe(true);
    expect(other.classList.contains(VISIBLE)).toBe(false);

    vi.advanceTimersByTime(CARET_LABEL_VISIBLE_MS);
    expect(wysiwyg.classList.contains(VISIBLE)).toBe(false);
    expect(source.classList.contains(VISIBLE)).toBe(false);
  });

  test('starts a newly rendered caret label visible, then hides it', () => {
    const { label } = addCaret('wysiwyg');

    revealCaretLabel(label);
    expect(label.classList.contains(VISIBLE)).toBe(true);

    vi.advanceTimersByTime(CARET_LABEL_VISIBLE_MS - 1);
    expect(label.classList.contains(VISIBLE)).toBe(true);

    vi.advanceTimersByTime(1);
    expect(label.classList.contains(VISIBLE)).toBe(false);
  });

  test('publishes activity when the same caret position is clicked again', () => {
    const { awareness } = createAwareness();
    const editor = document.createElement('div');
    const unbind = bindCaretClickActivity(editor, awareness);
    onTestFinished(unbind);

    editor.dispatchEvent(new PointerEvent('pointerdown'));
    vi.advanceTimersToNextFrame();
    const first = awareness.getLocalState()?.cursorActivityAt;

    editor.dispatchEvent(new PointerEvent('pointerdown'));
    vi.advanceTimersToNextFrame();
    const second = awareness.getLocalState()?.cursorActivityAt;

    expect.assert(typeof first === 'number');
    expect(second).toBeGreaterThan(first);
  });

  test('awareness movement reveals only users in the update', async () => {
    const { label: ada } = addCaret('source');
    const { label: grace } = addCaret('source', 'Grace Hopper');
    const { local, publish, unbind } = connectPeer();
    const other = remotePeer(local, 'Grace Hopper');

    other.publish(null);
    expect(grace.classList.contains(VISIBLE)).toBe(true);
    await Promise.resolve();
    vi.advanceTimersToNextFrame();
    vi.advanceTimersByTime(CARET_LABEL_VISIBLE_MS);
    expect(grace.classList.contains(VISIBLE)).toBe(false);

    publish(null);
    expect(ada.classList.contains(VISIBLE)).toBe(true);
    expect(grace.classList.contains(VISIBLE)).toBe(false);

    await Promise.resolve();
    vi.advanceTimersToNextFrame();
    vi.advanceTimersByTime(CARET_LABEL_VISIBLE_MS);
    expect(ada.classList.contains(VISIBLE)).toBe(false);

    unbind();
    publish(null);
    expect(ada.classList.contains(VISIBLE)).toBe(false);
  });

  test('reveals a caret label replaced during the editor render', async () => {
    const { caret: initial, label } = addCaret('wysiwyg');
    const { publish } = connectPeer();

    publish(null);
    expect(label.classList.contains(VISIBLE)).toBe(true);
    await Promise.resolve();
    initial.remove();
    const { label: replacement } = addCaret('wysiwyg');
    expect(replacement.classList.contains(VISIBLE)).toBe(false);

    vi.advanceTimersToNextFrame();
    expect(replacement.classList.contains(VISIBLE)).toBe(true);
  });
});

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
    const { label } = addCaret('source');
    const { local, remote, publish } = connectPeer();

    expect(() => publish(cursor)).not.toThrow();

    expect(local.getStates().get(remote.clientID)?.cursor).toEqual(cursor);
    expect(label.classList.contains(VISIBLE)).toBe(true);
    expect(label.classList.contains(ACTIVE_SELECTION)).toBe(false);
  });

  test('keeps a label visible for a peer range selection and lets it lapse when collapsed', async () => {
    const { label } = addCaret('source');
    const { remoteDoc, publish } = connectPeer();
    const text = remoteDoc.getText('source');
    text.insert(0, 'Ada');
    const anchor = Y.createRelativePositionFromTypeIndex(text, 0);
    const head = Y.createRelativePositionFromTypeIndex(text, 3);

    publish({ anchor, head });
    expect(label.classList.contains(ACTIVE_SELECTION)).toBe(true);
    expect(label.classList.contains(VISIBLE)).toBe(false);

    await Promise.resolve();
    vi.advanceTimersToNextFrame();
    vi.advanceTimersByTime(CARET_LABEL_VISIBLE_MS * 2);
    expect(label.classList.contains(ACTIVE_SELECTION)).toBe(true);

    publish({ anchor, head: anchor });
    expect(label.classList.contains(ACTIVE_SELECTION)).toBe(false);
    expect(label.classList.contains(VISIBLE)).toBe(true);

    await Promise.resolve();
    vi.advanceTimersToNextFrame();
    vi.advanceTimersByTime(CARET_LABEL_VISIBLE_MS);
    expect(label.classList.contains(VISIBLE)).toBe(false);
  });
});

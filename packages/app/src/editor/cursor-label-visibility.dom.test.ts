import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  bindCaretClickActivity,
  bindTemporaryCaretLabels,
  CARET_LABEL_VISIBLE_MS,
  revealCaretLabel,
  revealCaretLabels,
} from './cursor-label-visibility.ts';

interface AwarenessChange {
  added: number[];
  updated: number[];
  removed: number[];
}

function addCaret(className: string, labelClassName: string, name: string): HTMLElement {
  const caret = document.createElement('span');
  caret.className = className;
  const label = document.createElement('div');
  label.className = labelClassName;
  label.textContent = name;
  caret.append(label);
  document.body.append(caret);
  return label;
}

describe('temporary caret labels', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test('uses a three-second activity window', () => {
    expect(CARET_LABEL_VISIBLE_MS).toBe(3_000);
  });

  test('reveals matching WYSIWYG and source labels, then hides them', () => {
    const wysiwyg = addCaret(
      'collaboration-cursor__caret',
      'collaboration-cursor__label',
      'Ada Lovelace',
    );
    const source = addCaret('cm-ySelectionCaret', 'cm-ySelectionInfo', 'Ada Lovelace');
    const other = addCaret('cm-ySelectionCaret', 'cm-ySelectionInfo', 'Grace Hopper');

    revealCaretLabels({ name: 'Ada Lovelace' });
    expect(wysiwyg.classList.contains('is-temporarily-visible')).toBe(true);
    expect(source.classList.contains('is-temporarily-visible')).toBe(true);
    expect(other.classList.contains('is-temporarily-visible')).toBe(false);

    vi.advanceTimersByTime(CARET_LABEL_VISIBLE_MS);
    expect(wysiwyg.classList.contains('is-temporarily-visible')).toBe(false);
    expect(source.classList.contains('is-temporarily-visible')).toBe(false);
  });

  test('starts a newly rendered caret label visible, then hides it', () => {
    const label = addCaret(
      'collaboration-cursor__caret',
      'collaboration-cursor__label',
      'Ada Lovelace',
    );

    revealCaretLabel(label);
    expect(label.classList.contains('is-temporarily-visible')).toBe(true);

    vi.advanceTimersByTime(CARET_LABEL_VISIBLE_MS);
    expect(label.classList.contains('is-temporarily-visible')).toBe(false);
  });

  test('publishes activity when the same caret position is clicked again', () => {
    const editor = document.createElement('div');
    const setLocalStateField = vi.fn();
    const unbind = bindCaretClickActivity(editor, { setLocalStateField });

    editor.dispatchEvent(new Event('pointerdown'));
    vi.advanceTimersByTime(20);

    expect(setLocalStateField).toHaveBeenCalledWith('cursorActivityAt', expect.any(Number));

    unbind();
  });

  test('awareness movement reveals only users in the update', () => {
    const ada = addCaret('cm-ySelectionCaret', 'cm-ySelectionInfo', 'Ada Lovelace');
    const grace = addCaret('cm-ySelectionCaret', 'cm-ySelectionInfo', 'Grace Hopper');
    const listeners = new Set<(change: AwarenessChange) => void>();
    const awareness = {
      clientID: 0,
      getStates: () =>
        new Map([
          [1, { user: { name: 'Ada Lovelace' } }],
          [2, { user: { name: 'Grace Hopper' } }],
        ]),
      on: (_event: 'update', listener: (change: AwarenessChange) => void) =>
        listeners.add(listener),
      off: (_event: 'update', listener: (change: AwarenessChange) => void) =>
        listeners.delete(listener),
    };
    const unbind = bindTemporaryCaretLabels(awareness);

    for (const listener of listeners) listener({ added: [], updated: [1], removed: [] });
    expect(ada.classList.contains('is-temporarily-visible')).toBe(true);
    expect(grace.classList.contains('is-temporarily-visible')).toBe(false);

    unbind();
    expect(listeners.size).toBe(0);
  });

  test('reveals a caret label replaced during the editor render', () => {
    const initial = addCaret(
      'collaboration-cursor__caret',
      'collaboration-cursor__label',
      'Ada Lovelace',
    );
    const listeners = new Set<(change: AwarenessChange) => void>();
    const awareness = {
      clientID: 0,
      getStates: () => new Map([[1, { user: { name: 'Ada Lovelace' } }]]),
      on: (_event: 'update', listener: (change: AwarenessChange) => void) =>
        listeners.add(listener),
      off: (_event: 'update', listener: (change: AwarenessChange) => void) =>
        listeners.delete(listener),
    };
    let renderFrame: FrameRequestCallback | undefined;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      renderFrame = callback;
      return 1;
    });
    const unbind = bindTemporaryCaretLabels(awareness);

    for (const listener of listeners) listener({ added: [], updated: [1], removed: [] });
    initial.parentElement?.remove();
    const replacement = addCaret(
      'collaboration-cursor__caret',
      'collaboration-cursor__label',
      'Ada Lovelace',
    );
    expect(replacement.classList.contains('is-temporarily-visible')).toBe(false);

    renderFrame?.(performance.now());
    expect(replacement.classList.contains('is-temporarily-visible')).toBe(true);

    unbind();
  });

  test('keeps a label visible while the collaborator has a range selection', () => {
    const ada = addCaret('cm-ySelectionCaret', 'cm-ySelectionInfo', 'Ada Lovelace');
    const listeners = new Set<(change: AwarenessChange) => void>();
    const doc = new Y.Doc();
    const text = doc.getText('source');
    text.insert(0, 'Ada');
    const state = {
      user: { name: 'Ada Lovelace' },
      cursor: {
        anchor: Y.createRelativePositionFromTypeIndex(text, 0),
        head: Y.createRelativePositionFromTypeIndex(text, 3),
      },
    };
    const awareness = {
      clientID: 0,
      getStates: () => new Map([[1, state]]),
      on: (_event: 'update', listener: (change: AwarenessChange) => void) =>
        listeners.add(listener),
      off: (_event: 'update', listener: (change: AwarenessChange) => void) =>
        listeners.delete(listener),
    };
    bindTemporaryCaretLabels(awareness);

    for (const listener of listeners) listener({ added: [], updated: [1], removed: [] });
    expect(ada.classList.contains('has-active-selection')).toBe(true);

    vi.advanceTimersByTime(CARET_LABEL_VISIBLE_MS * 2);
    expect(ada.classList.contains('has-active-selection')).toBe(true);

    state.cursor.head = state.cursor.anchor;
    for (const listener of listeners) listener({ added: [], updated: [1], removed: [] });
    vi.advanceTimersByTime(20);
    expect(ada.classList.contains('has-active-selection')).toBe(false);
    expect(ada.classList.contains('is-temporarily-visible')).toBe(true);

    vi.advanceTimersByTime(CARET_LABEL_VISIBLE_MS);
    expect(ada.classList.contains('is-temporarily-visible')).toBe(false);
  });
});

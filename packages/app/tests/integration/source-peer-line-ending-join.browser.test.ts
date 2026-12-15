import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  applyRemoteSourceEdit,
  mountSourceUndoEditor,
  typeInSource,
} from './source-undo-rig.test-helper';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

describe('Markdown Source after a peer joins a CR and an LF without changing the displayed text', () => {
  test('Enter and typing at the start of the joined line land where the person put them', () => {
    const doc = new Y.Doc();
    const ytext = doc.getText('source');
    ytext.insert(0, 'a\rb');
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const { view, destroy } = mountSourceUndoEditor({ ytext, wiring: 'production', parent });
    cleanups.push(() => {
      destroy();
      parent.remove();
      doc.destroy();
    });
    expect(view.state.doc.toString()).toBe('a\nb');

    applyRemoteSourceEdit(doc, (text) => text.insert(2, '\n'));
    expect(ytext.toString()).toBe('a\r\nb');
    expect(view.state.doc.toString()).toBe('a\nb');

    typeInSource(view, '\n', 2);
    expect(ytext.toString()).toBe('a\r\n\nb');
    expect(view.state.doc.toString()).toBe('a\n\nb');

    typeInSource(view, 'X', view.state.selection.main.head);
    expect(ytext.toString()).toBe('a\r\n\nXb');
    expect(view.state.doc.toString()).toBe('a\n\nXb');
  });
});

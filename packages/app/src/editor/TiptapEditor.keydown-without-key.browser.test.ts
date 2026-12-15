import type { HocuspocusProvider } from '@hocuspocus/provider';
import { Editor } from '@tiptap/core';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { initializeBrainScope } from '@/lib/brain-scope';
import { buildPatternDConstructorOptions } from './TiptapEditor';

const clipboard = {
  attach: () => {},
  editorProps: {
    clipboardTextSerializer: () => '',
    clipboardSerializer: {},
    handlePaste: () => false,
    handleDrop: () => false,
    handleDOMEvents: { copy: () => false, cut: () => false },
  },
} as unknown as Parameters<typeof buildPatternDConstructorOptions>[0]['clipboard'];

const cleanups: Array<() => void> = [];

beforeEach(() => {
  initializeBrainScope({ brainPath: '/acme/roadmap' });
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  initializeBrainScope({ brainPath: null });
});

function mountedEditor(): Editor {
  const ydoc = new Y.Doc();
  const awareness = new Awareness(ydoc);
  const provider = {
    document: ydoc,
    configuration: { name: `keydown-without-key-${crypto.randomUUID()}` },
    awareness,
  } as unknown as HocuspocusProvider;
  const editor = new Editor(buildPatternDConstructorOptions({ provider, clipboard, ctorStart: 0 }));
  const host = window.document.createElement('div');
  window.document.body.append(host);
  editor.mount(host);
  cleanups.push(() => {
    editor.destroy();
    host.remove();
    awareness.destroy();
    ydoc.destroy();
  });
  return editor;
}

test('a keydown that carries no key, as browser autofill sends, raises no error in the visual editor', () => {
  const editor = mountedEditor();
  editor.view.dom.focus();
  expect(editor.isEditable).toBe(true);
  const before = editor.getJSON();
  const errors: unknown[] = [];
  const recordError = (event: ErrorEvent) => errors.push(event.error);
  window.addEventListener('error', recordError);
  editor.view.dom.dispatchEvent(new Event('keydown', { bubbles: true, cancelable: true }));
  window.removeEventListener('error', recordError);

  expect(errors).toEqual([]);
  expect(editor.getJSON()).toEqual(before);
});

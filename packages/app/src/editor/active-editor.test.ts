import type { Editor } from '@tiptap/core';
import { afterEach, describe, expect, test } from 'vitest';
import { getEditorForDoc, registerEditor, unregisterEditor } from './active-editor';

const fakeEditor = (id: string): Editor => ({ __id: id }) as unknown as Editor;

describe('active-editor registry', () => {
  afterEach(() => {
    for (const doc of ['doc-a', 'doc-b', 'doc-concurrent']) {
      const current = getEditorForDoc(doc);
      if (current) unregisterEditor(doc, current);
    }
  });

  test('register + get returns the registered editor', () => {
    const e = fakeEditor('e1');
    registerEditor('doc-a', e);
    expect(getEditorForDoc('doc-a')).toBe(e);
  });

  test('unregister removes the entry when the ref matches', () => {
    const e = fakeEditor('e1');
    registerEditor('doc-a', e);
    unregisterEditor('doc-a', e);
    expect(getEditorForDoc('doc-a')).toBeNull();
  });

  test('unregister is a no-op when the ref does NOT match (StrictMode / HMR guard)', () => {
    const a = fakeEditor('A');
    const b = fakeEditor('B');
    registerEditor('doc-concurrent', a);
    registerEditor('doc-concurrent', b);
    unregisterEditor('doc-concurrent', a);

    expect(getEditorForDoc('doc-concurrent')).toBe(b);
  });

  test('getEditorForDoc returns null for unknown documentPaths', () => {
    expect(getEditorForDoc('never-registered')).toBeNull();
  });

  test('registering the same documentPath overwrites last-writer-wins', () => {
    const a = fakeEditor('A');
    const b = fakeEditor('B');
    registerEditor('doc-b', a);
    registerEditor('doc-b', b);
    expect(getEditorForDoc('doc-b')).toBe(b);
  });
});

import { act, renderHook } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { StarterKit } from '@tiptap/starter-kit';
import { describe, expect, test } from 'vitest';
import { registerEditor, unregisterEditor, useVisibleEditorForDoc } from './active-editor';

const DOC_NAME = 'reactive-editor';

describe('useVisibleEditorForDoc', () => {
  test('updates consumers when the visible editor registers and unregisters', ({
    onTestFinished,
  }) => {
    const { result } = renderHook(() => useVisibleEditorForDoc(DOC_NAME));
    expect(result.current).toBeNull();

    const host = document.createElement('div');
    document.body.append(host);
    onTestFinished(() => host.remove());

    const editor = new Editor({ element: host, extensions: [StarterKit], injectCSS: false });
    onTestFinished(() => editor.destroy());
    const { dom } = editor.view;
    dom.style.width = '100px';
    dom.style.height = '100px';
    const { width, height } = dom.getBoundingClientRect();
    expect(dom.isConnected).toBe(true);
    expect(width).toBeGreaterThan(0);
    expect(height).toBeGreaterThan(0);

    onTestFinished(() => unregisterEditor(DOC_NAME, editor));
    act(() => registerEditor(DOC_NAME, editor));
    expect(result.current).toBe(editor);

    act(() => unregisterEditor(DOC_NAME, editor));
    expect(result.current).toBeNull();
  });
});

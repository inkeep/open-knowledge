import { act, cleanup, render, screen } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { afterEach, describe, expect, test } from 'vitest';
import {
  getEditorForDoc,
  registerEditor,
  unregisterEditor,
  useVisibleEditorForDoc,
} from './active-editor';

const DOC_NAME = 'reactive-editor';

function visibleEditor(id: string): Editor {
  const dom = document.createElement('div');
  document.body.appendChild(dom);
  dom.getClientRects = () => [{ width: 100, height: 100 }] as unknown as DOMRectList;
  return {
    __id: id,
    isDestroyed: false,
    editorView: { dom },
  } as unknown as Editor;
}

function Probe() {
  const editor = useVisibleEditorForDoc(DOC_NAME) as (Editor & { __id?: string }) | null;
  return <div data-testid="editor-id">{editor?.__id ?? 'none'}</div>;
}

afterEach(() => {
  cleanup();
  const editor = getEditorForDoc(DOC_NAME);
  if (editor) unregisterEditor(DOC_NAME, editor);
});

describe('useVisibleEditorForDoc', () => {
  test('updates consumers when the visible editor registers and unregisters', () => {
    render(<Probe />);
    expect(screen.getByTestId('editor-id').textContent).toBe('none');

    const editor = visibleEditor('editor-1');
    act(() => registerEditor(DOC_NAME, editor));
    expect(screen.getByTestId('editor-id').textContent).toBe('editor-1');

    act(() => unregisterEditor(DOC_NAME, editor));
    expect(screen.getByTestId('editor-id').textContent).toBe('none');
  });
});

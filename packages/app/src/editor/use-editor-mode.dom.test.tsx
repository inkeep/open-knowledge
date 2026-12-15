import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { useEditorMode } from './use-editor-mode';

describe('useEditorMode through the real window', () => {
  beforeEach(() => {
    localStorage.clear();
    delete window.__OK_EDITOR_MODE__;
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    delete window.__OK_EDITOR_MODE__;
  });

  test('a mode chosen after mount is read back when the editor pane mounts again', () => {
    window.__OK_EDITOR_MODE__ = 'source';
    const first = renderHook(() => useEditorMode());
    expect(first.result.current[0]).toBe('source');

    act(() => first.result.current[1]('wysiwyg'));
    expect(first.result.current[0]).toBe('wysiwyg');
    expect(window.__OK_EDITOR_MODE__).toBe('wysiwyg');
    expect(localStorage.getItem('ok-editor-mode-v1')).toBe('wysiwyg');

    first.unmount();

    const second = renderHook(() => useEditorMode());
    expect(second.result.current[0]).toBe('wysiwyg');
  });
});

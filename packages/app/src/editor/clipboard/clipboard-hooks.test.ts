import { describe, expect, test } from 'vitest';
import { createEditorClipboard } from './editor-clipboard.ts';

describe('editor clipboard factory hooks', () => {
  test('keeps scoped copy and cut handlers with ProseMirror-owned drag and paste', () => {
    const props = createEditorClipboard({}).editorProps;
    const { handleDOMEvents } = props;

    expect(typeof props.clipboardTextSerializer).toBe('function');
    expect(typeof props.clipboardSerializer?.serializeFragment).toBe('function');
    expect(typeof props.handlePaste).toBe('function');
    expect(typeof props.handleDrop).toBe('function');
    expect(handleDOMEvents).toMatchObject({
      copy: expect.any(Function),
      cut: expect.any(Function),
    });
    expect(handleDOMEvents).not.toHaveProperty('dragstart');
    expect(props).not.toHaveProperty('transformCopied');
    expect(handleDOMEvents).not.toHaveProperty('paste');
  });
});

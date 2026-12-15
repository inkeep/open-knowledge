import { sharedExtensions } from '@inkeep/openknowledge-core';
import { cleanup, screen } from '@testing-library/react';
import { Editor, type NodeViewProps } from '@tiptap/core';
import { afterEach, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { JsxComponentView } from '@/editor/extensions/JsxComponentView';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

let editor: Editor;

afterEach(() => {
  cleanup();
  editor.destroy();
});

test.each([false, true])('empty image placeholder respects editable=%s', async (editable) => {
  editor = new Editor({
    extensions: sharedExtensions,
    editable,
    content: {
      type: 'doc',
      content: [
        {
          type: 'jsxComponent',
          attrs: {
            componentName: 'img',
            kind: 'element',
            props: { src: '' },
            attributes: [{ type: 'mdxJsxAttribute', name: 'src', value: '' }],
            sourceRaw: '<img src="" />',
            sourceDirty: false,
          },
        },
      ],
    },
  });
  const props = {
    editor,
    node: editor.state.doc.child(0),
    getPos: () => 0,
    selected: false,
    updateAttributes: () => {},
    deleteNode: () => {},
    decorations: [],
    extension: { options: {} },
    view: editor.view,
  } as unknown as NodeViewProps;
  const view = renderWithI18n(<JsxComponentView {...props} />);
  if (editable) {
    await userEvent.click(screen.getByRole('button', { name: 'Add an image' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
  } else {
    const placeholder = screen.getByText('Image');
    expect(screen.queryByRole('button')).toBeNull();
    expect(getComputedStyle(placeholder.parentElement as HTMLElement).cursor).not.toBe('pointer');
    await userEvent.click(placeholder);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(view.container.querySelector('[data-descriptor-placeholder]')).toBeTruthy();
  }
});

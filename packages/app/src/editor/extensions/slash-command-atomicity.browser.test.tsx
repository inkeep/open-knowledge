import { Editor } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import { describe, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { sharedExtensions } from './shared';

const PRIOR_SOURCE_RAW = '<img src="prior-marker.png" />';

const PRIOR_POS = 0;

function mountEditorWithPriorComponent(): Editor {
  const container = document.createElement('div');
  document.body.appendChild(container);
  onTestFinished(() => container.remove());
  const editor = new Editor({
    element: container,
    extensions: sharedExtensions,
    editable: true,
    content: {
      type: 'doc',
      content: [
        {
          type: 'jsxComponent',
          attrs: {
            componentName: 'img',
            kind: 'element',
            attributes: [],
            sourceRaw: PRIOR_SOURCE_RAW,
            sourceDirty: false,
            props: { src: 'prior-marker.png' },
          },
        },
        { type: 'paragraph' },
      ],
    },
  });
  onTestFinished(() => editor.destroy());
  return editor;
}

async function openSlashMenu(editor: Editor): Promise<void> {
  editor.commands.focus('end');
  await expect.element(page.elementLocator(editor.view.dom)).toHaveFocus();
  editor.commands.insertContent('/image');
  await expect
    .poll(() => document.querySelector('[data-suggestion-popup="slash-command"]'))
    .toBeInTheDocument();
}

function jsxComponentSourceRaws(editor: Editor): string[] {
  const out: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'jsxComponent') out.push(String(node.attrs.sourceRaw));
  });
  return out;
}

describe('Slash-command insertion is a single transaction', () => {
  test('running a slash-command item dispatches exactly one doc-changing transaction', async () => {
    const editor = mountEditorWithPriorComponent();
    await openSlashMenu(editor);

    let docChangingCount = 0;
    editor.on('transaction', ({ transaction }) => {
      if (transaction.docChanged) docChangingCount += 1;
    });

    await userEvent.keyboard('{Enter}');

    expect(jsxComponentSourceRaws(editor)).toHaveLength(2);
    expect(docChangingCount).toBe(1);
  });

  test('a transaction interleaved mid-command cannot divert the insert onto a prior node', async () => {
    const editor = mountEditorWithPriorComponent();
    await openSlashMenu(editor);

    let interleaved = false;
    editor.on('transaction', ({ transaction }) => {
      if (interleaved || !transaction.docChanged) return;
      interleaved = true;
      const { state, dispatch } = editor.view;
      dispatch(state.tr.setSelection(NodeSelection.create(state.doc, PRIOR_POS)));
    });

    await userEvent.keyboard('{Enter}');

    expect(interleaved).toBe(true);
    const sourceRaws = jsxComponentSourceRaws(editor);
    expect(sourceRaws).toHaveLength(2);
    expect(sourceRaws).toContain(PRIOR_SOURCE_RAW);
  });
});

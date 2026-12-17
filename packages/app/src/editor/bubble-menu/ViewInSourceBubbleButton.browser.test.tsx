import { MarkdownManager, sharedExtensions, stripFrontmatter } from '@inkeep/openknowledge-core';
import { Editor, getSchema } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import type { Node as PmNode } from '@tiptap/pm/model';
import { updateYFragment } from '@tiptap/y-tiptap';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { setEditorPath } from '../extensions/doc-context.ts';
import {
  clearPendingSourceNavigationsForTest,
  peekPendingSourceNavigation,
} from '../source-editor-navigation.ts';
import { VIEW_IN_SOURCE_EVENT, type ViewInSourceDetail } from '../view-in-source-event.ts';
import { ViewInSourceBubbleButton } from './ViewInSourceBubbleButton.tsx';

const md = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);

const DOC = '# Title\n\nfirst\n\ntarget paragraph';

function pmPosOfBlock(doc: PmNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos + 1;
}

function makeEditor(
  markdown: string,
  caretBlock: number,
  documentPath: string | null = 'doc-view',
): Editor {
  const { body } = stripFrontmatter(markdown);
  const doc = schema.nodeFromJSON(md.parse(body));
  const ydoc = new Y.Doc();
  ydoc.getText('source').insert(0, markdown);
  updateYFragment(ydoc, ydoc.getXmlFragment('default'), doc, {
    mapping: new Map(),
    isOMark: new Map(),
  });
  const editor = new Editor({
    extensions: [...sharedExtensions, Collaboration.configure({ document: ydoc })],
  });
  onTestFinished(() => {
    editor.destroy();
    ydoc.destroy();
  });
  editor.commands.setTextSelection(pmPosOfBlock(doc, caretBlock));
  setEditorPath(editor, documentPath);
  return editor;
}

function renderButton(editor: Editor) {
  renderWithI18n(
    <TooltipProvider>
      <ViewInSourceBubbleButton editor={editor} />
    </TooltipProvider>,
  );
  return page.getByRole('button', { name: 'View in source markdown' });
}

let flipped: string[];

beforeEach(() => {
  clearPendingSourceNavigationsForTest();
  flipped = [];
  const onFlip = (event: Event) => {
    flipped.push((event as CustomEvent<ViewInSourceDetail>).detail.documentPath);
  };
  window.addEventListener(VIEW_IN_SOURCE_EVENT, onFlip);
  onTestFinished(() => {
    window.removeEventListener(VIEW_IN_SOURCE_EVENT, onFlip);
    clearPendingSourceNavigationsForTest();
  });
});

describe('ViewInSourceBubbleButton', () => {
  test('renders a labelled, native-button entry', () => {
    const editor = makeEditor(DOC, 2);
    const button = renderButton(editor);
    expect(button.element()).toBeInstanceOf(HTMLButtonElement);
  });

  test('clicking jumps to the selection block and asks the pane to flip', async () => {
    const editor = makeEditor(DOC, 2);
    await renderButton(editor).click();

    expect(flipped).toEqual(['doc-view']);
    const nav = peekPendingSourceNavigation('doc-view');
    if (nav?.kind !== 'selection-offset') throw new Error('expected a selection-offset nav');
    expect(nav.intent).toBe('jump');
    expect(nav.anchor.blockIndex).toBe(2);
  });

  test('activates from a keyboard Enter press', async () => {
    const editor = makeEditor(DOC, 2);
    const button = renderButton(editor);
    const element = button.element();
    if (!(element instanceof HTMLButtonElement)) throw new Error('expected a native button');
    element.focus();
    await expect.element(button).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    expect(flipped).toEqual(['doc-view']);
    expect(peekPendingSourceNavigation('doc-view')?.kind).toBe('selection-offset');
  });

  test('activates from a keyboard Space press', async () => {
    const editor = makeEditor(DOC, 2);
    const button = renderButton(editor);
    const element = button.element();
    if (!(element instanceof HTMLButtonElement)) throw new Error('expected a native button');
    element.focus();
    await expect.element(button).toHaveFocus();
    await userEvent.keyboard('[Space]');

    expect(flipped).toEqual(['doc-view']);
    expect(peekPendingSourceNavigation('doc-view')?.kind).toBe('selection-offset');
  });

  test('the action is not bound to mousedown alone, so it never fires from mousedown', async () => {
    const editor = makeEditor(DOC, 2);
    const button = renderButton(editor);
    const pressed = vi.fn();
    button.element().addEventListener('mousedown', pressed, { once: true });

    const pointerDown = userEvent.pointer({ target: button, keys: '[MouseLeft>]' });
    onTestFinished(() =>
      pointerDown.finally(() =>
        userEvent.pointer({
          coords: { x: window.innerWidth - 1, y: window.innerHeight - 1 },
          keys: '[/MouseLeft]',
        }),
      ),
    );
    await pointerDown;
    expect(pressed).toHaveBeenCalledOnce();
    expect(flipped).toEqual([]);
    expect(peekPendingSourceNavigation('doc-view')).toBeNull();
  });

  test('no-ops when the editor has no registered doc name', async () => {
    const editor = makeEditor(DOC, 2, null);
    await renderButton(editor).click();

    expect(flipped).toEqual([]);
  });
});

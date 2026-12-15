import { commentMentionToken } from '@inkeep/openknowledge-core/comments-api';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { cellAround } from '@tiptap/pm/tables';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { setCommentsAvailable } from '@/comments/provider';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { __resetMentionDirectoryForTests } from '../mentions/mention-discovery';
import { __resetPageListCacheForTests } from '../page-list-cache';
import { sharedExtensions } from './shared';

vi.mock('@/lib/brain-listing', async () => {
  const { listingOf } = await import('@/lib/brain-listing.test-helper');
  return { listBrainEntries: vi.fn(async () => listingOf([])) };
});

const MARKDOWN = ['| Name | Topic |', '| --- | --- |', '| Alpha | one |', '| Beta | two |'].join(
  '\n',
);

afterEach(() => {
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  setCommentsAvailable(false);
  __resetMentionDirectoryForTests();
  __resetPageListCacheForTests();
});

function TableEditor({ onEditor }: { onEditor: (editor: Editor) => void }) {
  const editor = useEditor({
    extensions: sharedExtensions,
    immediatelyRender: true,
    content: new MarkdownManager({ extensions: sharedExtensions }).parse(MARKDOWN) as object,
  });
  const [portalTarget] = useState(() => document.createElement('div'));
  useEffect(() => {
    document.body.appendChild(portalTarget);
    return () => portalTarget.remove();
  }, [portalTarget]);
  useEffect(() => {
    if (editor !== null) onEditor(editor);
  }, [editor, onEditor]);
  return createPortal(<EditorContent editor={editor} />, portalTarget);
}

async function mountTableEditor(): Promise<Editor> {
  let mounted: Editor | null = null;
  const view = renderWithI18n(
    <TableEditor
      onEditor={(editor) => {
        mounted = editor;
      }}
    />,
  );
  onTestFinished(() => view.unmount());
  await expect.poll(() => mounted).not.toBeNull();
  if (mounted === null) throw new Error('The editor did not mount');
  return mounted;
}

async function typeAfter(editor: Editor, text: string, typed: string): Promise<void> {
  let target: number | null = null;
  editor.state.doc.descendants((node, position) => {
    if (target === null && node.isText && node.text === text) target = position + text.length;
  });
  if (target === null) throw new Error(`No text "${text}" in the document`);
  editor.chain().focus().setTextSelection(target).run();
  await expect.poll(() => editor.view.hasFocus()).toBe(true);
  await userEvent.keyboard(typed);
}

function caretCellText(editor: Editor): string | null {
  const $cell = cellAround(editor.state.selection.$from);
  return $cell?.nodeAfter?.textContent ?? null;
}

function nodesNamed(editor: Editor, name: string): ProseMirrorNode[] {
  const found: ProseMirrorNode[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name === name) found.push(node);
  });
  return found;
}

const ALEX_ID = 'usr_tablecell001';

function offerAlexForMentions(): void {
  setBrowserBrainId('project-table-mentions');
  setCommentsAvailable(true);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const body = String(input).endsWith('/comments/mention-candidates')
        ? {
            candidates: [
              {
                userId: ALEX_ID,
                displayName: 'Alex',
                email: 'alex@example.com',
                mentionToken: commentMentionToken(ALEX_ID),
              },
            ],
            people: [{ userId: ALEX_ID, displayName: 'Alex', removed: false }],
          }
        : {};
      return Response.json(body);
    }),
  );
}

describe('pickers opened in a table cell', () => {
  test('Enter inserts the highlighted person and keeps the caret in the cell', async () => {
    offerAlexForMentions();
    const editor = await mountTableEditor();

    await typeAfter(editor, 'one', ' @Al');
    await expect.element(page.getByText('alex@example.com')).toBeVisible();
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => nodesNamed(editor, 'userMention').length).toBe(1);
    expect(caretCellText(editor)).toMatch(/^one /);
  });

  test('Enter finishes an open wiki link before a person picker opened inside it', async () => {
    offerAlexForMentions();
    const editor = await mountTableEditor();

    await typeAfter(editor, 'one', ' [[[[Release notes @Al');
    await expect.element(page.getByText('alex@example.com')).toBeVisible();
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => nodesNamed(editor, 'wikiLink').length).toBe(1);
    expect(nodesNamed(editor, 'userMention')).toHaveLength(0);
  });

  test('Enter applies the highlighted slash command and keeps the caret in the cell', async () => {
    const editor = await mountTableEditor();

    await typeAfter(editor, 'one', ' /h1');
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => editor.view.dom.querySelector('td h1')?.textContent).toBe('one ');
    expect(caretCellText(editor)).toBe('one ');
    expect(editor.state.doc.textContent).not.toContain('/h1');
  });
});

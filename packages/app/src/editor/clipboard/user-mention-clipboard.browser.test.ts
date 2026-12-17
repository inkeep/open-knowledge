import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';
import { AllSelection, EditorState, type Selection, TextSelection } from '@tiptap/pm/state';
import { CellSelection } from '@tiptap/pm/tables';
import { EditorView } from '@tiptap/pm/view';
import StarterKit from '@tiptap/starter-kit';
import { describe, expect, onTestFinished, test } from 'vitest';
import { CommentPersonMark } from '../../comments/comment-rich-text';
import { OK_INTERNAL_CLIPBOARD_MIME } from './comment-scrub.ts';
import { createCopyCutHandler } from './handle-copy.ts';
import { createHandlePaste } from './handle-paste.ts';
import { createClipboardHtmlSerializer, createClipboardTextSerializer } from './serialize.ts';

const USER_ID = 'usr_mu72zqskkdfx';
const NAMES: Record<string, string> = { [USER_ID]: 'Shelby Woods' };
const resolveUserMentionName = (userId: string) => NAMES[userId] ?? 'Unknown';

const md = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);
function mountEditor(props: ConstructorParameters<typeof EditorView>[1]) {
  const host = document.body.appendChild(document.createElement('div'));
  onTestFinished(() => host.remove());
  const view = new EditorView(host, props);
  onTestFinished(() => view.destroy());
  return view;
}

function editorFor(markdown: string): EditorView {
  const html = createClipboardHtmlSerializer({ mdManager: md, resolveUserMentionName });
  const text = createClipboardTextSerializer({ mdManager: md });
  const view = mountEditor({
    state: EditorState.create({ schema, doc: schema.nodeFromJSON(md.parse(markdown)) }),
    clipboardSerializer: html.serializer,
    clipboardTextSerializer: (slice, v) => text(slice, v),
  });
  html.setView(view);
  return view;
}

function select(view: EditorView, selection: (doc: Node) => Selection): void {
  view.dispatch(view.state.tr.setSelection(selection(view.state.doc)));
}

function textRange(doc: Node, from: string, to: string): TextSelection {
  let start = -1;
  let end = -1;
  doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return;
    const fromAt = node.text.indexOf(from);
    if (start < 0 && fromAt >= 0) start = pos + fromAt;
    const toAt = node.text.indexOf(to);
    if (toAt >= 0) end = pos + toAt + to.length;
  });
  return TextSelection.create(doc, start, end);
}

function copy(view: EditorView) {
  const data = new DataTransfer();
  const event = new ClipboardEvent('copy', { clipboardData: data, cancelable: true });
  const handled = createCopyCutHandler({ mdManager: md, resolveUserMentionName })(
    view,
    event,
    false,
  );
  return { handled, data, preventedDefault: event.defaultPrevented };
}

function mentionIds(doc: Node): string[] {
  const ids: string[] = [];
  doc.descendants((node) => {
    if (node.type.name === 'userMention') ids.push(String(node.attrs.userId));
  });
  return ids;
}

const SOURCE = `An LLM generates **likely continuations**, not truths. <@${USER_ID}>\n\nIt can still be wrong.`;

describe.each([
  ['a partial text selection', (doc: Node) => textRange(doc, 'LLM', 'still')],
  ['the whole document', (doc: Node) => new AllSelection(doc)],
])('copying %s that contains a user mention', (_label, selection) => {
  test('HTML shows the real name and keeps the id for OK', () => {
    const view = editorFor(SOURCE);
    select(view, selection);
    const { handled, data, preventedDefault } = copy(view);

    expect(handled).toBe(true);
    expect(preventedDefault).toBe(true);
    const container = document.createElement('div');
    container.innerHTML = data.getData('text/html');
    const span = container.querySelector(`[data-user-id="${USER_ID}"]`);
    expect(span?.textContent).toBe('Shelby Woods');
    expect(container.textContent).not.toContain(USER_ID);
  });

  test('plain text shows the real name, not the token', () => {
    const view = editorFor(SOURCE);
    select(view, selection);
    const plain = copy(view).data.getData('text/plain');

    expect(plain).toContain('Shelby Woods');
    expect(plain).not.toContain(USER_ID);
  });

  test('the OK clipboard format keeps the canonical token', () => {
    const view = editorFor(SOURCE);
    select(view, selection);

    expect(copy(view).data.getData(OK_INTERNAL_CLIPBOARD_MIME)).toContain(`<@${USER_ID}>`);
  });

  test('pasting the copy into another OK document recreates the mention', () => {
    const view = editorFor(SOURCE);
    select(view, selection);
    const { data } = copy(view);
    const target = editorFor('');

    const paste = new ClipboardEvent('paste', { clipboardData: data, cancelable: true });
    expect(createHandlePaste({ mdManager: md })(target, paste)).toBe(true);
    expect(mentionIds(target.state.doc)).toEqual([USER_ID]);
  });
});

test('a copy without a user mention keeps the native clipboard path', () => {
  const view = editorFor('Plain **prose** only.');
  select(view, (doc) => new AllSelection(doc));

  const { handled, preventedDefault } = copy(view);
  expect(handled).toBe(false);
  expect(preventedDefault).toBe(false);
});

test('copying table cells shows the real name in both HTML and plain text', () => {
  const view = editorFor(`| Owner | Task |\n| --- | --- |\n| <@${USER_ID}> | Review |`);
  const cells: number[] = [];
  view.state.doc.descendants((node, pos) => {
    if (node.type.name === 'tableCell' || node.type.name === 'tableHeader') cells.push(pos);
  });
  const first = cells[0];
  const last = cells.at(-1);
  if (first === undefined || last === undefined) throw new Error('The table has no cells');
  select(view, (doc) => CellSelection.create(doc, first, last));
  const { data } = copy(view);
  const container = document.createElement('div');
  container.innerHTML = data.getData('text/html');

  expect(container.querySelector(`[data-user-id="${USER_ID}"]`)?.textContent).toBe('Shelby Woods');
  expect(data.getData('text/plain')).toContain('Shelby Woods');
  expect(data.getData('text/plain')).not.toContain(USER_ID);
});

function pasteEvent(html: string, plain: string): ClipboardEvent {
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/html', html);
  clipboardData.setData('text/plain', plain);
  return new ClipboardEvent('paste', { clipboardData, cancelable: true });
}

describe('pasting a mention copied from a comment into a document', () => {
  test('a posted comment (browser copy, no editor slice) becomes a mention', () => {
    const target = editorFor('');
    const html = `<p class="whitespace-pre-wrap">ask <span data-user-id="${USER_ID}" data-user-mention="" class="rounded px-0.5">Shelby</span> about it</p>`;

    expect(
      createHandlePaste({ mdManager: md })(target, pasteEvent(html, 'ask Shelby about it')),
    ).toBe(true);
    expect(mentionIds(target.state.doc)).toEqual([USER_ID]);
    expect(target.state.doc.textContent).toContain('ask');
  });

  test('a copy from the comment editor becomes a mention', () => {
    const commentSchema = getSchema([StarterKit, CommentPersonMark]);
    const comment = mountEditor({
      state: EditorState.create({
        schema: commentSchema,
        doc: commentSchema.nodeFromJSON({
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: 'ask ' },
                {
                  type: 'text',
                  text: 'Shelby',
                  marks: [{ type: 'commentPerson', attrs: { userId: USER_ID } }],
                },
                { type: 'text', text: ' about it' },
              ],
            },
          ],
        }),
      }),
    });
    const { dom } = comment.serializeForClipboard(new AllSelection(comment.state.doc).content());
    const target = editorFor('');
    target.pasteHTML(dom.innerHTML);

    expect(mentionIds(target.state.doc)).toEqual([USER_ID]);
  });

  test('a posted comment copied without its paragraph keeps the mention inline', () => {
    const target = editorFor('');
    const html = `<meta charset='utf-8'><span style="color: black;">ask </span><span data-user-id="${USER_ID}" data-user-mention="" class="rounded" style="color: blue;">Shelby</span><span style="color: black;"> about it</span>`;

    createHandlePaste({ mdManager: md })(target, pasteEvent(html, 'ask Shelby about it'));

    expect(mentionIds(target.state.doc)).toEqual([USER_ID]);
    expect(target.state.doc.childCount).toBe(1);
  });

  test('HTML copied by an older OK build (no marker) still pastes as a mention', () => {
    const target = editorFor('');
    target.pasteHTML(
      `<meta charset='utf-8'><p data-pm-slice="1 1 []"><span data-user-id="${USER_ID}">Shelby Woods</span> archived note</p>`,
    );

    expect(mentionIds(target.state.doc)).toEqual([USER_ID]);
  });

  test('a span from another app that only carries data-user-id stays text', () => {
    const target = editorFor('');
    const html = '<p>ask <span data-user-id="U05ABCDEFGH">@bob</span></p>';

    createHandlePaste({ mdManager: md })(target, pasteEvent(html, 'ask @bob'));

    expect(mentionIds(target.state.doc)).toEqual([]);
    expect(target.state.doc.textContent).toContain('@bob');
  });
});

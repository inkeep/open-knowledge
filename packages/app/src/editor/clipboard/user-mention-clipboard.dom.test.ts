import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';
import { AllSelection, EditorState, type Selection, TextSelection } from '@tiptap/pm/state';
import { CellSelection } from '@tiptap/pm/tables';
import { EditorView } from '@tiptap/pm/view';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, describe, expect, test } from 'vitest';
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
const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

function editorFor(markdown: string): EditorView {
  const html = createClipboardHtmlSerializer({ mdManager: md, resolveUserMentionName });
  const text = createClipboardTextSerializer({ mdManager: md });
  const view = new EditorView(document.body.appendChild(document.createElement('div')), {
    state: EditorState.create({ schema, doc: schema.nodeFromJSON(md.parse(markdown)) }),
    clipboardSerializer: html.serializer,
    clipboardTextSerializer: (slice, v) => text(slice, v),
  });
  html.setView(view);
  views.push(view);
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
  const data = new Map<string, string>();
  const event = {
    clipboardData: {
      get types() {
        return [...data.keys()];
      },
      getData: (type: string) => data.get(type) ?? '',
      setData: (type: string, value: string) => data.set(type, value),
      clearData: () => data.clear(),
    },
    preventDefault: () => {},
  } as unknown as ClipboardEvent;
  const handled = createCopyCutHandler({ mdManager: md, resolveUserMentionName })(
    view,
    event,
    false,
  );
  return { handled, data, event };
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
    const { handled, data } = copy(view);

    expect(handled).toBe(true);
    const container = document.createElement('div');
    container.innerHTML = data.get('text/html') ?? '';
    const span = container.querySelector(`[data-user-id="${USER_ID}"]`);
    expect(span?.textContent).toBe('Shelby Woods');
    expect(container.textContent).not.toContain(USER_ID);
  });

  test('plain text shows the real name, not the token', () => {
    const view = editorFor(SOURCE);
    select(view, selection);
    const plain = copy(view).data.get('text/plain') ?? '';

    expect(plain).toContain('Shelby Woods');
    expect(plain).not.toContain(USER_ID);
  });

  test('the OK clipboard format keeps the canonical token', () => {
    const view = editorFor(SOURCE);
    select(view, selection);

    expect(copy(view).data.get(OK_INTERNAL_CLIPBOARD_MIME)).toContain(`<@${USER_ID}>`);
  });

  test('pasting the copy into another OK document recreates the mention', () => {
    const view = editorFor(SOURCE);
    select(view, selection);
    const { event } = copy(view);
    const target = editorFor('');

    expect(createHandlePaste({ mdManager: md })(target, event)).toBe(true);
    expect(mentionIds(target.state.doc)).toEqual([USER_ID]);
  });
});

test('a copy without a user mention keeps the native clipboard path', () => {
  const view = editorFor('Plain **prose** only.');
  select(view, (doc) => new AllSelection(doc));

  expect(copy(view).handled).toBe(false);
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
  container.innerHTML = data.get('text/html') ?? '';

  expect(container.querySelector(`[data-user-id="${USER_ID}"]`)?.textContent).toBe('Shelby Woods');
  expect(data.get('text/plain')).toContain('Shelby Woods');
  expect(data.get('text/plain')).not.toContain(USER_ID);
});

function pasteEvent(html: string, plain: string): ClipboardEvent {
  return {
    clipboardData: {
      types: ['text/html', 'text/plain'],
      getData: (type: string) => (type === 'text/html' ? html : type === 'text/plain' ? plain : ''),
    },
    preventDefault: () => {},
  } as unknown as ClipboardEvent;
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
    const comment = new EditorView(document.body.appendChild(document.createElement('div')), {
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
    views.push(comment);
    const { dom } = comment.serializeForClipboard(new AllSelection(comment.state.doc).content());
    const target = editorFor('');
    const hadClipboardEvent = 'ClipboardEvent' in globalThis;
    if (!hadClipboardEvent)
      Object.assign(globalThis, {
        ClipboardEvent: class extends Event {
          readonly clipboardData = null;
        },
      });
    try {
      target.pasteHTML(dom.innerHTML);
    } finally {
      if (!hadClipboardEvent) Reflect.deleteProperty(globalThis, 'ClipboardEvent');
    }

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
    const hadClipboardEvent = 'ClipboardEvent' in globalThis;
    if (!hadClipboardEvent)
      Object.assign(globalThis, {
        ClipboardEvent: class extends Event {
          readonly clipboardData = null;
        },
      });
    try {
      target.pasteHTML(
        `<meta charset='utf-8'><p data-pm-slice="1 1 []"><span data-user-id="${USER_ID}">Shelby Woods</span> nheokod</p>`,
      );
    } finally {
      if (!hadClipboardEvent) Reflect.deleteProperty(globalThis, 'ClipboardEvent');
    }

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

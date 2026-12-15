import {
  findCommentThreadRanges,
  MarkdownManager,
  setCommentThreadMark,
  sharedExtensions,
} from '@inkeep/openknowledge-core';
import { Editor, getSchema } from '@tiptap/core';
import { DOMSerializer } from '@tiptap/pm/model';
import type { EditorView } from '@tiptap/pm/view';
import { beforeAll, describe, expect, test } from 'vitest';

import { OK_INTERNAL_CLIPBOARD_MIME } from './comment-scrub.ts';
import { createClipboardHtmlSerializer, createClipboardTextSerializer } from './serialize.ts';

const THREAD_ID = 'thread-c0ffee';
const PROSE = 'Prose before the anchored phrase and after.';
const ANCHOR = 'anchored phrase';

const md = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);

beforeAll(async () => {
  const { installDomGlobals } = await import('../walk-currency-test-harness.ts');
  installDomGlobals();
});

async function withAnchoredEditor<T>(fn: (view: EditorView) => Promise<T> | T): Promise<T> {
  const { TextSelection } = await import('@tiptap/pm/state');
  const mgr = new MarkdownManager({ extensions: sharedExtensions });
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: sharedExtensions,
    content: mgr.parse(PROSE),
  });
  try {
    const view = editor.view;
    const start = PROSE.indexOf(ANCHOR) + 1;
    view.dispatch(
      view.state.tr.setSelection(
        TextSelection.create(view.state.doc, start, start + ANCHOR.length),
      ),
    );
    const applied = setCommentThreadMark(THREAD_ID)(view.state, view.dispatch);
    expect(applied).toBe(true);
    expect(findCommentThreadRanges(view.state.doc)).toHaveLength(1);
    view.dispatch(
      view.state.tr.setSelection(
        TextSelection.create(view.state.doc, 1, view.state.doc.content.size - 1),
      ),
    );
    return await fn(view);
  } finally {
    editor.destroy();
  }
}

function expectAnchorTextWithoutThreadMetadata(payload: string): void {
  expect(payload).toContain(ANCHOR);
  expect(payload).not.toContain(THREAD_ID);
  expect(payload).not.toContain('threadId');
  expect(payload).not.toContain('thread-id');
  expect(payload).not.toContain('comment-thread');
}

describe('copying commented text keeps the words and drops the thread anchor', () => {
  test('text/plain carries the anchored words with no thread metadata', async () => {
    await withAnchoredEditor((view) => {
      const serialize = createClipboardTextSerializer({ mdManager: md });
      expectAnchorTextWithoutThreadMetadata(serialize(view.state.selection.content(), view));
    });
  });

  test('the clipboard text/html tier carries the words with no thread metadata', async () => {
    await withAnchoredEditor((view) => {
      const handle = createClipboardHtmlSerializer({ mdManager: md });
      handle.setView(view);
      const frag = handle.serializer.serializeFragment(view.state.selection.content().content, {
        document,
      });
      const host = document.createElement('div');
      host.appendChild(frag);
      expectAnchorTextWithoutThreadMetadata(host.innerHTML);
    });
  });

  test('schema HTML export carries the words with no thread metadata', async () => {
    await withAnchoredEditor((view) => {
      const host = document.createElement('div');
      host.appendChild(
        DOMSerializer.fromSchema(view.state.schema).serializeFragment(view.state.doc.content, {
          document,
        }),
      );
      expect(host.innerHTML).toContain(ANCHOR);
      expect(host.innerHTML).not.toContain(THREAD_ID);
      expect(host.innerHTML).not.toContain('thread-id');
      expect(host.innerHTML).not.toContain('threadId');
      expect(host.innerHTML).not.toContain('comment-thread');
    });
  });

  test('the internal OK flavor also omits the anchor so a paste cannot clone it', async () => {
    await withAnchoredEditor(async (view) => {
      const mod = await import('./handle-copy.ts');
      const handler = mod.createCopyCutHandler({ mdManager: md });
      const store = new Map<string, string>();
      const event = {
        clipboardData: {
          getData: (key: string) => store.get(key) ?? '',
          setData: (key: string, value: string) => {
            store.set(key, value);
          },
          clearData: () => store.clear(),
        },
        preventDefault: () => {},
      } as unknown as ClipboardEvent;
      handler(view, event, false);
      const internal = store.get(OK_INTERNAL_CLIPBOARD_MIME) ?? '';
      expect(internal).not.toContain(THREAD_ID);
    });
  });

  test('reparsing the copied markdown produces no thread mark', async () => {
    await withAnchoredEditor((view) => {
      const serialize = createClipboardTextSerializer({ mdManager: md });
      const copied = serialize(view.state.selection.content(), view);
      const reparsed = schema.nodeFromJSON(md.parse(copied));
      expect(findCommentThreadRanges(reparsed)).toEqual([]);
    });
  });
});

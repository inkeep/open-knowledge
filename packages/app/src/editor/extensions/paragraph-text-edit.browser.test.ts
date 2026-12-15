import { Extension } from '@tiptap/core';
import { Decoration } from '@tiptap/pm/view';
import { assert, expect, onTestFinished, test, vi } from 'vitest';
import { mountLightEditor } from '../editor-rig.test-helper';
import { GfmAutolink } from '../gfm-autolink-plugin';
import { createBareHtmlImageDecoration } from './bare-html-image-decoration';
import { BridgeIdPlugin } from './bridge-id-plugin';
import { chunkWrapperDecorationPlugin } from './chunk-wrapper-decoration';
import { markIdentityKey, markIdentityPlugin } from './mark-identity';

function mount(onDeregister?: (id: string) => void) {
  const editor = mountLightEditor({
    content: '<p>First</p><p>Second</p>',
    extensions: [
      BridgeIdPlugin,
      createBareHtmlImageDecoration('notes/today'),
      GfmAutolink.configure({ isActiveEditor: () => true }),
      Extension.create({
        name: 'paragraphDecorations',
        addProseMirrorPlugins() {
          return [
            markIdentityPlugin({ markTypes: ['link'], onDeregister }),
            chunkWrapperDecorationPlugin(),
          ];
        },
      }),
    ],
  });
  const host = editor.view.dom.parentElement;
  onTestFinished(() => {
    editor.destroy();
    host?.remove();
  });
  return editor;
}

test('ordinary typing avoids document scans, replaying the step and rebuilding block decorations', () => {
  const editor = mount();
  const tr = editor.state.tr.insertText('x');
  const scans = vi.spyOn(tr.doc, 'descendants');
  const replay = vi.spyOn(tr.steps[0], 'apply');
  const blocks = vi.spyOn(Decoration, 'node');
  onTestFinished(() => blocks.mockRestore());
  editor.view.dispatch(tr);
  expect(editor.state.doc.textContent).toBe('xFirstSecond');
  expect(editor.view.dom.querySelector('[data-ok-selection-block]')?.textContent).toBe('xFirst');
  expect.soft(scans).not.toHaveBeenCalled();
  expect.soft(replay).not.toHaveBeenCalled();
  expect(
    blocks.mock.calls.filter(([, , attrs]) => 'data-ok-selection-block' in attrs),
  ).toHaveLength(0);
});

test('typing can complete an image tag across an insertion and add the first link', () => {
  const editor = mount();
  const { view } = editor;
  view.dispatch(view.state.tr.insertText('<im src="./test.png">', 1));
  expect(view.dom.querySelector('.ok-bare-html-image-source')).toBeNull();
  view.dispatch(view.state.tr.insertText('g', 4));
  expect(view.dom.querySelector('.ok-bare-html-image-source')?.textContent).toBe(
    '<img src="./test.png">',
  );
  const link = view.state.schema.mark('link', { href: 'https://example.com' });
  const text = view.state.schema.text('example', [link]);
  view.dispatch(view.state.tr.insert(view.state.doc.content.size - 1, text));
  expect(markIdentityKey.getState(view.state)?.byId.size).toBe(1);
});

test('inserting plain text followed by a link in one command registers the first link', () => {
  const editor = mount();
  editor.commands.insertContent('See <a href="https://example.com">example</a>');
  expect(markIdentityKey.getState(editor.state)?.byId.size).toBe(1);
});

test('typing above an existing image keeps the decoration on its source', () => {
  const { view } = mount();
  const tag = '<img src="./test.png">';
  const source = () => view.dom.querySelector('.ok-bare-html-image-source')?.textContent;
  view.dispatch(view.state.tr.insertText(tag, view.state.doc.content.size - 1));
  expect(source()).toBe(tag);
  view.dispatch(view.state.tr.insertText('New ', 1));
  expect(source()).toBe(tag);
});

test('typing above a link moves its range and deleting the last link unregisters it', () => {
  const deregister = vi.fn();
  const { view } = mount(deregister);
  const mark = view.state.schema.mark('link', { href: 'https://example.com' });
  view.dispatch(
    view.state.tr.insert(
      view.state.doc.content.size - 1,
      view.state.schema.text('example', [mark]),
    ),
  );
  const [link] = markIdentityKey.getState(view.state)?.byId.values() ?? [];
  assert(link);
  const prefix = 'New ';
  view.dispatch(view.state.tr.insertText(prefix, 1));
  const moved = markIdentityKey.getState(view.state)?.byId.get(link.id);
  assert(moved);
  expect(moved.from).toBe(link.from + prefix.length);
  expect(view.state.doc.textBetween(moved.from, moved.to)).toBe('example');
  expect(deregister).not.toHaveBeenCalled();

  view.dispatch(view.state.tr.delete(moved.from, moved.to));
  expect(markIdentityKey.getState(view.state)?.byId.size).toBe(0);
  expect(deregister).toHaveBeenCalledExactlyOnceWith(link.id);
});

test('the first space after a typed URL still creates the link', async () => {
  const { view } = mount();
  const url = 'https://example.com';
  for (const letter of url) view.dispatch(view.state.tr.insertText(letter));
  expect(markIdentityKey.getState(view.state)?.byId.size).toBe(0);
  view.dispatch(view.state.tr.insertText(' '));
  await expect.poll(() => view.dom.querySelector('a')?.getAttribute('href')).toBe(url);
});

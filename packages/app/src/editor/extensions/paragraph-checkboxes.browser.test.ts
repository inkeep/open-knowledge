import {
  sharedExtensions as coreExtensions,
  findCommentThreadRanges,
  MarkdownManager,
} from '@inkeep/openknowledge-core';
import { Editor } from '@tiptap/core';
import { assert, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { sharedExtensions } from './shared';

function mount(markdown: string) {
  const element = document.body.appendChild(document.createElement('div'));
  onTestFinished(() => element.remove());
  const editor = new Editor({
    element,
    extensions: sharedExtensions,
    content: new MarkdownManager({ extensions: coreExtensions }).parse(markdown),
  });
  onTestFinished(() => editor.destroy());
  return editor;
}

test('overlapping comments can split a marker without changing its state or range', async () => {
  const editor = mount('[ ] Review\n[x] Ship');
  const tr = editor.state.tr;
  const thread = (threadId: string) => editor.schema.marks.commentThread.create({ threadId });
  tr.addMark(1, 4, thread('whole'));
  tr.addMark(2, 3, thread('middle'));
  tr.addMark(3, 13, thread('across'));
  editor.view.dispatch(tr);
  const ranges = findCommentThreadRanges(editor.state.doc);
  const review = page.getByRole('checkbox', { name: 'Review' });
  const ship = page.getByRole('checkbox', { name: 'Ship' });
  expect(page.getByRole('checkbox').elements()).toHaveLength(2);
  await expect.element(review).not.toBeChecked();
  await expect.element(ship).toBeChecked();
  expect(editor.view.dom.innerText).not.toMatch(/\[[ x]\]/);
  await review.click();
  await ship.click();
  expect(editor.state.doc.textContent).toBe('[x] Review\n[ ] Ship');
  expect(findCommentThreadRanges(editor.state.doc)).toEqual(ranges);
});

test('a comment does not override code or formatting on any marker character', () => {
  const editor = mount('[ ] Review\n`[x]`');
  editor.view.dispatch(
    editor.state.tr
      .addMark(2, 3, editor.schema.marks.strong.create())
      .addMark(1, 13, editor.schema.marks.commentThread.create({ threadId: 'both' })),
  );
  expect(page.getByRole('checkbox').elements()).toHaveLength(0);
});

test('a table marker can be split by a comment on only the opening bracket', async () => {
  const editor = mount('| Done | Item |\n| --- | --- |\n| [ ] | Draft |');
  const tr = editor.state.tr;
  editor.state.doc.descendants((node, pos) => {
    if (node.text === '[ ]')
      tr.addMark(pos, pos + 1, editor.schema.marks.commentThread.create({ threadId: 'bracket' }));
  });
  editor.view.dispatch(tr);
  const ranges = findCommentThreadRanges(editor.state.doc);
  expect(ranges).toHaveLength(1);
  const box = page.getByRole('checkbox');
  await expect.element(box).not.toBeChecked();
  await box.click();
  await expect.element(box).toBeChecked();
  expect(findCommentThreadRanges(editor.state.doc)).toEqual(ranges);
});

test('leaves inline, marked and escaped examples, headings, links and code alone', () => {
  mount(
    [
      'See [x] here',
      '[x]word',
      '[x]**word**',
      '**Note**[ ] example',
      '[ ](https://example.org)',
      '[x][ref]',
      '**[x]** example',
      '`[x]` example',
      '\\[x\\] example',
      '## [ ] Heading',
      '```\n[ ] Code\n```',
      '[ref]: https://example.org',
    ].join('\n\n'),
  );
  expect(page.getByRole('checkbox').elements()).toHaveLength(0);
});

test('keeps shortcut references ahead of checkboxes', () => {
  mount('[ ] Todo\n\n[x] Link\n\n[X]: https://example.org');
  expect(page.getByRole('checkbox').elements()).toHaveLength(0);
  expect(page.getByRole('link').elements()).toHaveLength(1);
});

test('updates markers as text changes and leaves an active marker editable', async () => {
  const editor = mount('Review');
  const boxes = page.getByRole('checkbox');
  editor.commands.insertContentAt(1, '[ ] ');
  await expect.element(boxes).toHaveAccessibleName('Review');
  editor.commands.setTextSelection(2);
  expect(boxes.elements()).toHaveLength(0);
  expect(editor.view.dom.innerText.trim()).toBe('[ ] Review');
  editor.commands.setTextSelection(5);
  await expect.element(boxes).not.toBeChecked();
  editor.commands.insertContentAt(1, 'Note ');
  expect(boxes.elements()).toHaveLength(0);
});

test('a hard break starts another line without duplicating native task items', async () => {
  mount('[ ] First  \n[X] Second\n\n- [ ] Native task');
  expect(page.getByRole('checkbox').elements()).toHaveLength(3);
  await expect.element(page.getByRole('checkbox', { name: 'Second' })).toBeChecked();
});

test('restores the right marker after the caret leaves one of two adjacent lines', async () => {
  const editor = mount('Intro\n[ ] First\n[x] Second');
  editor.commands.setTextSelection(8);
  await expect.element(page.getByRole('checkbox')).toHaveAccessibleName('Second');
  expect(editor.view.dom.innerText).toContain('[ ] First');
  expect(editor.view.dom.innerText).not.toContain('[x]');
  editor.commands.setTextSelection(1);
  const first = page.getByRole('checkbox', { name: 'First' });
  await expect.element(first).not.toBeChecked();
  await first.click();
  expect(editor.state.doc.textContent).toBe('Intro\n[x] First\n[x] Second');
});

test('reads wiki-link names in quotes but leaves quoted table text alone', async () => {
  const editor = mount('> [ ] [[Roadmap]]\n> [x] [[Week|Release]]');
  await expect.element(page.getByRole('checkbox', { name: 'Roadmap' })).not.toBeChecked();
  await expect.element(page.getByRole('checkbox', { name: 'Release' })).toBeChecked();
  editor.commands.setContent(
    '<table><tbody><tr><td><blockquote><p>[ ] Literal</p></blockquote></td></tr></tbody></table>',
  );
  expect(page.getByRole('checkbox').elements()).toHaveLength(0);
});

test('keeps plain markers beside marked whitespace and hard breaks', () => {
  const editor = mount('Intro');
  editor.commands.setContent({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Intro\n', marks: [{ type: 'strong' }] },
          { type: 'text', text: '[ ]' },
          { type: 'text', text: ' First', marks: [{ type: 'strong' }] },
          { type: 'hardBreak', marks: [{ type: 'strong' }] },
          { type: 'text', text: '[x] Second\r[ ] Third' },
        ],
      },
    ],
  });
  expect(
    page
      .getByRole('checkbox')
      .elements()
      .map((box) => box.getAttribute('aria-label')),
  ).toEqual(['First', 'Second', 'Third']);
  expect(editor.view.dom.innerText).not.toContain('[x]');
});

test('a press survives an unrelated edit and a removed control returns focus to the editor', async () => {
  const editor = mount('[ ] Task\n\nText');
  const box = page.getByRole('checkbox').element();
  assert(box instanceof HTMLInputElement);
  box.focus();
  await userEvent.keyboard('[Space>]');
  const last = editor.state.doc.lastChild;
  assert(last);
  const end = editor.state.doc.content.size;
  editor.view.dispatch(
    editor.state.tr.replaceWith(
      end - last.nodeSize,
      end,
      last.type.create(null, editor.schema.text('Changed')),
    ),
  );
  await userEvent.keyboard('[/Space]');
  expect(editor.state.doc.textContent).toBe('[x] TaskChanged');
  expect(document.activeElement).toBe(box);
  await userEvent.keyboard('[Space>]');
  editor.view.dispatch(editor.state.tr.delete(1, 4));
  await expect.poll(() => editor.view.hasFocus()).toBe(true);
  const repeat = new KeyboardEvent('keydown', { key: ' ', repeat: true, cancelable: true });
  editor.view.dom.dispatchEvent(repeat);
  expect(repeat.defaultPrevented).toBe(true);
  await userEvent.keyboard('[/Space]');
});

test('a press follows a shift but not a replacement at the same position', async () => {
  const editor = mount('Top\n\n[ ] Draft');
  const box = page.getByRole('checkbox').element();
  assert(box instanceof HTMLInputElement);
  box.focus();
  await userEvent.keyboard('[Space>]');
  editor.view.dispatch(editor.state.tr.insertText('New ', 1));
  await userEvent.keyboard('[/Space]');
  expect(editor.state.doc.textContent).toBe('New Top[x] Draft');
  await userEvent.keyboard('[Space>]');
  const end = editor.state.doc.content.size - 1;
  editor.view.dispatch(editor.state.tr.insertText('Review', end - 5, end));
  await userEvent.keyboard('[/Space]');
  expect(editor.state.doc.textContent).toBe('New Top[x] Review');
  expect(box.checked).toBe(true);
});

test('focus stays on a surviving line when a preceding marker disappears', async () => {
  const editor = mount('[ ] First  \n[ ] Second');
  const second = page.getByRole('checkbox', { name: 'Second' });
  const input = second.element();
  assert(input instanceof HTMLInputElement);
  input.focus();
  editor.view.dispatch(editor.state.tr.insertText('abc', 1, 4));
  await expect.element(second).toHaveFocus();
  await userEvent.keyboard('[Space]');
  expect(editor.state.doc.textContent).toBe('abc First[x] Second');
});

test('an inner table keeps its whole-cell checkbox', async () => {
  const editor = mount('Outer');
  editor.commands.setContent(
    '<table><tbody><tr><td><table><tbody><tr><td><p>[ ]</p></td><td>Inner</td></tr></tbody></table></td></tr></tbody></table>',
  );
  await expect.element(page.getByRole('checkbox', { name: 'Inner' })).not.toBeChecked();
});

import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import { Editor } from '@tiptap/core';
import { assert, expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { createEditorClipboard } from '../clipboard/editor-clipboard';
import { sharedExtensions } from './shared';

const shortTable = new MarkdownManager({ extensions: coreExtensions }).parse(
  '| One | Two | Three |\n| --- | --- | --- |\n| Full | Tail | |\n| Short | Last |',
);

function mountTable(content: string | typeof shortTable = shortTable) {
  const frame = document.body.appendChild(document.createElement('div'));
  frame.className = 'tiptap-editor';
  onTestFinished(() => frame.remove());
  const clipboard = createEditorClipboard({});
  const editor = new Editor({
    element: frame.appendChild(document.createElement('div')),
    extensions: sharedExtensions,
    editorProps: clipboard.editorProps,
    content,
  });
  onTestFinished(() => editor.destroy());
  clipboard.attach(editor.view);
  return editor;
}

test('reveals Add column at the last authored cell of a short row', async () => {
  mountTable();
  const button = page.getByRole('button', { name: 'Add column' });
  await page.getByRole('cell', { name: 'Short', exact: true }).hover();
  await expect.element(button).toHaveStyle({ color: 'transparent' });
  await page.getByRole('cell', { name: 'Last', exact: true }).hover();
  await expect.element(button).not.toHaveStyle({ color: 'transparent' });
});

test('copies authored cells including explicit empty cells from a short table', () => {
  const editor = mountTable();
  editor.commands.selectAll();
  const payload = editor.view.serializeForClipboard(editor.state.selection.content());
  const table = payload.dom.querySelector('table');
  assert(table);
  expect(
    Array.from(table.rows, (row) => Array.from(row.cells, (cell) => cell.textContent)),
  ).toEqual([
    ['One', 'Two', 'Three'],
    ['Full', 'Tail', ''],
    ['Short', 'Last'],
  ]);
});

test('keeps fully occupied spanning rows within the header tracks', () => {
  const editor = mountTable(
    '<table><tbody><tr><th colspan="2">Two tracks</th><th>Third</th></tr>' +
      '<tr><td rowspan="2">Shared</td><td colspan="2">Wide</td></tr>' +
      '<tr><td>Middle</td><td>End</td></tr></tbody></table>',
  );
  const table = editor.view.dom.querySelector('table');
  assert(table);
  const [header, upper, lower] = Array.from(table.rows);
  const [pair, third] = Array.from(header.cells);
  const [shared, wide] = Array.from(upper.cells);
  const [, end] = Array.from(lower.cells);
  expect([pair.colSpan, shared.rowSpan, wide.colSpan]).toEqual([2, 2, 2]);
  const edge = third.getBoundingClientRect().right;
  expect(wide.getBoundingClientRect().right).toBe(edge);
  expect(end.getBoundingClientRect().right).toBe(edge);
  expect(shared.getBoundingClientRect().bottom).toBe(lower.getBoundingClientRect().bottom);
  expect(edge - pair.getBoundingClientRect().left).toBeGreaterThan(0);
  expect(table.getBoundingClientRect().right - edge).toBeLessThanOrEqual(1);
});

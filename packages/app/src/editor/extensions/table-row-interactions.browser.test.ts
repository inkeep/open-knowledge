import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import { Editor } from '@tiptap/core';
import { assert, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { dynamicActivate } from '@/lib/activate-locale';
import { printPageContent } from '@/lib/print-page';
import { createEditorClipboard } from '../clipboard/editor-clipboard';
import { tableWithMovedColumn } from '../table-controls/useTableDragReorder';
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

test('only decorates plain body markers and tracks changes to edit access', () => {
  const editor = mountTable(
    new MarkdownManager({ extensions: coreExtensions }).parse(
      '| [ ] | Item |\n| --- | --- |\n| [ ] | Review |\n| `[x]` | [ ] text |\n| **[x]** | [x](https://example.org) |\n| \\[x\\] | &#91;x&#93; |',
    ),
  );
  const boxes = page.getByRole('checkbox');
  expect(boxes.elements()).toHaveLength(1);
  const checkbox = page.getByRole('checkbox', { name: 'Review' });
  const marker = editor.view.dom.querySelector<HTMLElement>('td p');
  assert(marker);
  expect(marker.innerText).toBe('');
  editor.setEditable(false);
  expect(checkbox.element()).toBeDisabled();
  editor.setEditable(true);
  expect(checkbox.element()).toBeEnabled();
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'tableCell' && node.textContent === '[ ]') {
      editor.commands.setTextSelection(pos + 2);
    }
  });
  expect(boxes.elements()).toHaveLength(0);
  expect(marker.innerText).toBe('[ ]');
  editor.commands.insertContent('Before ');
  expect(editor.state.doc.textContent).toContain('Before [ ]');
  editor.commands.deleteRange({
    from: editor.state.selection.from - 'Before '.length,
    to: editor.state.selection.from,
  });
  editor.commands.setTextSelection(1);
  expect(boxes.elements()).toHaveLength(1);
  expect(marker.innerText).toBe('');
});

test('keeps focus as another edit changes a checkbox label and state', async () => {
  const editor = mountTable(
    new MarkdownManager({ extensions: coreExtensions }).parse(
      '| Item | Gate |\n| --- | --- |\n| Review | [ ] |',
    ),
  );
  const box = page.getByRole('checkbox');
  const input = box.element();
  assert(input instanceof HTMLInputElement);
  input.focus();
  const tr = editor.state.tr;
  editor.state.doc.descendants((node, pos) => {
    if (node.text === '[ ]') tr.insertText('x', tr.mapping.map(pos + 1), tr.mapping.map(pos + 2));
    if (node.text === 'Review') tr.insertText('Publish', pos, pos + node.nodeSize);
  });
  editor.view.dispatch(tr);
  await expect.element(box).toHaveAccessibleName('Gate: Publish');
  await expect.element(box).toBeChecked();
  await expect.element(box).toHaveFocus();
  await userEvent.keyboard('[Space]');
  expect(editor.state.doc.textContent).toBe('ItemGatePublish[ ]');
});

test('updates the name of an existing checkbox when the language changes', async () => {
  const editor = mountTable(
    new MarkdownManager({ extensions: coreExtensions }).parse(
      '| Gate | Item |\n| --- | --- |\n| [ ] | Review |',
    ),
  );
  const box = page.getByRole('checkbox');
  await expect.element(box).toHaveAccessibleName('Gate: Review');
  onTestFinished(() => dynamicActivate('en'));
  await dynamicActivate('zh-Hans');
  await expect.element(box).toHaveAccessibleName('Gate：Review');
  expect(editor.state.doc.textContent).toBe('GateItem[ ]Review');
});

test('a Space press cannot cross a column reorder', async () => {
  const editor = mountTable(
    new MarkdownManager({ extensions: coreExtensions }).parse(
      '| Done | Verified | Item |\n| --- | --- | --- |\n| [ ] | [ ] | Publish |',
    ),
  );
  const input = page.getByRole('checkbox', { name: 'Done: Publish' }).element();
  assert(input instanceof HTMLInputElement);
  input.focus();
  const table = editor.state.doc.firstChild;
  assert(table);
  await userEvent.keyboard('[Space>]');
  const moved = tableWithMovedColumn(table, 0, 2);
  editor.view.dispatch(editor.state.tr.replaceWith(0, table.nodeSize, moved));
  await userEvent.keyboard('[/Space]');
  expect(editor.state.doc.firstChild?.eq(moved)).toBe(true);
  const verified = page.getByRole('checkbox', { name: 'Verified: Publish' });
  await expect.element(verified).not.toBeChecked();
  await expect.element(verified).toHaveFocus();
  await userEvent.keyboard('[Space]');
  await expect.element(verified).toBeChecked();
});

test('includes the column and task in each name and never formats a toggle', async () => {
  const editor = mountTable(
    new MarkdownManager({ extensions: coreExtensions }).parse(
      'Text\n\n| Done | Verified | Item |\n| --- | --- | --- |\n| [ ] | [x] | Publish |',
    ),
  );
  editor.commands.setTextSelection(2);
  editor.commands.setMark('strong');
  expect(editor.state.storedMarks?.map((mark) => mark.type.name)).toEqual(['strong']);
  const done = page.getByRole('checkbox', { name: 'Done: Publish' });
  await done.click();
  await expect.element(done).toBeChecked();
  await expect.element(page.getByRole('checkbox', { name: 'Verified: Publish' })).toBeChecked();
  expect(editor.view.dom.querySelector('td strong')).toBeNull();
});

test('keeps both markers visible in the PDF print frame', async () => {
  const editor = mountTable(
    new MarkdownManager({ extensions: coreExtensions }).parse(
      '| Gate |\n| --- |\n| [ ] |\n| [X] |',
    ),
  );
  const printed: string[] = [];
  const frames = new MutationObserver(() => {
    const frame = document.querySelector<HTMLIFrameElement>('iframe[data-ok-print-frame]');
    const output = frame?.contentDocument;
    if (frame?.contentWindow && output) {
      frame.contentWindow.print = () => {
        for (const cell of output.querySelectorAll('td')) printed.push(cell.innerText.trim());
      };
    }
  });
  frames.observe(document.body, { childList: true });
  onTestFinished(() => {
    frames.disconnect();
    document.querySelector('iframe[data-ok-print-frame]')?.remove();
  });
  await printPageContent(editor.view.dom, 'Checklist', () => null);
  expect(printed).toEqual(['[ ]', '[X]']);
});

test('does not offer a toggle that would turn into a shortcut link on reload', async () => {
  mountTable(
    new MarkdownManager({ extensions: coreExtensions }).parse(
      '| Gate | Item |\n| --- | --- |\n| [ ] | Review |\n| [x] | Build |\n\n[X]: https://example.org',
    ),
  );
  expect(page.getByRole('checkbox').elements()).toHaveLength(0);
  await expect.element(page.getByRole('link')).toHaveAttribute('href', 'https://example.org');
  await expect.element(page.getByText('[ ]', { exact: true })).toBeVisible();
});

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

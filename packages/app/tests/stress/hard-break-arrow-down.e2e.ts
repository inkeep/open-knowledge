import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import {
  type ApiHelpers,
  expect,
  placeCaretAtEndOfText,
  test,
  waitForActiveProviderSynced,
} from './_helpers';

const EDITOR = '.ProseMirror:not(.composer-prosemirror)';

const CELL_LINES = ['Cell alpha.', '', 'Cell gamma.', '', 'Cell done.'];
const PARAGRAPH_LINES = ['Para alpha.', '', 'Para gamma.', '', 'Para done.'];

const MARKDOWN = `${PARAGRAPH_LINES.join('\\\n')}

column stays\\
\\
The next text line is long.

single\\
Another longer text line.

Ends in a tag #topic\\
Line after the tag is longer.

| Topic | Decision | Owner |
| - | - | - |
| Short row | Keep as is. | Alex |
| Naming consistency | ${CELL_LINES.join('<br>')} | Alex |
| Leading break | <br>After the leading break. | Alex |
| Last row | Nothing to do. | Alex |

Trailing paragraph after the table.
`;

interface Caret {
  line: number;
  lineTextBeforeCaret: string;
  blockText: string;
  collapsed: boolean;
  nodeBefore: string | null;
  x: number;
}

const COLUMN_TOLERANCE_PX = 8;

async function caret(page: Page): Promise<Caret> {
  return page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('window.__activeEditor not set');
    const { $head, head, empty } = editor.view.state.selection;
    let line = 0;
    let lineStart = 0;
    $head.parent.forEach((child, offset) => {
      if (child.type.name !== 'hardBreak' || offset >= $head.parentOffset) return;
      line++;
      lineStart = offset + child.nodeSize;
    });
    return {
      line,
      lineTextBeforeCaret: $head.parent.textBetween(lineStart, $head.parentOffset),
      blockText: $head.parent.textContent,
      collapsed: empty,
      nodeBefore: $head.nodeBefore?.type.name ?? null,
      x: editor.view.coordsAtPos(head).left,
    };
  });
}

async function pressAndExpect(
  page: Page,
  key: 'ArrowDown' | 'Shift+ArrowDown' | 'ArrowRight',
  expected: Partial<Caret>,
): Promise<Caret> {
  await page.keyboard.press(key);
  await expect.poll(() => caret(page)).toMatchObject(expected);
  return caret(page);
}

function expectSameColumn(actual: Caret, start: Caret): void {
  expect(Math.abs(actual.x - start.x)).toBeLessThan(COLUMN_TOLERANCE_PX);
}

async function openDoc(page: Page, api: ApiHelpers): Promise<void> {
  const documentPath = `hard-break-arrow-down-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: MARKDOWN }]);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator(EDITOR)).toContainText('Naming consistency');
}

for (const { block, lines } of [
  { block: 'a table cell', lines: CELL_LINES },
  { block: 'a paragraph', lines: PARAGRAPH_LINES },
]) {
  test(`ArrowDown moves one line at a time over blank lines in ${block}`, async ({ page, api }) => {
    const blockText = lines.join('');
    await openDoc(page, api);
    await placeCaretAtEndOfText(page, lines[0]);

    for (const line of [1, 2, 3, 4]) {
      await pressAndExpect(page, 'ArrowDown', { line, blockText, collapsed: true });
    }
  });
}

test('Shift+ArrowDown extends the selection one line at a time over blank lines', async ({
  page,
  api,
}) => {
  await openDoc(page, api);
  await placeCaretAtEndOfText(page, 'Para alpha.');

  for (const line of [1, 2, 3]) {
    await pressAndExpect(page, 'Shift+ArrowDown', { line, collapsed: false });
  }
  const selected = await page.evaluate(() => {
    const state = window.__activeEditor?.view.state;
    if (!state) throw new Error('window.__activeEditor not set');
    return state.doc.textBetween(state.selection.from, state.selection.to, '', '\n');
  });
  expect(selected).toBe('\n\nPara gamma.\n');
});

test('ArrowDown keeps its column on the text line after a blank line', async ({ page, api }) => {
  await openDoc(page, api);
  await placeCaretAtEndOfText(page, 'column');
  const start = await caret(page);

  await pressAndExpect(page, 'ArrowDown', { line: 1, lineTextBeforeCaret: '' });
  expectSameColumn(await pressAndExpect(page, 'ArrowDown', { line: 2, collapsed: true }), start);
});

test('Shift+ArrowDown keeps its column on the text line after a blank line', async ({
  page,
  api,
}) => {
  await openDoc(page, api);
  await placeCaretAtEndOfText(page, 'column');
  const start = await caret(page);

  await pressAndExpect(page, 'Shift+ArrowDown', { line: 1 });
  expectSameColumn(await pressAndExpect(page, 'Shift+ArrowDown', { line: 2 }), start);
});

test('ArrowDown takes its column from the caret after a jump made without a key', async ({
  page,
  api,
}) => {
  await openDoc(page, api);
  await placeCaretAtEndOfText(page, 'The next text line is long.');
  await pressAndExpect(page, 'ArrowDown', { blockText: 'singleAnother longer text line.' });

  await placeCaretAtEndOfText(page, 'column');
  const start = await caret(page);
  await pressAndExpect(page, 'ArrowDown', { line: 1 });
  expectSameColumn(await pressAndExpect(page, 'ArrowDown', { line: 2, collapsed: true }), start);
});

test('ArrowDown takes its column from the caret after a press that moved nothing', async ({
  page,
  api,
}) => {
  const lastLine = 'Trailing paragraph after the table.';
  await openDoc(page, api);
  await placeCaretAtEndOfText(page, lastLine);
  const unmoved = await caret(page);
  await pressAndExpect(page, 'ArrowDown', unmoved);

  await placeCaretAtEndOfText(page, 'column');
  const start = await caret(page);
  await pressAndExpect(page, 'ArrowDown', { line: 1 });
  expectSameColumn(await pressAndExpect(page, 'ArrowDown', { line: 2, collapsed: true }), start);
});

test('ArrowDown keeps its column over a single line break between text', async ({ page, api }) => {
  await openDoc(page, api);
  await placeCaretAtEndOfText(page, 'single');
  const start = await caret(page);

  expectSameColumn(await pressAndExpect(page, 'ArrowDown', { line: 1, collapsed: true }), start);
});

test('ArrowDown moves to the next line from the end of a line that ends in a tag', async ({
  page,
  api,
}) => {
  const blockText = 'Ends in a tag Line after the tag is longer.';
  await openDoc(page, api);
  await placeCaretAtEndOfText(page, 'Ends in a tag ');
  await pressAndExpect(page, 'ArrowRight', { nodeBefore: 'tag', collapsed: false });
  const afterTag = await pressAndExpect(page, 'ArrowRight', { nodeBefore: 'tag', collapsed: true });

  const below = await pressAndExpect(page, 'ArrowDown', { line: 1, blockText, collapsed: true });
  expectSameColumn(below, afterTag);
});

test('ArrowDown moves to the text below a line break that starts a table cell', async ({
  page,
  api,
}) => {
  const blockText = 'After the leading break.';
  await openDoc(page, api);
  await placeCaretAtEndOfText(page, 'Leading break');
  await pressAndExpect(page, 'ArrowRight', { line: 0, lineTextBeforeCaret: '', blockText });

  await pressAndExpect(page, 'ArrowDown', { line: 1, blockText, collapsed: true });
});

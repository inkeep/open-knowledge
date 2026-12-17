import { randomUUID } from 'node:crypto';
import { commentMentionToken } from '@inkeep/openknowledge-core/comments-api';
import type { Page } from '@playwright/test';
import {
  type ApiHelpers,
  expect,
  placeCaretAtEndOfText,
  test,
  waitForActiveEditor,
  waitForActiveProviderSynced,
} from './_helpers';

const EDITOR = '.ProseMirror:not(.composer-prosemirror)';
const TALL_CELL = ['Tall', 'cell', 'with', 'five', 'lines'].join('<br>');

const person = {
  userId: `usr_${randomUUID().replaceAll('-', '').slice(0, 12)}`,
  displayName: 'Alex Example',
  email: null,
};

const MARKDOWN = `Paragraph before the table.

| Pattern | Decision | Owner |
| - | - | - |
| First ${TALL_CELL} | Middle of first | End of first |
| Second ${TALL_CELL} | Middle of second | <@${person.userId}> |
| Third ${TALL_CELL} |  | End of third |
| Last ${TALL_CELL} | Middle of last | End of last |

Paragraph after the table.
`;

interface CaretCell {
  row: number;
  column: number;
  atEndOfCellText: boolean;
  collapsed: boolean;
}

async function caretCell(page: Page): Promise<CaretCell> {
  return page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('window.__activeEditor not set');
    const { $head, empty } = editor.view.state.selection;
    let row = -1;
    let column = -1;
    let atEndOfCellText = false;
    let atEndOfAncestor =
      $head.parent.isTextblock && $head.parentOffset === $head.parent.content.size;
    for (let depth = $head.depth; depth > 0; depth--) {
      const name = $head.node(depth).type.name;
      if (name === 'tableCell' || name === 'tableHeader') {
        column = $head.index(depth - 1);
        atEndOfCellText = atEndOfAncestor;
      }
      if (name === 'tableRow') row = $head.index(depth - 1);
      atEndOfAncestor &&= $head.index(depth - 1) === $head.node(depth - 1).childCount - 1;
    }
    return { row, column, atEndOfCellText, collapsed: empty };
  });
}

function cellAt(page: Page, row: number, column: number) {
  return page.locator(`${EDITOR} table tr`).nth(row).locator('td, th').nth(column);
}

async function openDoc(page: Page, api: ApiHelpers): Promise<void> {
  const documentPath = `table-cell-click-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: MARKDOWN }]);
  await page.route('**/comments/mention-candidates', (route) =>
    route.fulfill({
      json: {
        candidates: [{ ...person, mentionToken: commentMentionToken(person.userId) }],
        people: [{ userId: person.userId, displayName: person.displayName, removed: false }],
      },
    }),
  );
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await waitForActiveEditor(page, documentPath);
  await expect(cellAt(page, 4, 2)).toHaveText('End of last');
}

async function clickBelowCellContent(page: Page, row: number, column: number): Promise<void> {
  const cell = cellAt(page, row, column);
  const gap = 12;
  const { blankHeight, position } = await cell.evaluate((element, gap) => {
    const content = element.lastElementChild;
    if (!content) throw new Error('table cell content is not rendered');
    const cellBox = element.getBoundingClientRect();
    const contentBottom = content.getBoundingClientRect().bottom;
    return {
      blankHeight: cellBox.bottom - contentBottom,
      position: {
        x: cellBox.width / 2 - element.clientLeft,
        y: contentBottom - cellBox.top - element.clientTop + gap,
      },
    };
  }, gap);
  expect(blankHeight).toBeGreaterThan(2 * gap);
  await cell.click({ position });
}

for (const { name, row, column, holdsMention } of [
  { name: 'the last cell of a row', row: 1, column: 2 },
  { name: 'a middle cell', row: 1, column: 1 },
  { name: 'the last cell of the last row', row: 4, column: 2 },
  { name: 'an empty cell', row: 3, column: 1 },
  { name: 'a cell that holds only a mention', row: 2, column: 2, holdsMention: true },
]) {
  test(`a click below the content of ${name} puts the caret at the end of that cell`, async ({
    page,
    api,
  }) => {
    await openDoc(page, api);
    if (holdsMention) {
      await expect(cellAt(page, row, column).locator('[data-user-mention]')).toHaveText(
        person.displayName,
      );
    }

    await clickBelowCellContent(page, row, column);

    await expect
      .poll(() => caretCell(page))
      .toEqual({ row, column, atEndOfCellText: true, collapsed: true });
  });
}

test('a click below a list that ends a cell puts the caret at the end of the last list item', async ({
  page,
  api,
}) => {
  await openDoc(page, api);
  await placeCaretAtEndOfText(page, 'End of first');
  const wrapped = await page.evaluate(() =>
    window.__activeEditor?.chain().focus().toggleBulletList().run(),
  );
  expect(wrapped).toBe(true);
  await expect(cellAt(page, 1, 2).locator('ul > li')).toHaveText('End of first');
  await placeCaretAtEndOfText(page, 'Paragraph before the table.');

  await clickBelowCellContent(page, 1, 2);

  await expect
    .poll(() => caretCell(page))
    .toEqual({ row: 1, column: 2, atEndOfCellText: true, collapsed: true });
});

for (const { name, row, column, textAfterTyping } of [
  { name: 'a cell with text', row: 1, column: 2, textAfterTyping: 'End of first typed' },
  { name: 'an empty cell', row: 3, column: 1, textAfterTyping: 'typed' },
]) {
  test(`text typed after a click below the content of ${name} lands in that cell`, async ({
    page,
    api,
  }) => {
    await openDoc(page, api);

    await clickBelowCellContent(page, row, column);
    await page.keyboard.insertText(' typed');

    await expect(cellAt(page, row, column)).toHaveText(textAfterTyping);
  });
}

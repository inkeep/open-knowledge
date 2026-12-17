import { randomUUID } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import {
  type ApiHelpers,
  afterEditorFocusSync,
  expect,
  test,
  waitForActiveEditor,
  waitForActiveProviderSynced,
} from './_helpers';

const TARGET_LINE = 'A line in the other pane with several words to click inside.';

function editorForDoc(page: Page, documentPath: string): Locator {
  return page.locator(
    `[data-editor-activity-mount][data-doc-name="${documentPath}"] .ProseMirror:not(.composer-prosemirror)`,
  );
}

async function openDocFromSidebar(page: Page, documentPath: string): Promise<void> {
  await page
    .locator('[data-slot="sidebar-container"]')
    .getByRole('treeitem', { name: documentPath, exact: true })
    .click();
  await waitForActiveProviderSynced(page);
}

async function openSplitPanes(page: Page, api: ApiHelpers) {
  const suffix = randomUUID().slice(0, 8);
  const left = `press-left-${suffix}.md`;
  const right = `press-right-${suffix}.md`;
  await api.seedDocs([
    { name: left, markdown: 'The left pane paragraph.\n' },
    {
      name: right,
      markdown: `> [!note] Callout title\n> Callout body text.\n\n${TARGET_LINE}\n`,
    },
  ]);
  await page.setViewportSize({ width: 1800, height: 900 });
  await page.goto(`/#/${left}`);
  await waitForActiveEditor(page, left);
  await page
    .locator('[data-editor-pane-focused] [data-editor-pane-tabs]')
    .getByTestId('editor-new-tab-button')
    .click();
  await openDocFromSidebar(page, right);
  const rightTab = page.locator(
    `[data-editor-pane-focused] [data-editor-tab-sortable][data-editor-tab-id="${right}"]`,
  );
  await rightTab.focus();
  await rightTab.press('Shift+F10');
  await page.getByTestId('editor-tab-context-split-right').click();
  await expect(editorForDoc(page, left)).toBeVisible();
  await expect(editorForDoc(page, right)).toBeVisible();
  return { left, right };
}

async function activateLeftPane(page: Page, left: string) {
  await editorForDoc(page, left).getByText('The left pane paragraph.').click();
  await afterEditorFocusSync(page);
  await waitForActiveEditor(page, left);
}

async function pointBeforeCharacter(editor: Locator, line: string, offset: number) {
  return editor.evaluate(
    (dom, { line, offset }) => {
      const paragraph = Array.from(dom.querySelectorAll('p')).find(
        (element) => element.textContent === line,
      );
      const text = paragraph?.firstChild;
      if (!text) throw new Error(`paragraph "${line}" not found`);
      const range = document.createRange();
      range.setStart(text, offset);
      range.setEnd(text, offset + 1);
      const rect = range.getBoundingClientRect();
      return { x: rect.left + 1, y: rect.top + rect.height / 2 };
    },
    { line, offset },
  );
}

async function activeSelection(page: Page) {
  return page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('window.__activeEditor not set');
    const { selection } = editor.state;
    return {
      empty: selection.empty,
      from: selection.from,
      to: selection.to,
      parentText: selection.$from.parent.textContent,
      parentOffset: selection.$from.parentOffset,
    };
  });
}

test('clicking inside a line of an inactive pane puts the caret where the click landed', async ({
  page,
  api,
}) => {
  const { left, right } = await openSplitPanes(page, api);
  await activateLeftPane(page, left);
  const offset = TARGET_LINE.indexOf('several');
  const point = await pointBeforeCharacter(editorForDoc(page, right), TARGET_LINE, offset);

  await page.mouse.click(point.x, point.y);

  await waitForActiveEditor(page, right);
  await expect
    .poll(() => activeSelection(page))
    .toMatchObject({
      empty: true,
      parentText: TARGET_LINE,
      parentOffset: offset,
    });
});

test('pressing the callout icon in an inactive pane keeps that pane selection', async ({
  page,
  api,
}) => {
  const { left, right } = await openSplitPanes(page, api);
  const rightEditor = editorForDoc(page, right);
  const offset = TARGET_LINE.indexOf('words');
  const caret = await pointBeforeCharacter(rightEditor, TARGET_LINE, offset);
  await page.mouse.click(caret.x, caret.y);
  await waitForActiveEditor(page, right);
  await expect.poll(() => activeSelection(page)).toMatchObject({ parentOffset: offset });
  const before = await activeSelection(page);
  await activateLeftPane(page, left);

  await rightEditor.locator('.callout-icon').first().click();

  await waitForActiveEditor(page, right);
  expect(await activeSelection(page)).toEqual(before);
});

import type { Page } from '@playwright/test';
import {
  expect,
  placeCaretAtEndOfText,
  test,
  waitForActiveEditor,
  waitForActiveProviderSynced,
} from './_helpers';

const MARKDOWN =
  'Before the table.\n\n| Head one | Head two |\n| - | - |\n| cell one | cell two |\n';
const UNKNOWN_COMPONENT = '<UnknownWidget>\n\nnote\n\n</UnknownWidget>';

async function openPage(page: Page, documentPath: string) {
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await waitForActiveEditor(page, documentPath);
}

async function pasteText(page: Page, text: string) {
  await page.evaluate((content) => {
    const editor = document.querySelector('.ProseMirror:not(.composer-prosemirror)');
    if (!editor) throw new Error('ProseMirror editor not found');
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', content);
    editor.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
    );
  }, text);
}

async function pageState(page: Page) {
  return page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('window.__activeEditor not set');
    const sourceBlocks: string[] = [];
    editor.state.doc.descendants((node) => {
      if (node.type.name === 'rawMdxFallback') sourceBlocks.push(node.textContent);
    });
    return {
      json: JSON.stringify(editor.state.doc.toJSON()),
      sourceBlocks,
      source: window.__activeProvider?.document.getText('source').toString(),
    };
  });
}

test('a table cell refuses a pasted unknown component and keeps the page as it was', async ({
  page,
  api,
}) => {
  const documentPath = 'unknown-component-cell-paste';
  await api.seedDocs([{ name: documentPath, markdown: MARKDOWN }]);
  await openPage(page, documentPath);
  await placeCaretAtEndOfText(page, 'cell one');
  const before = await pageState(page);

  await pasteText(page, UNKNOWN_COMPONENT);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );

  expect(await pageState(page)).toEqual(before);
});

test('the same unknown component pasted outside a table arrives as one source block', async ({
  page,
  api,
}) => {
  const documentPath = 'unknown-component-paragraph-paste';
  await api.seedDocs([{ name: documentPath, markdown: MARKDOWN }]);
  await openPage(page, documentPath);
  await placeCaretAtEndOfText(page, 'Before the table.');

  await pasteText(page, UNKNOWN_COMPONENT);

  await expect.poll(async () => (await pageState(page)).sourceBlocks).toEqual([UNKNOWN_COMPONENT]);
  await expect.poll(async () => (await pageState(page)).source).toContain(UNKNOWN_COMPONENT);
});

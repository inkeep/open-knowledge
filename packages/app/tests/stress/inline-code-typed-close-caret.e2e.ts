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
const FIRST_LINE = 'Start here:';
const CODE = `${EDITOR} p code`;

const nextFrame = (page: Page): Promise<void> =>
  page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0))),
  );

function caretDistancePastCode(page: Page): Promise<number | null> {
  return page.evaluate((codeSelector) => {
    const selection = document.getSelection();
    const code = document.querySelector(codeSelector);
    if (!selection?.isCollapsed || !selection.anchorNode || !code) return null;
    const { anchorNode, anchorOffset } = selection;
    const codeRight = code.getBoundingClientRect().right;
    if (!(anchorNode instanceof Element)) {
      return selection.getRangeAt(0).getBoundingClientRect().left - codeRight;
    }
    const before = anchorNode.childNodes[anchorOffset - 1];
    if (!(before instanceof Element) || before.contains(code)) return null;
    return before.getBoundingClientRect().right - codeRight;
  }, CODE);
}

async function typeInlineCode(page: Page, api: ApiHelpers) {
  const documentPath = `inline-code-caret-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: `${FIRST_LINE}\n` }]);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator(EDITOR)).toContainText(FIRST_LINE);
  await placeCaretAtEndOfText(page, FIRST_LINE);
  await page.keyboard.press('Enter');
  await nextFrame(page);
  await page.keyboard.type('`da`');
  await expect(page.locator(CODE)).toHaveText('da');
}

test.describe('the caret after a typed closing backtick', () => {
  test('sits after the inline code, where the next typed text lands', async ({ page, api }) => {
    await typeInlineCode(page, api);

    await expect.poll(() => caretDistancePastCode(page)).toBeGreaterThanOrEqual(0);

    await page.keyboard.type('d');
    await expect(page.locator(CODE)).toHaveText('da');
    await expect(page.locator(`${EDITOR} p`).nth(1)).toHaveText('dad');
  });

  test('moves into the code with one ArrowLeft', async ({ page, api }) => {
    await typeInlineCode(page, api);

    await page.keyboard.press('ArrowLeft');
    await page.keyboard.type('X');
    await expect(page.locator(CODE)).toHaveText('dXa');
  });

  test('sits inside the code after the caret returns to its end', async ({ page, api }) => {
    await typeInlineCode(page, api);

    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowRight');
    await expect.poll(() => caretDistancePastCode(page)).toBeLessThan(0);

    await page.keyboard.type('X');
    await expect(page.locator(CODE)).toHaveText('daX');
  });
});

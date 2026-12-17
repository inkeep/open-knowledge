import { randomUUID } from 'node:crypto';
import type { Locator } from '@playwright/test';
import {
  expect,
  landingMarkCount,
  readEditorCaretLine,
  readSourceCaretHead,
  test,
  toggleMode,
  waitForActiveProviderSynced,
  waitForLandingSettled,
} from './_helpers';

const rows = Array.from(
  { length: 120 },
  (_, index) => `Row ${String(index + 1).padStart(3, '0')} — synthetic keyboard sample.`,
);
const markdown = rows.map((row) => `- ${row}`).join('\n');
const documentStartKey = process.platform === 'darwin' ? 'Meta+ArrowUp' : 'Control+Home';
const documentEndKey = process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End';

async function caretOverflow(editor: Locator): Promise<number> {
  return editor.evaluate((element) => {
    const selection = document.getSelection();
    const scrollport = element.closest('[data-testid="editor-scroll-container"]');
    if (
      !selection?.isCollapsed ||
      selection.rangeCount !== 1 ||
      !element.contains(selection.focusNode) ||
      !scrollport
    ) {
      throw new Error('Expected a collapsed DOM selection in the active document editor');
    }
    const caret = selection.getRangeAt(0).getBoundingClientRect();
    const viewport = scrollport.getBoundingClientRect();
    if (caret.height <= 0 || viewport.height <= 0) {
      throw new Error('Expected a laid-out caret and document viewport');
    }
    return Math.max(
      0,
      Math.max(0, viewport.top) - caret.top,
      caret.bottom - Math.min(window.innerHeight, viewport.bottom),
    );
  });
}

test.use({ locale: 'en-US', viewport: { width: 1280, height: 800 } });

const cases = [
  {
    name: 'Visual editor',
    mode: 'visual',
    editor: '.ProseMirror:not(.composer-prosemirror)',
    row: 'li',
  },
  { name: 'Markdown source', mode: 'source', editor: '.cm-content', row: '.cm-line' },
] as const;

for (const { name, mode, editor: editorSelector, row } of cases) {
  test(`${name} keeps the caret visible after a keyboard jump to the document end`, async ({
    page,
    api,
  }) => {
    const documentPath = `test-keyboard-scroll-${randomUUID().slice(0, 8)}`;
    await api.seedDocs([{ name: documentPath, markdown }]);
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    const scrollport = page.locator('[data-testid="editor-scroll-container"]:visible');
    await expect(scrollport).toHaveCount(1);
    await expect(
      scrollport.locator('.ProseMirror:not(.composer-prosemirror):visible'),
    ).toContainText('Row 001 — synthetic keyboard sample.');

    if (mode === 'source') {
      const before = await landingMarkCount(page);
      await toggleMode(page, 'source');
      await waitForLandingSettled(page, { since: before });
    }

    const editor = scrollport.locator(`${editorSelector}:visible`);
    await expect(editor).toBeVisible();
    await editor.locator(row).filter({ hasText: 'Row 001 — synthetic keyboard sample.' }).click();
    await expect(editor).toBeFocused();
    await page.keyboard.press(documentStartKey);
    const prefix = mode === 'source' ? '- ' : '';
    await expect
      .poll(() => editor.evaluate(readEditorCaretLine, mode))
      .toMatchObject({
        collapsed: true,
        atParagraphEnd: false,
        text: `${prefix}Row 001 — synthetic keyboard sample.`,
      });
    if (mode === 'source') expect(await readSourceCaretHead(page)).toBe(0);
    await expect.poll(() => caretOverflow(editor)).toBeLessThanOrEqual(1);
    await expect(editor).toBeFocused();

    await page.keyboard.press(documentEndKey);
    await expect
      .poll(() => editor.evaluate(readEditorCaretLine, mode))
      .toMatchObject({
        collapsed: true,
        atParagraphEnd: true,
        text: `${prefix}Row 120 — synthetic keyboard sample.`,
      });
    if (mode === 'source') expect(await readSourceCaretHead(page)).toBe(markdown.length);
    await expect(editor).toBeFocused();
    await expect
      .poll(() => caretOverflow(editor), {
        message: 'The caret at the document end must be within the visible editor viewport',
      })
      .toBeLessThanOrEqual(1);
  });
}

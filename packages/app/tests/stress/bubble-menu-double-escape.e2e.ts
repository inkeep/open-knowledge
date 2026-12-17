import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, test, waitForActiveProviderSynced } from './_helpers';

const BUBBLE_MENU_UPDATE_SETTLED_MS = 1000;

function caretParagraphText(page: Page) {
  return page.evaluate(() => {
    const selection = window.__activeEditor?.state.selection;
    return selection?.empty ? selection.$from.parent.textContent : null;
  });
}

test('a fast second Escape leaves the editor without opening the formatting toolbar', async ({
  page,
  api,
}) => {
  await page.clock.install();
  const documentPath = `test-bubble-double-escape-${randomUUID()}`;
  await api.seedDocs([
    { name: documentPath, markdown: '# Title\n\nFirst paragraph text.\n\nSecond paragraph.' },
  ]);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);

  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)');
  const toolbar = page.getByTestId('bubble-menu-bar');
  await editor.getByText('First paragraph text.').click();
  await expect(editor).toBeFocused();
  await expect.poll(() => caretParagraphText(page)).toBe('First paragraph text.');
  await expect(toolbar).toBeHidden();

  await page.clock.pauseAt(Date.now() + 1000);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.clock.runFor(BUBBLE_MENU_UPDATE_SETTLED_MS);

  await expect(editor).not.toBeFocused();
  await expect(toolbar).toBeHidden();
  await expect(page.getByRole('menu')).toHaveCount(0);

  await page.clock.resume();
  await editor.getByText('Second paragraph.').click();
  await expect(editor).toBeFocused();
  await expect.poll(() => caretParagraphText(page)).toBe('Second paragraph.');
  await page.keyboard.press('Escape');
  await expect(toolbar).toBeVisible();
  await expect(editor).toBeFocused();
});

test('a document change while the toolbar block-type menu is open keeps the toolbar and the menu', async ({
  page,
  api,
}) => {
  const documentPath = `test-bubble-menu-open-${randomUUID()}`;
  await api.seedDocs([
    { name: documentPath, markdown: 'First paragraph text.\n\nSecond paragraph.' },
  ]);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);

  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)');
  const toolbar = page.getByTestId('bubble-menu-bar');
  await editor.getByText('First paragraph text.').click();
  await expect.poll(() => caretParagraphText(page)).toBe('First paragraph text.');
  await page.keyboard.press('Shift+Home');
  await expect(toolbar).toBeVisible();
  await toolbar.getByRole('button', { name: 'Text' }).click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await expect
    .poll(() => menu.evaluate((element) => element.contains(document.activeElement)))
    .toBe(true);

  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  await page.evaluate(() => {
    const active = window.__activeEditor;
    if (!active) throw new Error('Editor unavailable');
    active.view.dispatch(
      active.state.tr.insertText(' Agent note.', active.state.doc.content.size - 1),
    );
  });
  await expect(editor).toContainText('Second paragraph. Agent note.');
  await page.clock.runFor(BUBBLE_MENU_UPDATE_SETTLED_MS);

  await expect(toolbar).toBeVisible();
  await expect(menu).toBeVisible();
});

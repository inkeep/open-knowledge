import { randomUUID } from 'node:crypto';
import { expect, test, waitForActiveProviderSynced } from './_helpers';

test('toggles individual checklist lines without converting paragraphs to lists', async ({
  page,
  api,
}) => {
  const name = `paragraph-checkbox-${randomUUID()}`;
  const markdown =
    '[ ] Review the notes\n[x] Verify the build\n\n[X] **Publish** the changelog\n\n[ ]\n\nUse [x] in examples.\n';
  await api.seedDocs([{ name, markdown }]);
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)').first();
  const boxes = editor.getByRole('checkbox');
  const source = () =>
    page.evaluate(() => window.__activeProvider?.document?.getText('source').toString());
  await expect(boxes).toHaveCount(4);
  await expect(boxes.first()).toHaveAccessibleName('Review the notes');
  await expect(boxes.nth(2)).toHaveAccessibleName('Publish the changelog');
  await expect(boxes.nth(2)).toBeChecked();
  await expect(boxes.last()).not.toBeChecked();
  await boxes.nth(1).click();
  const unchecked = markdown.replace('[x] Verify', '[ ] Verify');
  await expect.poll(source).toBe(unchecked);
  await boxes.last().press('Space');
  await expect.poll(source).toBe(unchecked.replace('[ ]\n\nUse', '[x]\n\nUse'));
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(source).toBe(unchecked);
  await expect(editor.locator('li')).toHaveCount(0);
  await page.emulateMedia({ forcedColors: 'active' });
  const first = boxes.first();
  await first.focus();
  const before = await first.screenshot({ animations: 'disabled' });
  await page.keyboard.press('Space');
  await expect(first).toBeChecked();
  const after = await first.screenshot({ animations: 'disabled' });
  expect(after.equals(before)).toBe(false);
});

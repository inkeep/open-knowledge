import { randomUUID } from 'node:crypto';
import { expect, test, waitForActiveProviderSynced } from './_helpers';

test('toggles standalone checkboxes in Markdown table cells', async ({ page, api }) => {
  const name = `table-checkbox-${randomUUID()}`;
  const markdown = `| Gate | Item | Owner | Current State |
| --- | --- | --- | --- |
| [ ] | Review release notes | Sam | In review |
| [x] | Run integration tests | Lee | Passed |
| [X] | Verify the build | Alex | Ready |
`;
  await api.seedDocs([{ name, markdown }]);
  await page.clock.install();
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);
  const table = page.locator('.ProseMirror table');
  const source = () =>
    page.evaluate(() => window.__activeProvider?.document?.getText('source').toString());
  const boxes = table.getByRole('checkbox');
  await expect(boxes).toHaveCount(3);
  await expect(boxes.nth(0)).not.toBeChecked();
  await expect(boxes.nth(1)).toBeChecked();
  await expect(boxes.nth(2)).toBeChecked();
  await page.clock.setFixedTime(new Date());
  await boxes.nth(0).click();
  await expect(boxes.nth(0)).toBeChecked();
  await expect.poll(source).toBe(markdown.replace('[ ]', '[x]'));
  await boxes.nth(1).press('Space');
  await page.clock.setSystemTime(new Date());
  await expect(boxes.nth(1)).toBeFocused();
  await expect.poll(source).toBe(markdown.replace('[ ]', '[x]').replace('[x] | Run', '[ ] | Run'));
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(source).toBe(markdown.replace('[ ]', '[x]'));
  await expect(boxes.nth(1)).toBeFocused();
  await page.keyboard.press('ControlOrMeta+Shift+z');
  const allChecked = markdown.replace('[ ]', '[x]');
  const secondUnchecked = allChecked.replace('[x] | Run', '[ ] | Run');
  await expect.poll(source).toBe(secondUnchecked);
  await expect(boxes.nth(1)).not.toBeChecked();
  await expect(boxes.nth(1)).toBeFocused();
  for (const expected of [allChecked, secondUnchecked, allChecked]) {
    await page.keyboard.press('Space');
    await expect.poll(source).toBe(expected);
  }
  await expect(boxes.nth(1)).toBeFocused();
  await expect(boxes.nth(1)).toBeChecked();
  await page.keyboard.press('Tab');
  await expect(boxes.nth(2)).toBeFocused();
});

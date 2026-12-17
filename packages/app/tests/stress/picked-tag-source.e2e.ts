import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, placeCaretAtEndOfText, test, waitForActiveProviderSynced } from './_helpers';

const EDITOR = '.ProseMirror:not(.composer-prosemirror)';
const FIRST_LINE = 'Start here:';

const readSource = (page: Page): Promise<string> =>
  page.evaluate(() => window.__activeProvider?.document.getText('source').toString() ?? '');

function readSavedFile(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

const nextFrame = (page: Page): Promise<void> =>
  page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0))),
  );

test.describe('a tag picked from the suggestion list after its word was typed', () => {
  test('is written to the source and the saved file as a tag', async ({
    page,
    api,
    workerServer,
  }) => {
    const documentPath = `picked-tag-${randomUUID()}`;
    await api.seedDocs([{ name: documentPath, markdown: `${FIRST_LINE}\n` }]);
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    await expect(page.locator(EDITOR)).toContainText(FIRST_LINE);
    await placeCaretAtEndOfText(page, FIRST_LINE);

    await page.keyboard.press('Enter');
    await nextFrame(page);
    await page.keyboard.type('#this');
    await expect.poll(() => readSource(page)).toBe(`${FIRST_LINE}\n\n\\#this\n`);

    const createOption = page.getByTestId('tag-suggestion-create');
    await expect(createOption).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Enter');
    await expect(createOption).toBeHidden();
    await expect(page.locator(EDITOR).locator('[data-tag="this"]')).toHaveCount(1);

    await expect.poll(() => readSource(page)).toBe(`${FIRST_LINE}\n\n#this\n`);
    await expect
      .poll(() => readSavedFile(join(workerServer.contentDir, `${documentPath}.md`)))
      .toBe(`${FIRST_LINE}\n\n#this\n`);
  });
});

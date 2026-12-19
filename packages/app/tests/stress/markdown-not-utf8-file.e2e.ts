import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, resetContentToFixtureBaseline, test } from './_helpers';

const LATIN1_MARKDOWN = Buffer.from('# Caf\xe9 notes\n\nR\xe9sum\xe9 in Latin-1.\n', 'latin1');

test.describe('a local Markdown file that is not UTF-8', () => {
  test('written while the brain runs, it is listed and opens read-only as a file', async ({
    page,
    workerServer,
  }) => {
    const fileName = `latin1-${randomUUID().slice(0, 8)}.md`;
    const filePath = join(workerServer.contentDir, fileName);
    const stagingPath = join(dirname(workerServer.contentDir), `${fileName}.staging`);
    try {
      await resetContentToFixtureBaseline(workerServer.baseURL, workerServer.contentDir);
      await page.goto('/');
      writeFileSync(stagingPath, LATIN1_MARKDOWN);
      renameSync(stagingPath, filePath);

      await page.getByRole('treeitem', { name: fileName, exact: true }).click({ timeout: 15_000 });

      const card = page.getByRole('region', { name: fileName, exact: true });
      await expect(card).toBeVisible({ timeout: 15_000 });
      await expect(card.getByRole('button', { name: 'Download' })).toBeVisible();
      await expect(page.locator('.ProseMirror:not(.composer-prosemirror)')).toHaveCount(0);
      expect(readFileSync(filePath)).toEqual(LATIN1_MARKDOWN);
    } finally {
      rmSync(stagingPath, { force: true });
      rmSync(filePath, { force: true });
    }
  });
});

import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './_helpers';

const EXECUTABLE_BYTES = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0xff, 0x00, 0x0a]);
const LATIN1_MARKDOWN = Buffer.from('# Caf\xe9 notes\n', 'latin1');

test.afterEach(({ workerServer }) => {
  for (const entry of readdirSync(workerServer.contentDir)) {
    if (entry.startsWith('latin1-') || entry.startsWith('payload')) {
      rmSync(join(workerServer.contentDir, entry), { force: true });
    }
  }
});

function shownName(name: string): string {
  return name.replace(
    /[\p{Cc}\p{Bidi_Control}]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

async function downloadFromCard(page: Page, treeName: string) {
  await page.getByRole('treeitem', { name: treeName, exact: true }).click({ timeout: 15_000 });
  const download = page.getByRole('button', { name: 'Download' });
  await expect(download).toBeVisible({ timeout: 15_000 });
  const [saved] = await Promise.all([page.waitForEvent('download'), download.click()]);
  const path = await saved.path();
  return { name: saved.suggestedFilename(), bytes: readFileSync(path) };
}

test.describe('the local file card downloads a kind the browser cannot show', () => {
  test('an executable named to spoof its extension saves its own bytes under the stripped name', async ({
    page,
    workerServer,
  }) => {
    const run = randomUUID().slice(0, 8);
    const fileName = `payload${run}\u202Egpj.exe`;
    writeFileSync(join(workerServer.contentDir, fileName), EXECUTABLE_BYTES);
    await page.goto('/');

    const saved = await downloadFromCard(page, shownName(fileName));

    expect(saved.name).toBe(`payload${run}gpj.exe`);
    expect(saved.bytes).toEqual(EXECUTABLE_BYTES);
  });

  test('a Markdown file that is not UTF-8 saves its own bytes', async ({ page, workerServer }) => {
    const fileName = `latin1-${randomUUID().slice(0, 8)}.md`;
    const stagingPath = join(dirname(workerServer.contentDir), `${fileName}.staging`);
    try {
      writeFileSync(stagingPath, LATIN1_MARKDOWN);
      renameSync(stagingPath, join(workerServer.contentDir, fileName));
    } finally {
      rmSync(stagingPath, { force: true });
    }
    await page.goto('/');

    const saved = await downloadFromCard(page, fileName);

    expect(saved.name).toBe(fileName);
    expect(saved.bytes).toEqual(LATIN1_MARKDOWN);
  });
});

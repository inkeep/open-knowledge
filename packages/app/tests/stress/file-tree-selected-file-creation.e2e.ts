import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import type { Page } from '@playwright/test';
import { listingEntryPath, readBrainListing } from '../brain-listing.test-helper';
import {
  createPngBuffer,
  deleteBrainPath,
  expect,
  isBrainMutationResponse,
  test,
} from './_helpers';

type Entry = 'toolbar-file' | 'toolbar-folder' | 'palette-file' | 'shortcut-file';

const folder = 'Cabinet';

async function focusPageBody(page: Page): Promise<void> {
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.waitForFunction(
    () => document.activeElement === null || document.activeElement === document.body,
    null,
    { timeout: 1_000 },
  );
}

async function createFromEntry(page: Page, entry: Entry): Promise<string> {
  const sidebar = page.getByRole('navigation', { name: 'File sidebar' });
  const name = `draft-${randomUUID()}`;
  switch (entry) {
    case 'toolbar-file':
    case 'toolbar-folder': {
      const action = entry === 'toolbar-file' ? 'New file' : 'New folder';
      await sidebar.getByRole('button', { name: action, exact: true }).click();
      const rename = sidebar.getByRole('textbox', { name: /^Rename /i });
      await rename.fill(name);
      const created = page.waitForResponse(
        isBrainMutationResponse(entry === 'toolbar-file' ? 'create-page' : 'create-folder'),
      );
      await rename.press('Enter');
      expect((await created).ok()).toBe(true);
      const createdName = entry === 'toolbar-file' ? `${name}.md` : name;
      await expect(
        sidebar.getByRole('treeitem', {
          name: createdName,
          exact: true,
        }),
      ).toBeVisible();
      return createdName;
    }
    case 'palette-file': {
      await focusPageBody(page);
      await page.keyboard.press('ControlOrMeta+KeyK');
      await page
        .getByRole('option', { name: /^New file/ })
        .first()
        .click();
      const dialog = page.getByRole('dialog', { name: /New file/i });
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText(`Create in ${folder}`);
      const fileName = dialog.getByLabel(/^File name$/i);
      await fileName.fill(name);
      await fileName.press('Enter');
      await expect(dialog).toBeHidden();
      return `${name}.md`;
    }
    case 'shortcut-file': {
      await page.keyboard.press(`${process.platform === 'darwin' ? 'Meta' : 'Control'}+Alt+KeyN`);
      await expect(page).toHaveURL(/#\/[^?]*untitled(-\d+)?\.md$/);
      const created = decodeURIComponent(new URL(page.url()).hash.slice(2));
      return created.split('/').at(-1) ?? created;
    }
  }
}

for (const { title, selectedName, entry } of [
  {
    title: 'New file is created beside the selected oversized Markdown page',
    selectedName: 'Note.md',
    entry: 'toolbar-file',
  },
  {
    title: 'New folder is created beside the selected PNG',
    selectedName: 'Tile.png',
    entry: 'toolbar-folder',
  },
  {
    title: 'Command palette New file is created beside the selected PNG',
    selectedName: 'Tile.png',
    entry: 'palette-file',
  },
  {
    title: 'New-item shortcut creates a file beside the selected oversized Markdown page',
    selectedName: 'Note.md',
    entry: 'shortcut-file',
  },
] satisfies { title: string; selectedName: string; entry: Entry }[]) {
  test(title, async ({ page, api, workerServer }) => {
    await api.seedDocs([
      { name: `${folder}/Anchor`, markdown: '# Anchor\n' },
      { name: 'Outside', markdown: '# Outside\n' },
    ]);
    const selectedPath = join(workerServer.contentDir, folder, selectedName);
    const contents =
      selectedName === 'Note.md'
        ? '# Note\n'.padEnd(DOCUMENT_OPEN_BYTE_LIMIT + 1, ' ')
        : createPngBuffer();
    const createdNames: string[] = [];
    try {
      writeFileSync(selectedPath, contents);
      await page.goto(`/#/${folder}/Anchor.md`);
      const sidebar = page.getByRole('navigation', { name: 'File sidebar' });
      const selected = sidebar.getByRole('treeitem', { name: selectedName, exact: true });
      await expect(selected).toBeVisible();
      await sidebar.getByRole('treeitem', { name: 'Outside.md', exact: true }).click();
      await expect(page).toHaveURL(/#\/Outside\.md$/);

      await selected.click();
      await expect(selected).toHaveAttribute('aria-selected', 'true');
      if (selectedName === 'Note.md') {
        await expect(page.getByTestId('read-only-edit-limit-note')).toContainText(selectedName);
      }

      const name = await createFromEntry(page, entry);
      createdNames.push(name);

      await expect
        .poll(async () => {
          const { items } = await readBrainListing(workerServer.baseURL, { recursive: true });
          return items.map(listingEntryPath).filter((path) => path.split('/').at(-1) === name);
        })
        .toEqual([`${folder}/${name}`]);
    } finally {
      rmSync(selectedPath, { force: true });
      if (entry === 'shortcut-file') {
        for (const name of createdNames) {
          await deleteBrainPath(workerServer.baseURL, 'file', `${folder}/${name}`);
          await deleteBrainPath(workerServer.baseURL, 'file', name);
        }
      }
    }
  });
}

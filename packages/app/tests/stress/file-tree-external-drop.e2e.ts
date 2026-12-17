import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import type { Page } from '@playwright/test';
import {
  createPngBuffer,
  dropExternalFilesOnTreeRow,
  expect,
  test,
  uniqueAssetName,
} from './_helpers';

function photosOnDisk(contentDir: string, runId: string): string[] {
  return readdirSync(contentDir)
    .filter((name) => name.includes(runId) && name.endsWith('.png'))
    .sort();
}

async function expectNoFailureShown(page: Page): Promise<void> {
  await expect(
    page.locator('[data-slot="toast-viewport"] [data-slot="notice-card"][data-type="error"]'),
  ).toHaveCount(0);
  await expect(page.locator('[data-slot="sidebar-container"]').getByRole('alert')).toHaveCount(0);
}

test.describe('sidebar external file drop on a populated tree', () => {
  test('dropping a file whose name already holds its bytes says it is already there and fails nothing', async ({
    page,
    api,
    workerServer,
  }) => {
    const runId = randomUUID().slice(0, 8);
    const documentPath = `drop-${runId}`;
    await api.createPage(`${documentPath}.md`);
    const photoName = uniqueAssetName('photo.png', runId);
    const photo = createPngBuffer(runId);
    await api.upload(photo, {
      kind: 'new',
      name: photoName,
      placement: 'parent_dir',
      parentDocumentPath: `${documentPath}.md`,
    });
    expect(photosOnDisk(workerServer.contentDir, runId)).toEqual([photoName]);

    await page.goto('/');
    await dropExternalFilesOnTreeRow(page, `${documentPath}.md`, [
      { name: photoName, type: 'image/png', bytes: photo },
    ]);

    const notice = page.locator(
      '[data-slot="toast-viewport"] [data-slot="notice-card"][data-type="info"]',
      {
        hasText: 'Already in this folder',
      },
    );
    await expect(notice).toBeVisible({ timeout: 15_000 });
    await expect(notice).toContainText(photoName);
    await expectNoFailureShown(page);
    expect(photosOnDisk(workerServer.contentDir, runId)).toEqual([photoName]);
  });

  test('dropping the same bytes under a new name adds a second file', async ({
    page,
    api,
    workerServer,
  }) => {
    const runId = randomUUID().slice(0, 8);
    const documentPath = `drop-${runId}`;
    await api.createPage(`${documentPath}.md`);
    const photoName = uniqueAssetName('photo.png', runId);
    const copyName = uniqueAssetName('photo copy.png', runId);
    const photo = createPngBuffer(runId);
    await api.upload(photo, {
      kind: 'new',
      name: photoName,
      placement: 'parent_dir',
      parentDocumentPath: `${documentPath}.md`,
    });
    expect(photosOnDisk(workerServer.contentDir, runId)).toEqual([photoName]);

    await page.goto('/');
    await dropExternalFilesOnTreeRow(page, `${documentPath}.md`, [
      { name: copyName, type: 'image/png', bytes: photo },
    ]);

    await expect(
      page.locator('[data-slot="toast-viewport"] [data-slot="notice-card"][data-type="success"]', {
        hasText: 'Uploaded one file',
      }),
    ).toBeVisible({ timeout: 15_000 });
    await expectNoFailureShown(page);
    expect(photosOnDisk(workerServer.contentDir, runId)).toEqual([copyName, photoName].sort());
  });
});

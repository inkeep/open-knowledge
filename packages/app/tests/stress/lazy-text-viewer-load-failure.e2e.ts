import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import { expect, test } from './_helpers';

function writeOversizePage(contentDir: string): { documentPath: string; filePath: string } {
  const documentPath = `viewer-load-failure-${randomUUID().slice(0, 8)}`;
  const filePath = join(contentDir, `${documentPath}.md`);
  writeFileSync(
    filePath,
    `# Oversize\n\n${'x'.repeat(DOCUMENT_OPEN_BYTE_LIMIT + 1024)}\n`,
    'utf-8',
  );
  return { documentPath, filePath };
}

test('an oversize page whose text viewer code fails to load shows the failure in the viewer and keeps the app', async ({
  page,
  workerServer,
}) => {
  const { documentPath, filePath } = writeOversizePage(workerServer.contentDir);
  try {
    await page.route(/\/src\/components\/TextViewer\.tsx/, (route) =>
      route.abort('internetdisconnected'),
    );
    await page.goto(`/#/${documentPath}.md`);

    const viewer = page.locator('[data-text-viewer][data-text-viewer-state="error"]').first();
    await expect(viewer).toContainText("Couldn't load part of the app", { timeout: 20_000 });
    await expect(viewer.getByTestId('viewer-retry')).toHaveText('Reload');
    await expect(page.getByRole('alert')).toHaveCount(0);
  } finally {
    rmSync(filePath, { force: true });
  }
});

test('an error in the text viewer code that is not a failed load reaches the app error page', async ({
  page,
  workerServer,
}) => {
  const { documentPath, filePath } = writeOversizePage(workerServer.contentDir);
  try {
    await page.route(/\/src\/components\/TextViewer\.tsx/, (route) =>
      route.fulfill({
        contentType: 'text/javascript',
        body: "throw new Error('text viewer setup broke ZEBRA-7731');",
      }),
    );
    await page.goto(`/#/${documentPath}.md`);

    await expect(page.locator('[data-slot="app-error-boundary"]')).toBeVisible({
      timeout: 20_000,
    });
    await page.getByRole('button', { name: 'Show details' }).click();
    await expect(page.getByText('text viewer setup broke ZEBRA-7731')).toBeVisible();
  } finally {
    rmSync(filePath, { force: true });
  }
});

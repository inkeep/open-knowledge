import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Download, Locator, Page } from '@playwright/test';
import {
  type ApiHelpers,
  expect,
  test,
  type WorkerServer,
  waitForActiveProviderSynced as waitForProvider,
} from './_helpers';

const ownedContentFolders: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentFolders.splice(0)) rmSync(path, { recursive: true, force: true });
});

function zipBytes(): Buffer {
  const endOfCentralDirectory = Buffer.alloc(22);
  endOfCentralDirectory.writeUInt32LE(0x06054b50, 0);
  return endOfCentralDirectory;
}

async function openFileCards(
  { page, api, workerServer }: { page: Page; api: ApiHelpers; workerServer: WorkerServer },
  folder: string,
  files: ReadonlyArray<readonly [name: string, bytes: string | Buffer]>,
): Promise<(name: string) => Locator> {
  const folderPath = join(workerServer.contentDir, folder);
  ownedContentFolders.push(folderPath);
  mkdirSync(folderPath, { recursive: true });
  for (const [name, bytes] of files) {
    writeFileSync(join(workerServer.contentDir, folder, name), bytes);
  }
  await api.createPage(`${folder}.md`);
  await api.replaceDoc(
    folder,
    ['# Files', '', ...files.flatMap(([name]) => [`<File src="/${folder}/${name}" />`, ''])].join(
      '\n',
    ),
  );
  await page.goto(`/#/${folder}.md`);
  await waitForProvider(page);
  return (name) => page.locator('.ok-file-attachment', { hasText: name });
}

test.describe('file cards for inline text over the text-viewer cap', () => {
  test('a zip card downloads its exact bytes', async ({ page, api, context, workerServer }) => {
    const card = await openFileCards(
      { page, api, workerServer },
      `zip-card-${randomUUID().slice(0, 8)}`,
      [['bundle.zip', zipBytes()]],
    );
    await expect(card('bundle.zip')).toBeVisible({ timeout: 10_000 });

    const zipDownloaded = new Promise<Download>((resolve) => {
      page.once('download', resolve);
      context.once('page', (tab) => tab.once('download', resolve));
    });
    await card('bundle.zip').click();
    const zipDownload = await zipDownloaded;
    expect(zipDownload.suggestedFilename()).toBe('bundle.zip');
    expect(readFileSync(await zipDownload.path())).toEqual(zipBytes());
  });
});

import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import {
  createPngBuffer,
  expect,
  test,
  waitForActiveProviderSynced,
  waitForImageDecoded,
} from './_helpers';

const MIRROR_SOURCE_SYNC_TIMEOUT_MS = 20_000;
const MIRRORS = '.ProseMirror:not(.composer-prosemirror) [data-component-name="Mirror"]';
const ownedContentPaths: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

function writeOwned(contentDir: string, path: string, body: Buffer): void {
  const absolute = join(contentDir, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, body);
}

async function openMirror(page: Page, documentPath: string): Promise<Locator> {
  await page.goto(`/#/${documentPath}.md`);
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
  await waitForActiveProviderSynced(page);
  const mirror = page.locator(MIRRORS).filter({ hasText: 'Marked text' });
  await expect(mirror).toContainText('Marked text', { timeout: MIRROR_SOURCE_SYNC_TIMEOUT_MS });
  return mirror;
}

test.describe('Mirror images', () => {
  let folder: string;
  let host: string;
  let twinHost: string;

  test.beforeEach(async ({ api, workerServer }) => {
    folder = `mirror-images-${randomUUID().slice(0, 8)}`;
    host = `${folder}-host`;
    twinHost = `${folder}-twin-host`;
    await api.seedDocs([
      {
        name: `${folder}/source`,
        markdown: [
          '[referenced]: source.assets/referenced.png',
          '',
          '<MirrorSource name="pictures">',
          '',
          'Mirrored words',
          '',
          '![A page-relative picture](source.assets/relative.png)',
          '',
          `<img src="/${folder}/source.assets/uploaded.png" alt="An uploaded picture" referrerpolicy="no-referrer" />`,
          '',
          '![A referenced picture][referenced]',
          '',
          '[referenced]: source.assets/missing.png',
          '',
          `<ins data-mirror-image="" data-mirror-image-src="/${folder}/source.assets/uploaded.png" data-mirror-image-alt="An injected picture">Marked text</ins>`,
          '',
          '<video src="/clip.mp4" poster="source.assets/poster.png?v=a/../b#t=1" />',
          '',
          '</MirrorSource>',
          '',
          '<MirrorSource name="note">',
          '',
          'Note words',
          '',
          '</MirrorSource>',
          '',
        ].join('\n'),
      },
      { name: host, markdown: `# Host\n\n<Mirror src="${folder}/source.md" name="pictures" />\n` },
      {
        name: twinHost,
        markdown: `# Twin host\n\n<Mirror src="${folder}/source.md" name="pictures" />\n\n<Mirror src="${folder}/source.md" name="note" />\n`,
      },
      { name: `${folder}/elsewhere`, markdown: '# Elsewhere\n\nAnother page.\n' },
    ]);
    ownedContentPaths.push(join(workerServer.contentDir, folder));
    for (const picture of ['relative', 'uploaded', 'referenced']) {
      const path = `${folder}/source.assets/${picture}.png`;
      writeOwned(workerServer.contentDir, path, createPngBuffer(picture));
    }
  });

  test('a Mirror in a page of another folder shows the page-relative, uploaded and referenced images of its source block', async ({
    page,
  }) => {
    const mirror = await openMirror(page, host);

    await waitForImageDecoded(mirror.getByRole('img', { name: 'A page-relative picture' }));
    await waitForImageDecoded(mirror.getByRole('img', { name: 'An uploaded picture' }));
    await waitForImageDecoded(mirror.getByRole('img', { name: 'A referenced picture' }));
  });

  test('a mirrored image opens in the image viewer', async ({ page }) => {
    const mirror = await openMirror(page, host);
    const picture = mirror.getByRole('img', { name: 'An uploaded picture' });
    await waitForImageDecoded(picture);

    await picture.click();

    await expect(page.getByRole('dialog', { name: 'uploaded.png' })).toBeVisible();
  });

  test('a mirrored image stays open in the image viewer while its source block changes', async ({
    api,
    page,
  }) => {
    const mirror = await openMirror(page, host);
    const picture = mirror.getByRole('img', { name: 'An uploaded picture' });
    await waitForImageDecoded(picture);
    await picture.click();
    const viewer = page.getByRole('dialog', { name: 'uploaded.png' });
    await expect(viewer).toBeVisible();

    await api.patchDoc(`${folder}/source`, 'Mirrored words', 'Changed words');

    await expect(mirror).toContainText('Changed words');
    await expect(viewer).toBeVisible();
  });

  test('a mirrored image keeps the request settings of its source image', async ({ page }) => {
    const mirror = await openMirror(page, host);

    await expect(mirror.getByRole('img', { name: 'An uploaded picture' })).toHaveAttribute(
      'referrerpolicy',
      'no-referrer',
    );
  });

  test('authored data-mirror-image attributes show no image', async ({ page }) => {
    const mirror = await openMirror(page, host);
    await waitForImageDecoded(mirror.getByRole('img', { name: 'An uploaded picture' }));

    await expect(mirror).toContainText('Marked text');
    await expect(mirror.getByRole('img', { name: 'An injected picture' })).toHaveCount(0);
  });

  test('a mirrored video poster resolves against the source page the way the editor resolves it', async ({
    page,
  }) => {
    const mirror = await openMirror(page, host);
    const video = mirror.locator('video');

    await expect
      .poll(async () => {
        const address = new URL((await video.getAttribute('poster')) ?? '', page.url());
        return {
          path: address.pathname,
          version: address.searchParams.get('v'),
          fragment: address.hash,
        };
      })
      .toEqual({
        path: `/${folder}/source.assets/poster.png`,
        version: 'a/../b',
        fragment: '#t=1',
      });
  });

  test('a mirrored video keeps its element when its page is shown again', async ({ api, page }) => {
    const mirror = await openMirror(page, twinHost);
    await expect(page.locator(MIRRORS).filter({ hasText: 'Note words' })).toBeVisible();
    const video = mirror.locator('video');
    await video.evaluate((element: HTMLVideoElement & { mirrorProbe?: boolean }) => {
      element.mirrorProbe = true;
    });

    await page.goto(`/#/${folder}/elsewhere.md`);
    await expect(page.getByText('Another page.')).toBeVisible();
    await api.patchDoc(`${folder}/source`, 'Note words', 'Updated note');
    await openMirror(page, twinHost);

    await expect(page.locator(MIRRORS).filter({ hasText: 'Updated note' })).toBeVisible();
    expect(
      await video.evaluate(
        (element: HTMLVideoElement & { mirrorProbe?: boolean }) => element.mirrorProbe === true,
      ),
    ).toBe(true);
  });
});

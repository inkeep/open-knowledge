import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import {
  type ApiHelpers,
  createPdfBuffer,
  createSizedPngBuffer,
  createWavBuffer,
  expect,
  test,
  uniqueAssetName,
  waitForActiveProviderSynced as waitForProvider,
} from './_helpers';

const EDITOR = '.ProseMirror:not(.composer-prosemirror)';

const ownedContentPaths: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentPaths.splice(0)) rmSync(path, { force: true });
});

function shownImageSizes(page: Page): Promise<string[]> {
  return page.evaluate(
    (selector) =>
      [...document.querySelectorAll<HTMLImageElement>(selector)]
        .filter((img) => img.offsetParent !== null)
        .map((img) => `${img.getAttribute('alt')}: ${img.naturalWidth}x${img.naturalHeight}`),
    `${EDITOR} img:not(.ProseMirror-separator)`,
  );
}

function shownAudioSeconds(page: Page): Promise<number | null> {
  return page.evaluate((selector) => {
    const audio = document.querySelector<HTMLAudioElement>(selector);
    if (audio === null || !Number.isFinite(audio.duration)) return null;
    return Math.round(audio.duration);
  }, `${EDITOR} audio`);
}

function shownPdfPages(page: Page): Promise<number> {
  return page.evaluate(
    (selector) => document.querySelectorAll(selector).length,
    `${EDITOR} canvas.ok-pdf-page`,
  );
}

function sourceText(page: Page): Promise<string> {
  return page.evaluate(
    () => window.__activeProvider?.document?.getText('source')?.toString() ?? '',
  );
}

interface OpenImagePage {
  readonly file: string;
  readonly shownAt: (size: string) => string[];
  readonly link: string;
  readonly sourceBefore: string;
}

async function openPageShowingImage(
  page: Page,
  api: ApiHelpers,
  contentDir: string,
): Promise<OpenImagePage> {
  const runId = randomUUID().slice(0, 8);
  const name = uniqueAssetName('photo.png', runId);
  const file = join(contentDir, name);
  ownedContentPaths.push(file);
  writeFileSync(file, createSizedPngBuffer(320, 200));
  const documentPath = `replaced-${runId}`;
  const link = `![photo](/${name})`;
  await api.createPage(`${documentPath}.md`);
  await api.replaceDoc(
    documentPath,
    `# Replaced\n\n${link}\n\n<img src="/${name}" alt="bare-html">\n\n![[${name}]]\n`,
  );
  await page.goto(`/#/${documentPath}.md`);
  await waitForProvider(page);
  const shownAt = (size: string) => [`photo: ${size}`, `bare-html: ${size}`, `${name}: ${size}`];
  await expect.poll(() => shownImageSizes(page)).toEqual(shownAt('320x200'));
  const sourceBefore = await sourceText(page);
  expect(sourceBefore).toContain(link);
  return { file, shownAt, link, sourceBefore };
}

test.describe('asset-embed — bytes replaced under the same path while the page is open', () => {
  test('a file overwritten in place shows its new bytes without a reload, and the link stays the plain path', async ({
    page,
    api,
    workerServer,
  }) => {
    const open = await openPageShowingImage(page, api, workerServer.contentDir);

    writeFileSync(open.file, createSizedPngBuffer(160, 100));

    await expect
      .poll(() => shownImageSizes(page), {
        message: 'the open page shows the overwritten bytes without a reload',
      })
      .toEqual(open.shownAt('160x100'));
    expect(await sourceText(page), 'the stored link stays the plain path').toBe(open.sourceBefore);
  });

  test('a file atomically replaced by a rename shows its new bytes without a reload, and the link stays the plain path', async ({
    page,
    api,
    workerServer,
  }) => {
    const open = await openPageShowingImage(page, api, workerServer.contentDir);
    const staging = `${open.file}.staging`;

    writeFileSync(staging, createSizedPngBuffer(240, 150));
    renameSync(staging, open.file);

    await expect
      .poll(() => shownImageSizes(page), {
        message: 'the open page shows the atomically replaced bytes without a reload',
      })
      .toEqual(open.shownAt('240x150'));
    expect(await sourceText(page), 'the stored link stays the plain path').toBe(open.sourceBefore);
  });

  test('an audio file overwritten in place plays its new bytes without a reload, and the link stays the plain path', async ({
    page,
    api,
    workerServer,
  }) => {
    const runId = randomUUID().slice(0, 8);
    const name = uniqueAssetName('tone.wav', runId);
    const file = join(workerServer.contentDir, name);
    ownedContentPaths.push(file);
    writeFileSync(file, createWavBuffer(3, runId));
    const documentPath = `replaced-audio-${runId}`;
    const link = `<audio src="/${name}" />`;
    await api.createPage(`${documentPath}.md`);
    await api.replaceDoc(documentPath, `# Replaced audio\n\n${link}\n`);
    await page.goto(`/#/${documentPath}.md`);
    await waitForProvider(page);
    await expect.poll(() => shownAudioSeconds(page)).toBe(3);
    const sourceBefore = await sourceText(page);
    expect(sourceBefore).toContain(link);

    writeFileSync(file, createWavBuffer(5, runId));

    await expect
      .poll(() => shownAudioSeconds(page), {
        message: 'the open page plays the overwritten audio without a reload',
      })
      .toBe(5);
    expect(await sourceText(page), 'the stored link stays the plain path').toBe(sourceBefore);
  });

  test('a PDF overwritten in place renders its new pages without a reload, and the link stays the plain path', async ({
    page,
    api,
    workerServer,
  }) => {
    const runId = randomUUID().slice(0, 8);
    const name = uniqueAssetName('doc.pdf', runId);
    const file = join(workerServer.contentDir, name);
    ownedContentPaths.push(file);
    writeFileSync(file, createPdfBuffer(1));
    const documentPath = `replaced-pdf-${runId}`;
    const link = `<Pdf src="/${name}" />`;
    await api.createPage(`${documentPath}.md`);
    await api.replaceDoc(documentPath, `# Replaced PDF\n\n${link}\n`);
    await page.goto(`/#/${documentPath}.md`);
    await waitForProvider(page);
    await expect.poll(() => shownPdfPages(page)).toBe(1);
    const sourceBefore = await sourceText(page);
    expect(sourceBefore).toContain(link);

    writeFileSync(file, createPdfBuffer(3));

    await expect
      .poll(() => shownPdfPages(page), {
        message: 'the open page renders the overwritten PDF without a reload',
      })
      .toBe(3);
    expect(await sourceText(page), 'the stored link stays the plain path').toBe(sourceBefore);
  });
});

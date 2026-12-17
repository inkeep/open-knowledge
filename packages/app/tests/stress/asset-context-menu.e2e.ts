import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { createPngBuffer, expect, test, waitForActiveProviderSynced } from './_helpers';

const ownedContentFolders: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentFolders.splice(0)) rmSync(path, { recursive: true, force: true });
});

const TINY_PDF = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj
trailer<</Root 1 0 R>>
%%EOF`;

interface Point {
  readonly x: number;
  readonly y: number;
}

async function recordContextMenuOutcomes(page: Page): Promise<void> {
  await page.evaluate(() => {
    const store = window as unknown as { __okContextMenuPrevented?: boolean[] };
    store.__okContextMenuPrevented = [];
    window.addEventListener('contextmenu', (event) => {
      store.__okContextMenuPrevented?.push(event.defaultPrevented);
    });
  });
}

function contextMenuOutcomes(page: Page): Promise<boolean[]> {
  return page.evaluate(
    () =>
      (window as unknown as { __okContextMenuPrevented?: boolean[] }).__okContextMenuPrevented ??
      [],
  );
}

async function rightClickCenter(page: Page, locator: Locator): Promise<Point> {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  if (!box) throw new Error('right-click target has no layout box');
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.click(point.x, point.y, { button: 'right' });
  return point;
}

async function rightClickNearEnd(page: Page, locator: Locator): Promise<Point> {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  if (!box) throw new Error('right-click target has no layout box');
  const point = { x: box.x + box.width - 16, y: box.y + box.height / 2 };
  expect(
    await locator.evaluate(
      (element, { x, y }) => element.contains(document.elementFromPoint(x, y)),
      point,
    ),
  ).toBe(true);
  await page.mouse.click(point.x, point.y, { button: 'right' });
  return point;
}

async function settleMenu(menu: Locator): Promise<void> {
  await expect(menu).toBeVisible();
  await menu.evaluate((element) =>
    Promise.all(element.getAnimations({ subtree: true }).map((animation) => animation.finished)),
  );
}

function labelLineCount(item: Locator): Promise<number> {
  return item.evaluate((element) => {
    const lineTops = new Set<number>();
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) {
        if (rect.width > 0) lineTops.add(Math.round(rect.top));
      }
    }
    return lineTops.size;
  });
}

async function expectMenuAtPointer(page: Page, menu: Locator, point: Point): Promise<void> {
  await expect(menu).toBeVisible();
  const box = await menu.boundingBox();
  const viewport = page.viewportSize();
  if (!box || !viewport) throw new Error('menu or viewport has no layout box');
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
  const dx = Math.max(box.x - point.x, 0, point.x - (box.x + box.width));
  const dy = Math.max(box.y - point.y, 0, point.y - (box.y + box.height));
  expect(Math.hypot(dx, dy)).toBeLessThanOrEqual(24);
}

test('right-clicking an inline image or a file chip in the local browser opens the in-app asset menu at the pointer, and plain text keeps the browser menu', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = randomUUID().slice(0, 8);
  const folder = `asset-menu-${runId}`;
  ownedContentFolders.push(join(workerServer.contentDir, folder));
  mkdirSync(join(workerServer.contentDir, folder), { recursive: true });
  writeFileSync(
    join(workerServer.contentDir, folder, 'photo.png'),
    createPngBuffer(`asset-menu-${runId}`),
  );
  writeFileSync(
    join(workerServer.contentDir, folder, 'meeting.pdf'),
    `${TINY_PDF}\n%${runId}\n`,
    'utf-8',
  );
  const documentPath = `${folder}/readme`;
  await api.createPage(`${documentPath}.md`);
  await api.replaceDoc(
    documentPath,
    [
      '# Asset menu',
      '',
      'Inline image: ![Photo](./photo.png) trailing text',
      '',
      '![[meeting.pdf]]',
      '',
      'Plain text here.',
      '',
    ].join('\n'),
  );

  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)').first();
  await editor.waitFor({ state: 'visible' });
  const inlineImage = editor.locator('img[alt="Photo"]');
  await expect
    .poll(
      () =>
        inlineImage.evaluate(
          (element) =>
            (element as HTMLImageElement).complete &&
            (element as HTMLImageElement).naturalWidth > 0,
        ),
      { timeout: 30_000 },
    )
    .toBe(true);
  const fileChip = editor.locator('a.ok-file-attachment', { hasText: 'meeting.pdf' });
  await expect(fileChip).toBeVisible();
  await recordContextMenuOutcomes(page);

  await rightClickCenter(page, editor.locator('p', { hasText: 'Plain text here.' }));
  await expect.poll(() => contextMenuOutcomes(page)).toEqual([false]);
  await expect(page.getByRole('menu')).toHaveCount(0);

  const imagePoint = await rightClickCenter(page, inlineImage);
  await expectMenuAtPointer(page, page.getByRole('menu', { name: 'photo.png' }), imagePoint);
  await expect(page.getByRole('menuitem', { name: 'Copy relative path' })).toBeVisible();
  expect(await contextMenuOutcomes(page)).toEqual([false, true]);

  const chipPoint = await rightClickNearEnd(page, fileChip);
  await expectMenuAtPointer(page, page.getByRole('menu', { name: 'meeting.pdf' }), chipPoint);
  await expect(page.getByRole('menu')).toHaveCount(1);
  expect(await contextMenuOutcomes(page)).toEqual([false, true, true]);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
});

test('Copy link and Copy relative path put the right-clicked image on the clipboard as a working link and its brain path', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = randomUUID().slice(0, 8);
  const folder = `asset-menu-copy-${runId}`;
  ownedContentFolders.push(join(workerServer.contentDir, folder));
  mkdirSync(join(workerServer.contentDir, folder), { recursive: true });
  writeFileSync(
    join(workerServer.contentDir, folder, 'photo.png'),
    createPngBuffer(`asset-menu-copy-${runId}`),
  );
  const documentPath = `${folder}/readme`;
  await api.createPage(`${documentPath}.md`);
  await api.replaceDoc(
    documentPath,
    [
      '# Copy from the asset menu',
      '',
      'Inline image: ![Photo](./photo.png) trailing text',
      '',
    ].join('\n'),
  );

  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)').first();
  await editor.waitFor({ state: 'visible' });
  const inlineImage = editor.locator('img[alt="Photo"]');
  await expect
    .poll(
      () =>
        inlineImage.evaluate(
          (element) =>
            (element as HTMLImageElement).complete &&
            (element as HTMLImageElement).naturalWidth > 0,
        ),
      { timeout: 30_000 },
    )
    .toBe(true);
  const relPath = `${folder}/photo.png`;
  const origin = new URL(page.url()).origin;
  const { projectId: brainId } = (await (
    await page.request.get(`${origin}/v1/brains/local/bootstrap`)
  ).json()) as {
    projectId: string;
  };
  const link = `${origin}/v1/brains/${brainId}/assets/download?path=${encodeURIComponent(relPath)}`;
  const readClipboard = () => page.evaluate(() => navigator.clipboard.readText());
  const menu = page.getByRole('menu', { name: 'photo.png' });

  await rightClickCenter(page, inlineImage);
  await menu.getByRole('menuitem', { name: 'Copy link' }).click();
  await expect.poll(readClipboard).toBe(link);
  const served = await page.request.get(link);
  expect(served.status()).toBe(200);
  expect(served.headers()['content-type']).toContain('image/png');

  await rightClickCenter(page, inlineImage);
  await menu.getByRole('menuitem', { name: 'Copy relative path' }).click();
  await expect.poll(readClipboard).toBe(relPath);
});

test('right-clicking an asset near the bottom-right corner opens the menu above the pointer with every item visible on one line', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = randomUUID().slice(0, 8);
  const folder = `asset-menu-corner-${runId}`;
  ownedContentFolders.push(join(workerServer.contentDir, folder));
  mkdirSync(join(workerServer.contentDir, folder), { recursive: true });
  writeFileSync(
    join(workerServer.contentDir, folder, 'quarterly-report.pdf'),
    `${TINY_PDF}\n%${runId}\n`,
    'utf-8',
  );
  const documentPath = `${folder}/readme`;
  await api.createPage(`${documentPath}.md`);
  const filler = Array.from({ length: 6 }, (_, index) => `Filler paragraph ${index + 1}.`);
  await api.replaceDoc(
    documentPath,
    [
      '# Corner menu',
      '',
      ...filler.flatMap((line) => [line, '']),
      '![[quarterly-report.pdf]]',
      '',
    ].join('\n'),
  );

  await page.setViewportSize({ width: 600, height: 720 });
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)').first();
  await editor.waitFor({ state: 'visible' });
  const fileChip = editor.locator('a.ok-file-attachment', { hasText: 'quarterly-report.pdf' });
  await expect(fileChip).toBeVisible();
  await page.getByTestId('ask-ai-collapse').click();
  await expect(page.getByTestId('bottom-composer')).toHaveCount(0);
  const chipBox = await fileChip.boundingBox();
  if (!chipBox) throw new Error('file chip has no layout box');
  await page.setViewportSize({ width: 600, height: Math.ceil(chipBox.y + chipBox.height + 48) });

  const point = await rightClickNearEnd(page, fileChip);
  const viewport = page.viewportSize();
  if (!viewport) throw new Error('page has no viewport');

  const menu = page.getByRole('menu', { name: 'quarterly-report.pdf' });
  await settleMenu(menu);
  await expectMenuAtPointer(page, menu, point);
  const menuBox = await menu.boundingBox();
  if (!menuBox) throw new Error('menu has no layout box');
  expect(viewport.width - point.x).toBeLessThan(menuBox.width);
  expect(viewport.height - point.y).toBeLessThan(menuBox.height);
  await expect(menu).toHaveAttribute('data-side', 'top');

  const items = menu.getByRole('menuitem');
  await expect(items).toHaveText([
    'Open in new tab',
    'Copy link',
    'Copy relative path',
    'Show in sidebar',
  ]);
  for (const item of await items.all()) {
    const itemBox = await item.boundingBox();
    if (!itemBox) throw new Error('menu item has no layout box');
    expect(itemBox.x).toBeGreaterThanOrEqual(Math.max(menuBox.x, 0));
    expect(itemBox.y).toBeGreaterThanOrEqual(Math.max(menuBox.y, 0));
    expect(itemBox.x + itemBox.width).toBeLessThanOrEqual(
      Math.min(menuBox.x + menuBox.width, viewport.width),
    );
    expect(itemBox.y + itemBox.height).toBeLessThanOrEqual(
      Math.min(menuBox.y + menuBox.height, viewport.height),
    );
    expect(await labelLineCount(item)).toBe(1);
  }

  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
});

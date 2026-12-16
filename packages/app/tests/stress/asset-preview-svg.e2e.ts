import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TEXT_DOC_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import { uploadOverV1 } from '@inkeep/openknowledge-server/testing';
import type { Locator, Page } from '@playwright/test';
import { listingEntryPath, readBrainListing } from '../brain-listing.test-helper';
import { createSizedPngBuffer, escapeRegExp, expect, test, uniqueAssetName } from './_helpers';

const SIDEBAR = '[data-slot="sidebar-container"]';

function sizedSvg(padding = '', rootAttributes = ''): Buffer {
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"${rootAttributes}><rect width="64" height="64" fill="#2f6fde"/><circle cx="32" cy="32" r="20" fill="#f5b700"/>${padding}</svg>\n`,
  );
}

const VIEWBOX_ONLY_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60"><rect width="120" height="60" fill="#1f9d55"/></svg>\n',
);

interface NaturalSize {
  naturalWidth: number;
  naturalHeight: number;
}

interface BrainFile {
  name: string;
  mimeType: string;
  buffer: Buffer;
}

function treeRow(page: Page, name: string): Locator {
  return page.locator(SIDEBAR).getByRole('treeitem', { name, exact: true });
}

async function uploadListedFile(
  page: Page,
  baseURL: string,
  besidePage: string,
  file: BrainFile,
): Promise<string> {
  const path = await uploadOverV1(baseURL, file.buffer, {
    target: {
      kind: 'new',
      name: file.name,
      placement: 'parent_dir',
      parentDocumentPath: besidePage,
    },
  }).then((uploaded) => uploaded.path ?? '');
  expect(path, `the server stored ${file.name}`).not.toBe('');
  const rescan = await page.request.post('/api/test-rescan-files');
  expect(rescan.status(), 'the server indexed the project files from disk').toBe(200);
  const { items } = await readBrainListing(baseURL, { recursive: true });
  expect(items.map(listingEntryPath), `the server lists ${path}`).toContain(path);
  return path;
}

async function expectDrawnInViewer(page: Page, fileName: string): Promise<NaturalSize> {
  const viewer = page.getByRole('region', { name: fileName, exact: true });
  await expect(viewer, 'the asset viewer opened this file').toBeVisible();
  const image = viewer.getByRole('img', { name: fileName, exact: true });
  await expect(image, 'the asset viewer shows the file as an image').toBeVisible();
  await expect(image).toHaveCSS('opacity', '1');
  await expect
    .poll(() => image.evaluate((el: HTMLImageElement) => (el.complete ? el.naturalWidth : 0)), {
      message: 'the image decoded with a real natural size',
    })
    .toBeGreaterThan(0);
  await expect
    .poll(
      async () => {
        const box = await image.boundingBox();
        return box === null ? 0 : Math.min(box.width, box.height);
      },
      { message: 'the drawn image takes up space on the page' },
    )
    .toBeGreaterThan(0);
  await expect(viewer.getByRole('button', { name: 'Open file' })).toHaveCount(0);
  return image.evaluate((el: HTMLImageElement) => ({
    naturalWidth: el.naturalWidth,
    naturalHeight: el.naturalHeight,
  }));
}

test.describe('an image file opened in the asset viewer is drawn', () => {
  test('a sized SVG opened at its asset address is drawn at its own size, not as a file card', async ({
    page,
    workerServer,
  }) => {
    const runId = randomUUID().slice(0, 8);
    const name = uniqueAssetName('icon.svg', runId);
    const path = await uploadListedFile(page, workerServer.baseURL, `viewer-${runId}.md`, {
      name,
      mimeType: 'image/svg+xml',
      buffer: sizedSvg(),
    });
    expect(path).toBe(name);

    await page.goto(`/#/__asset__/${name}`);

    expect(await expectDrawnInViewer(page, name)).toEqual({ naturalWidth: 64, naturalHeight: 64 });
  });

  test('an SVG too large to open as text, clicked in the sidebar tree, is drawn as an image, not a file card', async ({
    page,
    workerServer,
  }) => {
    const runId = randomUUID().slice(0, 8);
    const folder = `svg-viewer-${runId}`;
    const name = uniqueAssetName('poster.svg', runId);
    const path = await uploadListedFile(
      page,
      workerServer.baseURL,
      `${folder}/viewer-${runId}.md`,
      {
        name,
        mimeType: 'image/svg+xml',
        buffer: sizedSvg(`<!--${'x'.repeat(TEXT_DOC_OPEN_BYTE_LIMIT)}-->`),
      },
    );
    expect(path).toBe(`${folder}/${name}`);

    await page.goto('/');
    const folderRow = treeRow(page, folder);
    await expect(folderRow).toBeVisible({ timeout: 30_000 });
    await folderRow.click();
    await expect(folderRow).toHaveAttribute('aria-expanded', 'true');
    await treeRow(page, name).click();
    await expect(page).toHaveURL(new RegExp(`#/__asset__/${escapeRegExp(`${folder}/${name}`)}$`));

    expect(await expectDrawnInViewer(page, name)).toEqual({ naturalWidth: 64, naturalHeight: 64 });
  });

  test('an SVG with only a viewBox opened at its asset address is drawn with a real size', async ({
    page,
    workerServer,
  }) => {
    const runId = randomUUID().slice(0, 8);
    const name = uniqueAssetName('banner.svg', runId);
    const path = await uploadListedFile(page, workerServer.baseURL, `viewer-${runId}.md`, {
      name,
      mimeType: 'image/svg+xml',
      buffer: VIEWBOX_ONLY_SVG,
    });
    expect(path).toBe(name);

    await page.goto(`/#/__asset__/${name}`);

    const drawn = await expectDrawnInViewer(page, name);
    expect(drawn.naturalHeight).toBeGreaterThan(0);
  });

  test('an SVG carrying script is drawn without running its script', async ({
    page,
    workerServer,
  }) => {
    const runId = randomUUID().slice(0, 8);
    const beacon = `/svg-script-beacon-${runId}`;
    const dialogs: string[] = [];
    const requests: string[] = [];
    page.on('dialog', async (dialog) => {
      dialogs.push(dialog.message());
      await dialog.dismiss();
    });
    page.on('request', (request) => {
      requests.push(new URL(request.url()).pathname);
    });
    const scripted = sizedSvg(
      `<script>fetch('${beacon}/script');alert('svg-script-${runId}')</script>`,
      ` onload="fetch('${beacon}/onload');alert('svg-onload-${runId}')"`,
    );
    const svgSignals = () => ({
      requests: requests.filter((p) => p.startsWith(beacon) && p !== `${beacon}/control`),
      dialogs: dialogs.filter((message) => message !== `control-${runId}`),
    });
    const name = uniqueAssetName('scripted.svg', runId);
    const path = await uploadListedFile(page, workerServer.baseURL, `viewer-${runId}.md`, {
      name,
      mimeType: 'image/svg+xml',
      buffer: scripted,
    });
    expect(path).toBe(name);

    await page.goto(`/#/__asset__/${name}`);
    expect(await expectDrawnInViewer(page, name)).toEqual({ naturalWidth: 64, naturalHeight: 64 });

    await page.evaluate(
      async ({ controlPath, controlMessage }) => {
        await fetch(controlPath).catch(() => undefined);
        alert(controlMessage);
      },
      { controlPath: `${beacon}/control`, controlMessage: `control-${runId}` },
    );
    await expect
      .poll(() => requests.includes(`${beacon}/control`), {
        message: 'the request recorder sees a fetch from the page',
      })
      .toBe(true);
    await expect
      .poll(() => dialogs.includes(`control-${runId}`), {
        message: 'the dialog recorder sees an alert from the page',
      })
      .toBe(true);

    expect(svgSignals()).toEqual({ requests: [], dialogs: [] });

    const { projectId: brainId } = (await (
      await page.request.get('/v1/brains/local/bootstrap')
    ).json()) as {
      projectId: string;
    };
    const assetAddress = `/v1/brains/${brainId}/assets/download?path=${encodeURIComponent(name)}`;
    const drawnFrom = await page
      .getByRole('region', { name, exact: true })
      .getByRole('img', { name, exact: true })
      .getAttribute('src');
    expect(drawnFrom, 'the viewer draws the SVG from its asset address').toMatch(
      new RegExp(`^${escapeRegExp(assetAddress)}(?:&etag=[^&#]+)?$`),
    );
    await page.goto(new URL(drawnFrom ?? '', page.url()).href);
    expect(svgSignals()).toEqual({ requests: [], dialogs: [] });

    const scriptedDocument = `/svg-script-document-${runId}.svg`;
    await page.route(
      (url) => url.pathname === scriptedDocument,
      (route) => route.fulfill({ contentType: 'image/svg+xml', body: scripted }),
    );
    await page.goto(scriptedDocument);
    await expect
      .poll(svgSignals, {
        message: 'the same SVG opened as a page runs its script and its onload handler',
      })
      .toEqual({
        requests: expect.arrayContaining([`${beacon}/script`, `${beacon}/onload`]),
        dialogs: expect.arrayContaining([`svg-script-${runId}`, `svg-onload-${runId}`]),
      });
  });

  test('a PNG opened at its asset address is drawn at its own size', async ({
    page,
    workerServer,
  }) => {
    const runId = randomUUID().slice(0, 8);
    const name = uniqueAssetName('photo.png', runId);
    const path = await uploadListedFile(page, workerServer.baseURL, `viewer-${runId}.md`, {
      name,
      mimeType: 'image/png',
      buffer: createSizedPngBuffer(64, 64),
    });
    expect(path).toBe(name);

    await page.goto(`/#/__asset__/${name}`);

    expect(await expectDrawnInViewer(page, name)).toEqual({ naturalWidth: 64, naturalHeight: 64 });
  });
});

test.describe('an address naming a listed SVG opens its file preview', () => {
  const writtenPaths: string[] = [];

  test.afterEach(({ workerServer }) => {
    for (const rel of writtenPaths.splice(0)) {
      rmSync(join(workerServer.contentDir, rel), { recursive: true, force: true });
    }
  });

  test('a fresh load at a listed SVG page address lands on its file preview', async ({
    page,
    workerServer,
  }) => {
    const runId = randomUUID().slice(0, 8);
    const name = uniqueAssetName('arch.svg', runId);
    const path = await uploadListedFile(page, workerServer.baseURL, `address-${runId}.md`, {
      name,
      mimeType: 'image/svg+xml',
      buffer: sizedSvg(),
    });
    expect(path).toBe(name);

    await page.goto(`/#/${name}`);

    await expect(page).toHaveURL(new RegExp(`#/__asset__/${escapeRegExp(name)}$`));
    expect(await expectDrawnInViewer(page, name)).toEqual({ naturalWidth: 64, naturalHeight: 64 });
  });

  test('a hash change from an open page to a nested listed SVG address lands on its file preview', async ({
    page,
    workerServer,
    api,
  }) => {
    const runId = randomUUID().slice(0, 8);
    const folder = `svg-address-${runId}`;
    const pageName = `${folder}/notes-${runId}`;
    const heading = `Notes ${runId}`;
    await api.createPage(`${pageName}.md`);
    await api.replaceDoc(pageName, `# ${heading}\n`);
    const name = uniqueAssetName('flow.svg', runId);
    const path = await uploadListedFile(page, workerServer.baseURL, `${pageName}.md`, {
      name,
      mimeType: 'image/svg+xml',
      buffer: sizedSvg(),
    });
    expect(path).toBe(`${folder}/${name}`);
    await page.goto(`/#/${pageName}.md`);
    await expect(page.getByRole('heading', { name: heading })).toBeVisible();

    await page.evaluate((address) => {
      window.location.hash = address;
    }, `#/${path}`);

    await expect(page).toHaveURL(new RegExp(`#/__asset__/${escapeRegExp(path)}$`));
    expect(await expectDrawnInViewer(page, name)).toEqual({ naturalWidth: 64, naturalHeight: 64 });
  });

  test('a listed text file whose bytes are not text keeps its address and says why it is not shown as text', async ({
    page,
    workerServer,
  }) => {
    const runId = randomUUID().slice(0, 8);
    const name = `latin1-${runId}.txt`;
    writtenPaths.push(name);
    writeFileSync(
      join(workerServer.contentDir, name),
      Buffer.from(`Grüße aus Köln ${runId}\n`, 'latin1'),
    );
    const rescan = await page.request.post('/api/test-rescan-files');
    expect(rescan.status(), 'the server indexed the project files from disk').toBe(200);
    const { items } = await readBrainListing(workerServer.baseURL, { recursive: true });
    expect(
      items.filter((item) => listingEntryPath(item) === name).map((item) => item.kind),
      `the server lists ${name} as a stored file`,
    ).toEqual(['asset']);

    await page.goto(`/#/${name}`);

    await expect(page.getByTestId('not-text-note').filter({ visible: true })).toContainText(name);
    await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(name)}$`));
  });
});

test.describe('an address naming a listed PNG opens its file preview', () => {
  test('a fresh load at a listed PNG page address lands on its file preview', async ({
    page,
    workerServer,
  }) => {
    const runId = randomUUID().slice(0, 8);
    const name = uniqueAssetName('photo.png', runId);
    const path = await uploadListedFile(page, workerServer.baseURL, `address-${runId}.md`, {
      name,
      mimeType: 'image/png',
      buffer: createSizedPngBuffer(64, 64),
    });
    expect(path).toBe(name);

    await page.goto(`/#/${name}`);

    await expect(page).toHaveURL(new RegExp(`#/__asset__/${escapeRegExp(name)}$`));
    expect(await expectDrawnInViewer(page, name)).toEqual({ naturalWidth: 64, naturalHeight: 64 });
  });
});

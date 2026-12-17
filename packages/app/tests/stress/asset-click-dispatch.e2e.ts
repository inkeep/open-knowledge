import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import {
  assetPathOf,
  createPngBuffer,
  escapeRegExp,
  expect,
  runsOnConvergedHost,
  test,
  uniqueAssetName,
  uploadStored,
  waitForActiveEditor,
  waitForActiveProviderSynced as waitForProvider,
} from './_helpers';

async function getSourceText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const provider = window.__activeProvider;
    return provider?.document?.getText('source')?.toString() ?? '';
  });
}

async function dropFileIntoEditor(
  page: Page,
  documentPath: string,
  bytes: number[],
  filename: string,
  mime: string,
): Promise<void> {
  await waitForActiveEditor(page, documentPath);
  await page.evaluate(
    ({ bytes: byteArr, filename: fn, mime: mt }) => {
      const active = (window as unknown as { __activeEditor?: { view?: { dom?: HTMLElement } } })
        .__activeEditor;
      const editor = active?.view?.dom ?? null;
      if (!editor) throw new Error('no active editor (window.__activeEditor.view.dom)');
      const file = new File([new Uint8Array(byteArr)], fn, { type: mt });
      const dt = new DataTransfer();
      dt.items.add(file);
      const rect = editor.getBoundingClientRect();
      const cx = rect.left + Math.floor(rect.width / 2);
      const cy = rect.top + Math.floor(rect.height / 2);
      editor.dispatchEvent(
        new DragEvent('dragover', {
          dataTransfer: dt,
          bubbles: true,
          cancelable: true,
          clientX: cx,
          clientY: cy,
        }),
      );
      editor.dispatchEvent(
        new DragEvent('drop', {
          dataTransfer: dt,
          bubbles: true,
          cancelable: true,
          clientX: cx,
          clientY: cy,
        }),
      );
    },
    { bytes, filename, mime },
  );
}

const BOARD_LINK_STATE = runsOnConvergedHost() ? 'resolved' : 'asset';

const ownedContentPaths: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentPaths.splice(0)) rmSync(path, { force: true });
});

function writeEmptyBoard(contentDir: string, runId: string): string {
  const board = `board-${runId}.excalidraw`;
  ownedContentPaths.push(join(contentDir, board));
  writeFileSync(
    join(contentDir, board),
    JSON.stringify({ type: 'excalidraw', version: 2, elements: [], appState: {}, files: {} }),
  );
  return board;
}

async function clickLinkAndExpectBoard(
  page: Page,
  documentPath: string,
  linkSelector: string,
  board: string,
): Promise<void> {
  await page.goto(`/#/${documentPath}.md`);
  await waitForProvider(page);
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
  await expect(page.locator(`[data-resolution-state="${BOARD_LINK_STATE}"]`).first()).toBeVisible({
    timeout: 10_000,
  });

  await page.click(linkSelector);

  await expect.poll(async () => page.evaluate(() => window.location.hash)).toBe(`#/${board}`);
  await expect(page.getByRole('region', { name: 'Excalidraw canvas' })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByTestId('asset-preview-open-as-text')).toHaveCount(0);
}

const TINY_PDF_SOURCE = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj
xref
0 4
0000000000 65535 f
0000000010 00000 n
0000000050 00000 n
0000000090 00000 n
trailer<</Size 4/Root 1 0 R>>
startxref
140
%%EOF`;

test.describe('asset-click dispatcher — P9 E2E scenarios (SPEC 2026-04-23)', () => {
  let documentPath: string;
  let runId: string;
  let tinyPng: number[];
  let tinyPdf: number[];

  test.beforeEach(async ({ page, api }) => {
    runId = randomUUID().slice(0, 8);
    tinyPng = Array.from(createPngBuffer(`asset-click-dispatch-${runId}`));
    tinyPdf = Array.from(Buffer.from(`${TINY_PDF_SOURCE}\n%${runId}\n`, 'utf-8'));
    documentPath = `asset-dispatch-${runId}`;
    await api.createPage(`${documentPath}.md`);
    await api.replaceDoc(documentPath, '# Dispatch test\n');
    await page.goto(`/#/${documentPath}.md`);
    await waitForProvider(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
    await page.click('.ProseMirror:not(.composer-prosemirror) h1');
  });

  test('P9.1: post-reload `![[file.pdf]]` renders as a File row via WikiEmbedFile (no link chip)', async ({
    page,
    api,
    workerServer,
  }) => {
    const pdfPath = join(workerServer.contentDir, 'meeting.pdf');
    ownedContentPaths.push(pdfPath);
    writeFileSync(pdfPath, Buffer.from(tinyPdf));

    await api.replaceDoc(documentPath, `# Source\n\n![[meeting.pdf]]\n`);
    await page.goto(`/#/${documentPath}.md`);
    await waitForProvider(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');

    const fileRow = page.locator('.ok-file-attachment').first();
    await fileRow.waitFor({ state: 'visible', timeout: 5_000 });

    const pdfChip = page.locator('span[data-link]').filter({ hasText: 'meeting.pdf' });
    await expect(pdfChip).toHaveCount(0);

    const pdfWrapper = page.locator('.ok-pdf');
    await expect(pdfWrapper).toHaveCount(0);
  });

  test('P9.9: [[foo]] wiki-link chip — bare click does NOT fire dispatcher (regression guard)', async ({
    page,
    api,
    context,
  }) => {
    const targetDoc = `foo-target-${randomUUID().slice(0, 8)}`;
    await api.createPage(`${targetDoc}.md`);
    await api.replaceDoc(targetDoc, '# Target\n');
    await api.replaceDoc(documentPath, `# Source\n\n[[${targetDoc}]]\n`);

    await page.goto(`/#/${documentPath}.md`);
    await waitForProvider(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');

    const chip = page.locator('[data-wiki-link]').first();
    await chip.waitFor({ state: 'visible', timeout: 5_000 });
    await chip.click();

    const openedPage = await context.waitForEvent('page', { timeout: 1_000 }).catch(() => null);
    expect(openedPage).toBeNull();
  });

  test('a text file whose bytes are not text opens to its file card, and a text file still opens in the editor', async ({
    page,
    workerServer,
  }) => {
    const run = randomUUID().slice(0, 8);
    for (const name of [`nul-${run}.txt`, `latin1-${run}.txt`, `plain-${run}.txt`]) {
      ownedContentPaths.push(join(workerServer.contentDir, name));
    }
    const nul = Buffer.alloc(9000, 0x61);
    nul[7999] = 0x00;
    writeFileSync(join(workerServer.contentDir, `nul-${run}.txt`), nul);
    writeFileSync(
      join(workerServer.contentDir, `latin1-${run}.txt`),
      Buffer.from(`Grüße aus Köln ${run}\n`, 'latin1'),
    );
    writeFileSync(join(workerServer.contentDir, `plain-${run}.txt`), `plain text ${run}\n`);

    for (const name of [`nul-${run}.txt`, `latin1-${run}.txt`]) {
      await page.goto(`/#/${name}`);
      await expect(page.getByRole('button', { name: 'Download' })).toBeVisible({ timeout: 10_000 });
      await expect(page.getByText(name, { exact: true }).last()).toBeVisible();
      await expect(page.getByTestId('asset-preview-open-as-text')).toHaveCount(0);
      await expect(page.locator('.cm-editor')).toHaveCount(0);
    }

    await page.goto(`/#/plain-${run}.txt`);
    await expect(page.locator('.cm-content').first()).toContainText(`plain text ${run}`, {
      timeout: 10_000,
    });
  });

  test('P9.10c: bare click on a markdown link to an Excalidraw board opens the board canvas', async ({
    page,
    api,
    workerServer,
  }) => {
    const board = writeEmptyBoard(workerServer.contentDir, runId);
    await api.replaceDoc(documentPath, `# Board link test\n\nSee [the board](./${board}).\n`);

    await clickLinkAndExpectBoard(page, documentPath, 'span[data-link]', board);
  });

  test('P9.10d: bare click on a wiki link to an Excalidraw board opens the board canvas', async ({
    page,
    api,
    workerServer,
  }) => {
    const board = writeEmptyBoard(workerServer.contentDir, runId);
    await api.replaceDoc(documentPath, `# Board link test\n\nSee [[${board}]].\n`);

    await clickLinkAndExpectBoard(page, documentPath, '[data-wiki-link]', board);
  });

  test('P9.10e: one Back after a link opens an Excalidraw board returns to the note', async ({
    page,
    api,
    workerServer,
  }) => {
    const board = writeEmptyBoard(workerServer.contentDir, runId);
    await api.replaceDoc(documentPath, `# Board link test\n\nSee [[${board}]].\n`);
    await clickLinkAndExpectBoard(page, documentPath, '[data-wiki-link]', board);

    await page.goBack();

    await expect
      .poll(async () => page.evaluate(() => window.location.hash))
      .toBe(`#/${documentPath}.md`);
    await expect(page.getByRole('heading', { level: 1, name: 'Board link test' })).toBeVisible();
  });

  test('P9.11: inline image click is a no-op (regression guard — dispatcher does not fire)', async ({
    page,
  }) => {
    const pngName = uniqueAssetName('photo.png', runId);
    await dropFileIntoEditor(page, documentPath, tinyPng, pngName, 'image/png');

    await expect.poll(async () => await getSourceText(page), { timeout: 5_000 }).toContain(pngName);

    const img = page.locator(`.ProseMirror img[src*="${pngName}"]`).first();
    await img.waitFor({ state: 'visible', timeout: 5_000 });

    await img.click();
    const openedPage = await page
      .context()
      .waitForEvent('page', { timeout: 1_000 })
      .catch(() => null);
    expect(openedPage).toBeNull();
  });

  test('P9.15: path-escape `../..` does NOT open a new tab (renderer refuses)', async ({
    page,
    api,
    context,
  }) => {
    await api.replaceDoc(
      documentPath,
      `# Escape attempt\n\n[evil](../../etc/config.pdf) should refuse.\n`,
    );
    await page.goto(`/#/${documentPath}.md`);
    await waitForProvider(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');

    await page.click('span[data-link]');
    const openedPage = await context.waitForEvent('page', { timeout: 1_000 }).catch(() => null);
    expect(openedPage).toBeNull();
  });

  test('P9.17: subdirectory PNG drop — rendered <img> actually loads (naturalWidth > 0)', async ({
    page,
    api,
  }) => {
    const subdirDoc = `docs/sub-${randomUUID().slice(0, 6)}/notes`;
    await api.createPage(`${subdirDoc}.md`);
    await api.replaceDoc(subdirDoc, '# Subdir doc\n');
    await page.goto(`/#/${subdirDoc}.md`);
    await waitForProvider(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
    await page.click('.ProseMirror:not(.composer-prosemirror)');

    const pngName = uniqueAssetName('photo.png', runId);
    await dropFileIntoEditor(page, subdirDoc, tinyPng, pngName, 'image/png');

    await expect.poll(async () => await getSourceText(page), { timeout: 5_000 }).toContain(pngName);

    const img = page.locator(`.ProseMirror img[src*="${pngName}"]`).first();
    await img.waitFor({ state: 'attached', timeout: 5_000 });

    await expect
      .poll(
        async () => {
          return await img.evaluate((el) => (el as HTMLImageElement).naturalWidth);
        },
        { timeout: 5_000, message: 'Subdir-doc PNG drop must render (bytes decoded)' },
      )
      .toBeGreaterThan(0);
  });

  test('P9.18: subdirectory PDF drop serves application/pdf inline through the serve middleware', async ({
    page,
    api,
  }) => {
    const subdirDoc = `docs/sub-${randomUUID().slice(0, 6)}/notes`;
    await api.createPage(`${subdirDoc}.md`);
    await api.replaceDoc(subdirDoc, '# Subdir doc\n');
    await page.goto(`/#/${subdirDoc}.md`);
    await waitForProvider(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
    await page.click('.ProseMirror:not(.composer-prosemirror)');

    const pdfName = uniqueAssetName('doc.pdf', runId);
    const stored = uploadStored(page);
    await dropFileIntoEditor(page, subdirDoc, tinyPdf, pdfName, 'application/pdf');

    await expect.poll(async () => await getSourceText(page), { timeout: 5_000 }).toContain(pdfName);

    await expect
      .poll(async () => await getSourceText(page), { timeout: 30_000 })
      .toContain(`![[${subdirDoc}.assets/${pdfName}]]`);

    const expectedHref = `/${subdirDoc}.assets/${pdfName}`;

    await stored;
    const res = await page.request.get(expectedHref);
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type'] ?? '').toMatch(/^application\/pdf/);
    expect(res.headers()['content-disposition']).toBe('inline');
    expect(res.headers()['x-content-type-options']).toBe('nosniff');
  });

  test.describe(() => {
    test.skip(
      true,
      'CI-only flake (passes 3/3 locally, fails 3/3 in CI parallel workers since the 2026-05-18T13:46Z cap-blow window). Was 4.8s in last green; now 9.7s+ in CI suggests parallel-worker state pollution. See issue #1056.',
    );

    test('P9.20: `.md` drop with case-preserved basename — chip resolves against existing doc', async ({
      page,
      api,
    }) => {
      const existingBasename = `CaseCheck${randomUUID().slice(0, 6)}`;
      await api.createPage(`${existingBasename}.md`);
      await api.replaceDoc(existingBasename, '# Target doc\n');

      await dropFileIntoEditor(
        page,
        documentPath,
        Array.from(Buffer.from(`# ${existingBasename}\n`, 'utf-8')),
        `${existingBasename}.md`,
        'text/markdown',
      );

      await expect
        .poll(async () => await getSourceText(page), { timeout: 5_000 })
        .toContain(existingBasename);

      const chip = page.locator('[data-wiki-link]').first();
      await chip.waitFor({ state: 'visible', timeout: 5_000 });

      await chip.hover();

      await expect(page.getByText('Wiki link').first()).toBeVisible({ timeout: 5_000 });
      await expect(page.getByText('Page not found')).not.toBeVisible();
    });
  });

  test('P9.21: `.m4v` drop renders through Video JSX + server serves video/mp4 inline (2026-04-24b)', async ({
    page,
    api,
  }) => {
    const subdirDoc = `docs/sub-${randomUUID().slice(0, 6)}/notes`;
    await api.createPage(`${subdirDoc}.md`);
    await api.replaceDoc(subdirDoc, '# Video doc\n');
    await page.goto(`/#/${subdirDoc}.md`);
    await waitForProvider(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
    await page.click('.ProseMirror:not(.composer-prosemirror)');

    const TINY_M4V_BYTES = Array.from(
      Buffer.concat([
        Buffer.from([0, 0, 0, 0x18]),
        Buffer.from('ftypM4V '),
        Buffer.alloc(8, 0),
        Buffer.from(runId, 'utf-8'),
      ]),
    );
    const m4vName = uniqueAssetName('clip.m4v', runId);
    const stored = uploadStored(page);
    await dropFileIntoEditor(page, subdirDoc, TINY_M4V_BYTES, m4vName, 'video/mp4');

    await expect.poll(async () => await getSourceText(page), { timeout: 5_000 }).toContain(m4vName);
    const text = await getSourceText(page);
    expect(text).toMatch(
      new RegExp(`<video\\s+src="/docs/sub-[^/]+/notes\\.assets/${escapeRegExp(m4vName)}"`),
    );
    expect(text).not.toMatch(/controls(=|\s|\/>|>)/);

    const videoEl = page.locator(`.ProseMirror video[src*="/${m4vName}"]`).first();
    await videoEl.waitFor({ state: 'visible', timeout: 5_000 });
    const src = await videoEl.getAttribute('src');
    expect(assetPathOf(src ?? '')).toMatch(
      new RegExp(`^/docs/sub-[^/]+/notes\\.assets/${escapeRegExp(m4vName)}$`),
    );

    await stored;
    const res = await page.request.get(src ?? '');
    expect(res.status()).toBe(200);
    expect(res.headers()['content-disposition']).toBe('inline');
    expect(res.headers()['x-content-type-options']).toBe('nosniff');
    expect(res.headers()['content-type'] ?? '').toMatch(/^video\/mp4/);
  });

  test('P9.22: missing asset URL returns 404, not the SPA fallback editor shell (2026-04-24b)', async ({
    page,
  }) => {
    const res = await page.request.get('/definitely-not-there.m4v');
    expect(res.status()).toBe(404);
    const contentType = res.headers()['content-type'] ?? '';
    expect(contentType).not.toMatch(/^text\/html/);
    const body = await res.text();
    expect(body).not.toContain('id="root"');
  });
});

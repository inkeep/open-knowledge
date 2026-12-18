import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import {
  createPngBuffer,
  escapeRegExp,
  expect,
  test,
  uniqueAssetName,
  uploadStored,
  waitForActiveEditor,
  waitForActiveProviderSynced as waitForProvider,
} from './_helpers';

async function dropFileIntoEditor(
  page: Page,
  documentPath: string,
  buffer: number[],
  filename: string,
  mime: string,
): Promise<void> {
  await waitForActiveEditor(page, documentPath);
  await page.evaluate(
    ({ bytes, name, type }) => {
      const active = (window as unknown as { __activeEditor?: { view?: { dom?: HTMLElement } } })
        .__activeEditor;
      const editor = active?.view?.dom ?? null;
      if (!editor) throw new Error('no active editor (window.__activeEditor.view.dom)');
      const file = new File([new Uint8Array(bytes)], name, { type });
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
    { bytes: buffer, name: filename, type: mime },
  );
}

async function getSourceText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const provider = window.__activeProvider;
    return provider?.document?.getText('source')?.toString() ?? '';
  });
}

const FAKE_PDF_HEADER = '%PDF-1.4\n%fake pdf bytes for e2e test\n';

test.describe('asset-embed — drop UX (SPEC §6 FR-1, FR-1a, FR-2, FR-8)', () => {
  let documentPath: string;
  let runId: string;
  let tinyPng: number[];
  const assetSrc = (name: string) => escapeRegExp(`${documentPath}.assets/${name}`);

  test.beforeEach(async ({ page, api }) => {
    runId = randomUUID().slice(0, 8);
    documentPath = `asset-embed-${runId}`;
    tinyPng = Array.from(createPngBuffer(`asset-embed-${runId}`));
    await api.createPage(`${documentPath}.md`);
    await api.replaceDoc(documentPath, '# Test\n');
    await page.goto(`/#/${documentPath}.md`);
    await waitForProvider(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
    await page.click('.ProseMirror:not(.composer-prosemirror)');
  });

  test('P1.1: drop a PDF → server stores + Y.Text contains ![[<page>.assets/draft.pdf]]', async ({
    page,
  }) => {
    const pdfName = uniqueAssetName('draft.pdf', runId);
    const pdfBytes = Array.from(Buffer.from(`${FAKE_PDF_HEADER}%${runId}\n`, 'utf-8'));
    const stored = uploadStored(page);
    await dropFileIntoEditor(page, documentPath, pdfBytes, pdfName, 'application/pdf');

    await expect
      .poll(async () => await getSourceText(page), { timeout: 5_000 })
      .toContain(`![[${documentPath}.assets/${pdfName}]]`);
    await stored;
  });

  test('P1.2: drop a CSV (FILE_ATTACHMENT_EXTENSIONS) → emits as ![[<page>.assets/data.csv]] wikilink', async ({
    page,
  }) => {
    const csvName = uniqueAssetName('data.csv', runId);
    const csvBytes = Array.from(Buffer.from(`a,b,c\n1,2,3\n${runId},4,5\n`, 'utf-8'));
    const stored = uploadStored(page);
    await dropFileIntoEditor(page, documentPath, csvBytes, csvName, 'text/csv');

    await expect
      .poll(async () => await getSourceText(page), { timeout: 5_000 })
      .toContain(`![[${documentPath}.assets/${csvName}]]`);
    await stored;
  });

  test('a Markdown file dropped twice under one name links each drop to the page name the server stored', async ({
    page,
  }) => {
    const mdName = uniqueAssetName('notes.md', runId);
    const firstPage = `${documentPath}.assets/${mdName.replace(/\.md$/, '')}`;
    const secondPage = `${firstPage}-1`;
    const bytesOf = (text: string) => Array.from(Buffer.from(text, 'utf-8'));

    await dropFileIntoEditor(
      page,
      documentPath,
      bytesOf(`# First ${runId}\n`),
      mdName,
      'text/markdown',
    );
    await expect.poll(async () => await getSourceText(page)).toContain(`[[${firstPage}.md]]`);

    await dropFileIntoEditor(
      page,
      documentPath,
      bytesOf(`# Second ${runId}\n`),
      mdName,
      'text/markdown',
    );
    await expect.poll(async () => await getSourceText(page)).toContain(`[[${secondPage}.md]]`);
    expect((await getSourceText(page)).split(`[[${firstPage}.md]]`)).toHaveLength(2);
  });

  test('P3.1: same PNG dropped twice → second drop dedups, single file on disk', async ({
    page,
    workerServer,
  }) => {
    const pngName = uniqueAssetName('shot.png', runId);
    const collisionName = pngName.replace(/\.png$/, '-1.png');

    const firstStored = uploadStored(page);
    await dropFileIntoEditor(page, documentPath, tinyPng, pngName, 'image/png');
    await expect
      .poll(async () => await getSourceText(page), { timeout: 5_000 })
      .toMatch(new RegExp(`<img\\s+src="/?${assetSrc(pngName)}"`));
    await firstStored;

    await dropFileIntoEditor(page, documentPath, tinyPng, pngName, 'image/png');

    await expect
      .poll(
        async () => {
          const text = await getSourceText(page);
          return (text.match(new RegExp(`<img\\s+[^>]*src="/?${assetSrc(pngName)}"`, 'g')) ?? [])
            .length;
        },
        { timeout: 5_000 },
      )
      .toBeGreaterThanOrEqual(2);
    const text = await getSourceText(page);
    expect(text).not.toContain(collisionName);
    expect(existsSync(join(workerServer.contentDir, `${documentPath}.assets`, collisionName))).toBe(
      false,
    );
  });

  test('P1.1-paste: a PNG pasted on a brain on this computer uploads through the /v1 upload family and embeds', async ({
    page,
    workerServer,
  }) => {
    const pngName = uniqueAssetName('shot.png', runId);
    const sent: { method: string; path: string; body: unknown }[] = [];
    page.on('request', (request) => {
      const { pathname } = new URL(request.url());
      if (!/\/v1\/brains\/[^/]+\/uploads/.test(pathname)) return;
      const body = request.method() === 'POST' ? request.postDataJSON() : null;
      sent.push({ method: request.method(), path: pathname, body });
    });
    await waitForActiveEditor(page, documentPath);
    const stored = uploadStored(page);
    await page.evaluate(
      ({ bytes, name, type }) => {
        const active = (window as unknown as { __activeEditor?: { view?: { dom?: HTMLElement } } })
          .__activeEditor;
        const editor = active?.view?.dom ?? null;
        if (!editor) throw new Error('no active editor (window.__activeEditor.view.dom)');
        const file = new File([new Uint8Array(bytes)], name, { type });
        const dt = new DataTransfer();
        dt.items.add(file);
        editor.dispatchEvent(
          new ClipboardEvent('paste', {
            clipboardData: dt,
            bubbles: true,
            cancelable: true,
          }),
        );
      },
      { bytes: tinyPng, name: pngName, type: 'image/png' },
    );

    await expect
      .poll(async () => await getSourceText(page), { timeout: 5_000 })
      .toMatch(new RegExp(`<img\\s+src="/?${assetSrc(pngName)}"`));
    await expect
      .poll(() => sent.map(({ method, path }) => `${method} ${path.replace(/[^/]+$/, '')}`))
      .toEqual([
        expect.stringMatching(/^POST \/v1\/brains\/[^/]+\/$/),
        expect.stringMatching(/^PUT \/v1\/brains\/[^/]+\/uploads\/[^/]+\/parts\/$/),
        expect.stringMatching(/^POST \/v1\/brains\/[^/]+\/uploads\/[^/]+\/$/),
      ]);
    expect(sent[0]?.body).toMatchObject({
      target: {
        kind: 'new',
        name: pngName,
        naming: 'paste',
        parentDocumentPath: `${documentPath}.md`,
      },
    });
    await stored;
    expect([
      ...readFileSync(join(workerServer.contentDir, `${documentPath}.assets`, pngName)),
    ]).toEqual(tinyPng);
  });

  test('SVG drop emits as <img> JSX (image extension; NFR-3 sniff-fallback path)', async ({
    page,
  }) => {
    const svgName = uniqueAssetName('diagram.svg', runId);
    const svgBytes = Array.from(
      Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><rect id="${runId}"/></svg>`, 'utf-8'),
    );
    const stored = uploadStored(page);
    await dropFileIntoEditor(page, documentPath, svgBytes, svgName, 'image/svg+xml');
    await expect
      .poll(async () => await getSourceText(page), { timeout: 5_000 })
      .toMatch(new RegExp(`<img\\s+src="/?${assetSrc(svgName)}"`));
    await stored;
  });
});

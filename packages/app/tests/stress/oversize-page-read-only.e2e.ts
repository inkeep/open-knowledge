import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DOCUMENT_OPEN_BYTE_LIMIT,
  LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT,
} from '@inkeep/openknowledge-core';
import { ASSET_TEXT_MAX_BYTES, type FilePage } from '@inkeep/openknowledge-core/schemas/api';
import type { Page } from '@playwright/test';
import { isBrainTreeListing } from '../brain-listing.test-helper';
import { expect, placeCaretAtEndOfText, test, waitForActiveEditor } from './_helpers';

const ownedContentPaths: string[] = [];

const trimmedPageTest = test.extend<{ trimmedPage: { run: string; file: string } }>({
  trimmedPage: async ({ page, request, workerServer }, use) => {
    const run = randomUUID().slice(0, 8);
    const file = join(workerServer.contentDir, `trimmed-${run}.md`);
    await use({ run, file });
    await page.close();
    await request.post('/api/test-settle', { failOnStatusCode: true });
    rmSync(file, { force: true });
  },
});

test.afterEach(async ({ workerServer }, testInfo) => {
  for (const path of ownedContentPaths.splice(0)) rmSync(path, { force: true });
  if (testInfo.status === testInfo.expectedStatus) return;
  const attachments: Promise<void>[] = [];
  if (workerServer.serverLogPath !== undefined) {
    attachments.push(
      testInfo.attach('oversize-worker-server-output', {
        path: workerServer.serverLogPath,
        contentType: 'text/plain',
      }),
    );
  }
  if (workerServer.serverLifetimeHistory !== undefined) {
    attachments.push(
      testInfo.attach('oversize-worker-server-lifetime', {
        body: JSON.stringify(workerServer.serverLifetimeHistory(), null, 2),
        contentType: 'application/json',
      }),
    );
  }
  await Promise.all(attachments);
});

const KIB = 1024;

function markdownOfBytes(byteLength: number, marker: string): string {
  const head = `# ${marker}\n\n`;
  const line = 'Oversize page body line for the read-only view.\n';
  let body = '';
  while (head.length + body.length + line.length <= byteLength) body += line;
  return `${head}${body}${'x'.repeat(byteLength - head.length - body.length)}`;
}

function readPublishedFile(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

function treeRow(page: Page, fileName: string) {
  return page.getByRole('treeitem', { name: fileName, exact: true });
}

const pageEditor = (page: Page) => page.locator('.ProseMirror:not(.composer-prosemirror)');

test.describe('a local page over the editing line', () => {
  test('a 600 KiB page opens read-only with its text, from the sidebar and from its address', async ({
    page,
    workerServer,
  }) => {
    const run = randomUUID().slice(0, 8);
    const documentPath = `oversize-${run}`;
    const marker = `Oversize marker ${run}`;
    const markdown = markdownOfBytes(600 * KIB, marker);
    expect(Buffer.byteLength(markdown)).toBeGreaterThan(DOCUMENT_OPEN_BYTE_LIMIT);
    expect(Buffer.byteLength(markdown)).toBeLessThanOrEqual(ASSET_TEXT_MAX_BYTES);
    const path = join(workerServer.contentDir, `${documentPath}.md`);
    ownedContentPaths.push(path);
    writeFileSync(path, markdown);

    await page.goto('/');
    await treeRow(page, `${documentPath}.md`).click({ timeout: 15_000 });
    const note = page.getByTestId('read-only-edit-limit-note').filter({ visible: true });
    await expect(note).toBeVisible({ timeout: 15_000 });
    await expect(note).toContainText(`${documentPath}.md`);
    await expect(page.locator('[data-text-viewer] .cm-content').first()).toContainText(marker, {
      timeout: 15_000,
    });
    await expect(pageEditor(page)).toHaveCount(0);

    await page.goto('/');
    await page.goto(`/#/${documentPath}.md`);
    await expect(
      page.getByTestId('read-only-edit-limit-note').filter({ visible: true }),
    ).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-text-viewer] .cm-content').first()).toContainText(marker, {
      timeout: 15_000,
    });
    await expect(page.getByText('This cloud page exceeds')).toHaveCount(0);
  });

  test('an open read-only text file shows changes written to disk', async ({
    page,
    workerServer,
  }) => {
    const fileName = `readings-${randomUUID()}.txt`;
    const path = join(workerServer.contentDir, fileName);
    ownedContentPaths.push(path);
    const body = 'Sample reading\n'.repeat(41_000);
    writeFileSync(path, `First reading\n${body}`);

    await page.goto('/');
    await treeRow(page, fileName).click();
    await expect(page.getByTestId('read-only-edit-limit-note')).toContainText(fileName);
    const viewer = page.getByRole('textbox', { name: fileName, exact: true });
    await expect(viewer.getByText('First reading', { exact: true })).toBeVisible();
    const documentStart = await page.evaluate(() => performance.timeOrigin);

    writeFileSync(path, `Updated reading\n${body}`);
    await expect(viewer.getByText('Updated reading', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStart);
  });

  test('an open read-only Markdown page shows a disk edit where the reader is looking', async ({
    page,
    workerServer,
  }) => {
    const fileName = `field-notes-${randomUUID()}.md`;
    const path = join(workerServer.contentDir, fileName);
    ownedContentPaths.push(path);
    const linesPerHalf = 20_000;
    const half = 'Observation recorded.\n'.repeat(linesPerHalf);
    const original = 'Middle reading one';
    const updated = 'Middle reading two';
    const content = `Start of field notes\n${half}${original}\n${half}`;
    writeFileSync(path, content);

    await page.goto('/');
    await treeRow(page, fileName).click();
    await expect(page.getByTestId('read-only-edit-limit-note')).toContainText(fileName);
    const viewer = page.getByRole('textbox', { name: fileName, exact: true });
    await expect(viewer.getByText('Start of field notes', { exact: true })).toBeVisible();
    await viewer.press('ControlOrMeta+Alt+g');
    const lineNumber = page.getByRole('textbox', { name: /Go to line/ });
    await lineNumber.fill(String(linesPerHalf + 2));
    await lineNumber.press('Enter');
    await expect(viewer.getByText(original, { exact: true })).toBeInViewport();

    writeFileSync(path, content.replace(original, updated));
    await expect(viewer.getByText(updated, { exact: true })).toBeInViewport();
  });

  test('when the listing still shows the page small, the server refuses to load it for editing and it opens read-only', async ({
    page,
    workerServer,
  }) => {
    const run = randomUUID().slice(0, 8);
    const documentPath = `grown-${run}`;
    const marker = `Grown marker ${run}`;
    const path = join(workerServer.contentDir, `${documentPath}.md`);
    ownedContentPaths.push(path);
    writeFileSync(path, markdownOfBytes(600 * KIB, marker));
    await page.route(isBrainTreeListing, async (route) => {
      const response = await route.fetch();
      const listing = (await response.json()) as FilePage;
      for (const item of listing.items)
        if (item.kind === 'document' && item.path === `${documentPath}.md`) item.size = 8;
      await route.fulfill({ response, json: listing });
    });
    const refusals: string[] = [];
    page.on('websocket', (socket) => {
      socket.on('framereceived', ({ payload }) => {
        const text = typeof payload === 'string' ? payload : payload.toString('utf8');
        if (text.includes(documentPath) && text.includes('document-open-too-large'))
          refusals.push(documentPath);
      });
    });

    await page.goto('/');
    await treeRow(page, `${documentPath}.md`).click({ timeout: 15_000 });
    const note = page.getByTestId('read-only-edit-limit-note').filter({ visible: true });
    await expect(note).toBeVisible({ timeout: 15_000 });
    await expect(note).toContainText(`${documentPath}.md is over the 512 KiB limit for editing`);
    await expect(page.locator('[data-text-viewer] .cm-content').first()).toContainText(marker, {
      timeout: 15_000,
    });
    expect(refusals.length).toBeGreaterThan(0);
    await expect(pageEditor(page)).toHaveCount(0);
  });

  trimmedPageTest(
    'a page trimmed below the line on disk becomes editable where it is open, without a reload, and saves an edit',
    async ({ page, trimmedPage: { run, file } }) => {
      const documentPath = `trimmed-${run}`;
      const marker = `Trimmed marker ${run}`;
      writeFileSync(file, markdownOfBytes(600 * KIB, marker));

      await page.goto('/');
      await treeRow(page, `${documentPath}.md`).click({ timeout: 15_000 });
      await expect(
        page.getByTestId('read-only-edit-limit-note').filter({ visible: true }),
      ).toBeVisible({ timeout: 15_000 });
      await expect(pageEditor(page)).toHaveCount(0);
      await page.evaluate(() => {
        (window as unknown as { __sameDocument?: boolean }).__sameDocument = true;
      });

      writeFileSync(file, markdownOfBytes(4 * KIB, marker));

      await expect(pageEditor(page)).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId('read-only-edit-limit-note')).toHaveCount(0);
      await expect(pageEditor(page)).toContainText(marker);
      const typed = `Typed after trim ${run}`;
      await pageEditor(page).getByRole('heading', { level: 1 }).click();
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Home');
      await page.keyboard.type(`${typed} `);
      await expect.poll(() => readPublishedFile(file), { timeout: 30_000 }).toContain(typed);
      expect(
        await page.evaluate(
          () => (window as unknown as { __sameDocument?: boolean }).__sameDocument === true,
        ),
      ).toBe(true);
    },
  );

  test('a page grown past the line on disk opens read-only the next time, without a reload', async ({
    page,
    workerServer,
  }) => {
    const run = randomUUID().slice(0, 8);
    const documentPath = `growing-${run}`;
    const otherName = `beside-${run}`;
    const marker = `Growing marker ${run}`;
    const file = join(workerServer.contentDir, `${documentPath}.md`);
    ownedContentPaths.push(file, join(workerServer.contentDir, `${otherName}.md`));
    writeFileSync(file, `# ${marker}\n\nA small page.\n`);
    writeFileSync(join(workerServer.contentDir, `${otherName}.md`), '# Beside\n');

    await page.goto('/');
    await treeRow(page, `${documentPath}.md`).click({ timeout: 15_000 });
    await expect(pageEditor(page)).toContainText(marker, { timeout: 15_000 });
    await treeRow(page, `${otherName}.md`).click();
    await expect(pageEditor(page)).toContainText('Beside', { timeout: 15_000 });
    await page.evaluate(() => {
      (window as unknown as { __sameDocument?: boolean }).__sameDocument = true;
    });

    writeFileSync(file, markdownOfBytes(600 * KIB, marker));
    await expect
      .poll(
        async () => {
          const response = await page.request.get(
            '/v1/brains/local/files?recursive=true&limit=5000',
            { headers: { 'openknowledge-connection-type': 'browser' } },
          );
          const listing = (await response.json()) as FilePage;
          const listed = listing.items.find((item) => item.path === `${documentPath}.md`);
          return listed?.kind === 'document' ? listed.size : null;
        },
        { timeout: 20_000 },
      )
      .toBe(600 * KIB);

    await expect(async () => {
      await treeRow(page, `${otherName}.md`).click();
      await treeRow(page, `${documentPath}.md`).click();
      await expect(
        page.getByTestId('read-only-edit-limit-note').filter({ visible: true }),
      ).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 20_000 });
    await expect(
      page.getByTestId('read-only-edit-limit-note').filter({ visible: true }),
    ).toContainText('600 KiB');
    await expect(page.locator('[data-text-viewer] .cm-content').first()).toContainText(marker, {
      timeout: 15_000,
    });
    expect(
      await page.evaluate(
        () => (window as unknown as { __sameDocument?: boolean }).__sameDocument === true,
      ),
    ).toBe(true);
  });

  test('an edit that takes an open page past the line is saved, and the page turns read-only at once', async ({
    page,
    workerServer,
  }) => {
    const run = randomUUID().slice(0, 8);
    const documentPath = `pasted-${run}`;
    const marker = `Pasted marker ${run}`;
    const file = join(workerServer.contentDir, `${documentPath}.md`);
    ownedContentPaths.push(file);
    writeFileSync(file, markdownOfBytes(510 * KIB, marker));
    const refusals: string[] = [];
    page.on('websocket', (socket) => {
      socket.on('framereceived', ({ payload }) => {
        const text = typeof payload === 'string' ? payload : payload.toString('utf8');
        if (text.includes(documentPath) && text.includes('document-open-too-large'))
          refusals.push(documentPath);
      });
    });

    await page.goto('/');
    await treeRow(page, `${documentPath}.md`).click({ timeout: 15_000 });
    await expect(pageEditor(page)).toContainText(marker, { timeout: 15_000 });
    await page.evaluate(() => {
      (window as unknown as { __sameDocument?: boolean }).__sameDocument = true;
    });

    const pasted = `Pasted block ${run} `.repeat(256);
    const editor = pageEditor(page);
    await waitForActiveEditor(page, documentPath);
    await placeCaretAtEndOfText(page, marker);
    await editor.press('ArrowDown');
    await editor.press('Home');
    await editor.evaluate((element, text) => {
      const data = new DataTransfer();
      data.setData('text/plain', text);
      element.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
      );
    }, pasted);

    const note = page.getByTestId('read-only-edit-limit-note').filter({ visible: true });
    await expect(note).toBeVisible({ timeout: 20_000 });
    await expect(pageEditor(page)).toHaveCount(0);
    await expect(note).toContainText(`${documentPath}.md is`);
    await expect.poll(() => refusals.length, { timeout: 20_000 }).toBeGreaterThan(0);
    await expect
      .poll(() => readPublishedFile(file), { timeout: 20_000 })
      .toContain(`Pasted block ${run}`);
    expect(Buffer.byteLength(readPublishedFile(file))).toBeGreaterThan(DOCUMENT_OPEN_BYTE_LIMIT);
    await expect(page.locator('[data-text-viewer] .cm-content').first()).toContainText(marker, {
      timeout: 15_000,
    });
    expect(
      await page.evaluate(
        () => (window as unknown as { __sameDocument?: boolean }).__sameDocument === true,
      ),
    ).toBe(true);
  });

  test('a page over 1 MiB, listed with its size, shows the refusal naming the 1 MiB limit', async ({
    page,
    workerServer,
  }) => {
    const run = randomUUID().slice(0, 8);
    const documentPath = `huge-${run}`;
    const markdown = markdownOfBytes(ASSET_TEXT_MAX_BYTES + 64 * KIB, `Huge marker ${run}`);
    const path = join(workerServer.contentDir, `${documentPath}.md`);
    ownedContentPaths.push(path);
    writeFileSync(path, markdown);
    await page.goto('/');
    await expect
      .poll(
        async () => {
          const response = await page.request.get(
            '/v1/brains/local/files?recursive=true&limit=5000',
            { headers: { 'openknowledge-connection-type': 'browser' } },
          );
          const listing = (await response.json()) as FilePage;
          const listed = listing.items.find((item) => item.path === `${documentPath}.md`);
          return listed?.kind === 'document' ? listed.size : null;
        },
        { timeout: 15_000 },
      )
      .toBe(Buffer.byteLength(markdown));

    await page.reload();
    await treeRow(page, `${documentPath}.md`).click({ timeout: 15_000 });
    const refusal = page.locator('[data-slot="large-file-editor-state"]');
    await expect(refusal).toBeVisible({ timeout: 15_000 });
    await expect(refusal).toContainText('File too large to open');
    await expect(refusal).toContainText('1 MiB');
    await expect(pageEditor(page)).toHaveCount(0);
  });
});

test.describe('a local page edit too large to send', () => {
  test('a paste over the message limit is kept as a recovery copy and the page reopens as saved', async ({
    page,
    workerServer,
  }) => {
    const run = randomUUID().slice(0, 8);
    const documentPath = `huge-paste-${run}`;
    const saved = `# Huge paste ${run}\n\nSaved paragraph.\n`;
    const file = join(workerServer.contentDir, `${documentPath}.md`);
    ownedContentPaths.push(file);
    writeFileSync(file, saved);

    await page.goto('/');
    await treeRow(page, `${documentPath}.md`).click({ timeout: 15_000 });
    await expect(pageEditor(page)).toContainText('Saved paragraph.', { timeout: 15_000 });
    await pageEditor(page).getByText('Saved paragraph.').click();
    await page.keyboard.press('End');

    const marker = `Pasted marker ${run}`;
    const pasted = `${marker} `.repeat(
      Math.ceil((LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT + 64 * KIB) / (marker.length + 1)),
    );
    await page.evaluate((text) => {
      const data = new DataTransfer();
      data.setData('text/plain', text);
      document.activeElement?.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
      );
    }, pasted);

    const syncStatus = page.getByRole('button', {
      name: `Couldn't save ${documentPath}`,
      exact: true,
    });
    await expect(syncStatus).toBeVisible({ timeout: 20_000 });
    await syncStatus.click();
    await expect(page.getByTestId('sync-status-recovery-copies')).toContainText(documentPath);
    await expect(pageEditor(page)).toContainText('Saved paragraph.');
    await expect(pageEditor(page)).not.toContainText(marker);
    expect(readPublishedFile(file)).toBe(saved);
  });
});

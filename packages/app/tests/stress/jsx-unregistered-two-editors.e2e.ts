import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import * as decoding from 'lib0/decoding';
import { expect, test, waitForActiveProviderSynced } from './_helpers';

const BLOCK = '<UnknownWidget foo="bar">\n\nBody of the unknown block.\n\n</UnknownWidget>';
const MARKDOWN = `# Before the block\n\n${BLOCK}\n\nText after the unknown block.\n`;

async function unknownBlocks(page: Page) {
  return page.evaluate(() => {
    const active = window.__activeEditor;
    if (!active) return null;
    const blocks: string[] = [];
    active.state.doc.descendants((node) => {
      const isUnknownComponent =
        node.type.name === 'jsxComponent' && node.attrs.componentName === 'UnknownWidget';
      if (node.type.name === 'rawMdxFallback' || isUnknownComponent) blocks.push(node.type.name);
    });
    return blocks;
  });
}

function isDocumentUpdate(message: Buffer): boolean {
  if (message.length <= 1) return false;
  const decoder = decoding.createDecoder(message);
  decoding.readVarString(decoder);
  if (decoding.readVarUint(decoder) !== 0) return false;
  const syncStep = decoding.readVarUint(decoder);
  return syncStep === 1 || syncStep === 2;
}

async function holdDocumentUpdates(page: Page): Promise<() => void> {
  let holding = true;
  const held: Array<() => void> = [];
  await page.routeWebSocket(/\/collab(?:\?|$)/, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      if (holding && typeof message !== 'string' && isDocumentUpdate(message)) {
        held.push(() => server.send(message));
        return;
      }
      server.send(message);
    });
  });
  return () => {
    holding = false;
    for (const send of held.splice(0)) send();
  };
}

async function sourceText(page: Page) {
  return page.evaluate(() => window.__activeProvider?.document.getText('source').toString());
}

async function settle(page: Page, baseURL: string) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await expect.poll(() => page.evaluate(() => window.__activeProvider?.unsyncedChanges)).toBe(0);
  const settled = await fetch(`${baseURL}/api/test-settle`, { method: 'POST' });
  expect(settled.ok).toBe(true);
}

test('an unknown component block opened in two editors together is stored once', async ({
  page,
  browser,
  api,
  workerServer,
}) => {
  const documentPath = 'unknown-block-two-editors';
  await api.seedDocs([{ name: documentPath, markdown: MARKDOWN }]);

  const secondContext = await browser.newContext({ baseURL: workerServer.baseURL });
  try {
    const second = await secondContext.newPage();
    const releases = [await holdDocumentUpdates(page), await holdDocumentUpdates(second)];
    await Promise.all([page.goto(`/#/${documentPath}.md`), second.goto(`/#/${documentPath}.md`)]);
    await Promise.all([waitForActiveProviderSynced(page), waitForActiveProviderSynced(second)]);
    await expect.poll(() => unknownBlocks(page)).toEqual(['rawMdxFallback']);
    await expect.poll(() => unknownBlocks(second)).toEqual(['rawMdxFallback']);
    for (const release of releases) release();

    for (const editorPage of [page, second, page]) {
      await settle(editorPage, workerServer.baseURL);
    }

    for (const editorPage of [page, second]) {
      expect(await sourceText(editorPage)).toBe(MARKDOWN);
      expect(await unknownBlocks(editorPage)).toHaveLength(1);
    }
    expect(await readFile(join(workerServer.contentDir, `${documentPath}.md`), 'utf8')).toBe(
      MARKDOWN,
    );
  } finally {
    await secondContext.close();
  }
});

test('opening a page with an unknown component block leaves nothing to undo', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = 'unknown-block-no-undo-step';
  await api.seedDocs([{ name: documentPath, markdown: MARKDOWN }]);

  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await expect.poll(() => unknownBlocks(page)).toEqual(['rawMdxFallback']);
  await settle(page, workerServer.baseURL);

  expect(await page.evaluate(() => window.__activeEditor?.can().undo())).toBe(false);
  expect(await sourceText(page)).toBe(MARKDOWN);
});

test('a page with a standalone expression opens it as one source block and leaves nothing to undo', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = 'expression-block-no-undo-step';
  const expression = '{/* a note for the author */}';
  const markdown = `# Before the block\n\n${expression}\n\nText after the block.\n`;
  await api.seedDocs([{ name: documentPath, markdown }]);

  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const sources: string[] = [];
        window.__activeEditor?.state.doc.descendants((node) => {
          if (node.type.name === 'rawMdxFallback') sources.push(node.textContent);
        });
        return sources;
      }),
    )
    .toEqual([expression]);
  await settle(page, workerServer.baseURL);

  expect(await page.evaluate(() => window.__activeEditor?.can().undo())).toBe(false);
  expect(await sourceText(page)).toBe(markdown);
});

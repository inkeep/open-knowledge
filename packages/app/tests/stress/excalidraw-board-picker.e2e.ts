import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DocumentContentSchema } from '@inkeep/openknowledge-core/schemas/api';
import type { Page } from '@playwright/test';
import {
  documentContentUrl,
  expect,
  focusEditor,
  isBrainMutationResponse,
  routeBrainMutation,
  test,
  waitForActiveEditor,
  waitForActiveProviderSynced,
  waitForSlashMenuFirstOption,
} from './_helpers';
import { testDocumentPath } from './_helpers/test-document-path.ts';

const ownedContentPaths: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentPaths.splice(0)) rmSync(path, { force: true });
});

const EMPTY_SCENE = JSON.stringify({
  type: 'excalidraw',
  version: 2,
  elements: [],
  appState: {},
  files: {},
});

async function insertExcalidraw(page: Page, documentPath: string): Promise<void> {
  await page.goto(`/#/${testDocumentPath(documentPath)}`);
  await waitForActiveEditor(page, documentPath);
  await waitForActiveProviderSynced(page);
  await focusEditor(page);
  await page.keyboard.type('/excalidraw');
  await waitForSlashMenuFirstOption(page, 'excalidraw');
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-prop-panel]')).toBeVisible();
}

async function holdCreateRequests(page: Page): Promise<() => Promise<void>> {
  const { promise: createHeld, resolve: releaseCreate } = Promise.withResolvers<void>();
  await routeBrainMutation(page, 'create-page', async (route) => {
    await createHeld;
    await route.fallback();
  });
  return async () => {
    const created = page.waitForResponse(isBrainMutationResponse('create-page'));
    releaseCreate();
    expect((await created).ok()).toBe(true);
  };
}

async function currentHash(page: Page): Promise<string> {
  return page.evaluate(() => window.location.hash);
}

async function readSource(page: Page, baseURL: string, pageName: string): Promise<string> {
  const response = await page.request.get(documentContentUrl(testDocumentPath(pageName), baseURL), {
    headers: { 'openknowledge-connection-type': 'browser' },
  });
  expect(response.ok()).toBe(true);
  return DocumentContentSchema.parse(await response.json()).content;
}

test('EXCALIDRAW-PICK: the src field lists only boards, and picking one embeds it', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = randomUUID().slice(0, 8);
  const documentPath = `board-pick-${runId}`;
  const board = `flow-${runId}.excalidraw`;
  await api.seedDocs([{ name: documentPath, markdown: '' }]);
  ownedContentPaths.push(join(workerServer.contentDir, board));
  writeFileSync(join(workerServer.contentDir, board), EMPTY_SCENE);

  await insertExcalidraw(page, documentPath);
  await page.locator('[data-prop-panel] input#prop-src').click();

  const listbox = page.getByRole('listbox', { name: 'Board suggestions' });
  await expect(listbox.getByRole('option', { name: new RegExp(board) })).toBeVisible();
  await expect(listbox.getByRole('option', { name: new RegExp(documentPath) })).toHaveCount(0);
  await listbox.getByRole('option', { name: new RegExp(board) }).click();

  await expect(page.locator('[data-prop-panel] input#prop-src')).toHaveValue(`/${board}`);
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toContain(`<Excalidraw src="/${board}" />`);
});

test('EXCALIDRAW-NEW-FROM-PANEL: New board creates the next free board name in the page folder, embeds it and opens it', async ({
  page,
  api,
  workerServer,
}) => {
  const folder = `boards-${randomUUID().slice(0, 8)}`;
  const documentPath = `${folder}/plan.mdx`;
  const taken = `${folder}/plan-board.excalidraw`;
  const board = `${folder}/plan-board-2.excalidraw`;
  await api.seedDocs([{ name: documentPath, markdown: '' }]);
  ownedContentPaths.push(
    join(workerServer.contentDir, taken),
    join(workerServer.contentDir, board),
  );
  writeFileSync(join(workerServer.contentDir, taken), EMPTY_SCENE);

  await insertExcalidraw(page, documentPath);
  const panel = page.locator('[data-prop-panel]');
  const srcInput = panel.locator('input#prop-src');
  await srcInput.click();
  const listbox = page.getByRole('listbox', { name: 'Board suggestions' });
  await expect(listbox.getByRole('option', { name: /plan-board\.excalidraw/ })).toBeVisible();
  await srcInput.press('Escape');
  await expect(listbox).toBeHidden();
  await panel.getByRole('button', { name: 'New board' }).click();

  await expect.poll(() => currentHash(page)).toBe(`#/${board}`);
  await expect(page.getByRole('region', { name: 'Excalidraw canvas' })).toBeVisible({
    timeout: 30_000,
  });
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toContain(`<Excalidraw src="/${board}" />`);
});

test('EXCALIDRAW-NEW-RACE: a board picked while New board runs stays picked', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = randomUUID().slice(0, 8);
  const documentPath = `board-race-${runId}`;
  const picked = `picked-${runId}.excalidraw`;
  await api.seedDocs([{ name: documentPath, markdown: '' }]);
  ownedContentPaths.push(
    join(workerServer.contentDir, picked),
    join(workerServer.contentDir, `${documentPath}-board.excalidraw`),
  );
  writeFileSync(join(workerServer.contentDir, picked), EMPTY_SCENE);
  const releaseCreate = await holdCreateRequests(page);

  await insertExcalidraw(page, documentPath);
  const panel = page.locator('[data-prop-panel]');
  const srcInput = panel.locator('input#prop-src');
  await panel.getByRole('button', { name: 'New board' }).click();
  await expect(panel.getByRole('button', { name: 'Creating board' })).toBeVisible();
  await srcInput.click();
  await page
    .getByRole('listbox', { name: 'Board suggestions' })
    .getByRole('option', { name: new RegExp(picked) })
    .click();
  await expect(srcInput).toHaveValue(`/${picked}`);

  await releaseCreate();
  await expect(panel.getByRole('button', { name: 'New board' })).toBeVisible();
  expect(await currentHash(page)).toBe(`#/${documentPath}.md`);
  await expect(srcInput).toHaveValue(`/${picked}`);
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toContain(`<Excalidraw src="/${picked}" />`);
});

test('EXCALIDRAW-NEW-MOVED: a person who opens another page during New board stays on that page', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = randomUUID().slice(0, 8);
  const documentPath = `board-moved-${runId}`;
  const otherDoc = `board-moved-other-${runId}`;
  await api.seedDocs([
    { name: documentPath, markdown: '' },
    { name: otherDoc, markdown: 'Other page' },
  ]);
  ownedContentPaths.push(join(workerServer.contentDir, `${documentPath}-board.excalidraw`));
  const releaseCreate = await holdCreateRequests(page);

  await insertExcalidraw(page, documentPath);
  const panel = page.locator('[data-prop-panel]');
  await panel.getByRole('button', { name: 'New board' }).click();
  await expect(panel.getByRole('button', { name: 'Creating board' })).toBeVisible();
  await page.evaluate((route) => {
    window.location.hash = route;
  }, `#/${otherDoc}.md`);
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)')).toContainText('Other page');

  await releaseCreate();
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toContain(`<Excalidraw src="/${documentPath}-board.excalidraw" />`);
  expect(await currentHash(page)).toBe(`#/${otherDoc}.md`);
});

test('EXCALIDRAW-NEW-FROM-CARD: an embed with no board offers Choose a board, and New board opens the new board', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `board-new-card-${randomUUID().slice(0, 8)}`;
  const board = `${documentPath}-board.excalidraw`;
  await api.seedDocs([{ name: documentPath, markdown: '' }]);
  ownedContentPaths.push(join(workerServer.contentDir, board));

  await insertExcalidraw(page, documentPath);
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-prop-panel]')).toBeHidden();

  const embed = page.locator('.excalidraw-embed');
  await expect(embed).toContainText('No board selected');
  await embed.getByRole('button', { name: 'Choose a board' }).click();
  await expect(page.locator('[data-prop-panel]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-prop-panel]')).toBeHidden();

  const addProperties = page.getByRole('button', { name: 'Add properties' });
  await expect(addProperties).toBeVisible();
  await embed.getByRole('button', { name: 'New board' }).click();
  await expect.poll(() => currentHash(page)).toBe(`#/${board}`);
  await expect(page.getByRole('region', { name: 'Excalidraw canvas' })).toBeVisible({
    timeout: 30_000,
  });
  await expect(addProperties).toHaveCount(0);
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toContain(`<Excalidraw src="/${board}" />`);

  await page.goBack();
  await expect.poll(() => currentHash(page)).toBe(`#/${documentPath}.md`);
  await expect(embed).toContainText('Empty board');
  await embed.getByRole('link', { name: 'Open board' }).click();
  await expect.poll(() => currentHash(page)).toBe(`#/${board}`);
});

test('EXCALIDRAW-OPEN-DRAWN: the open button on a drawn board opens its canvas', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = randomUUID().slice(0, 8);
  const documentPath = `board-open-${runId}`;
  const board = `drawn-${runId}.excalidraw`;
  await api.seedDocs([{ name: documentPath, markdown: `<Excalidraw src="/${board}" />\n` }]);
  ownedContentPaths.push(join(workerServer.contentDir, board));
  writeFileSync(
    join(workerServer.contentDir, board),
    JSON.stringify({
      type: 'excalidraw',
      version: 2,
      elements: [{ id: 'box', type: 'rectangle', x: 0, y: 0, width: 120, height: 80 }],
      appState: {},
      files: {},
    }),
  );

  await page.goto(`/#/${testDocumentPath(documentPath)}`);
  await waitForActiveProviderSynced(page);
  await expect(page.getByTestId('excalidraw-embed-snapshot')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('excalidraw-embed-open').click();

  await expect.poll(() => page.evaluate(() => window.location.hash)).toBe(`#/${board}`);
});

test('EXCALIDRAW-FOOTER-CLEARS-COMPOSER: the board zoom and undo controls sit above the Ask AI card', async ({
  page,
  workerServer,
}) => {
  const board = `footer-${randomUUID().slice(0, 8)}.excalidraw`;
  ownedContentPaths.push(join(workerServer.contentDir, board));
  writeFileSync(join(workerServer.contentDir, board), EMPTY_SCENE);

  await page.goto(`/#/${board}`);
  await expect(page.getByRole('region', { name: 'Excalidraw canvas' })).toBeVisible({
    timeout: 30_000,
  });
  const footer = page.locator('[data-excalidraw-doc-editor] .layer-ui__wrapper__footer');
  const card = page.getByTestId('ask-ai-composer-card');
  await expect(footer).toBeVisible();
  await expect(card).toBeVisible();

  await expect
    .poll(async () => {
      const footerBox = await footer.boundingBox();
      const cardBox = await card.boundingBox();
      if (!footerBox || !cardBox || cardBox.height === 0) return Number.NaN;
      return cardBox.y - (footerBox.y + footerBox.height);
    })
    .toBeGreaterThanOrEqual(0);
});

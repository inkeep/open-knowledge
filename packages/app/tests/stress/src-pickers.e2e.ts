import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DocumentContentSchema, type SearchSuccess } from '@inkeep/openknowledge-core/schemas/api';
import type { APIResponse, JSHandle, Locator, Page, Route } from '@playwright/test';
import * as decoding from 'lib0/decoding';
import {
  createPngBuffer,
  documentContentUrl,
  expect,
  test,
  uniqueAssetName,
  waitForActiveProviderSynced,
} from './_helpers';

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), '_fixtures');

const ownedContentPaths: string[] = [];
const heldUploads: PromiseWithResolvers<'continue' | 'abort'>[] = [];
const uploadFixtureFailures: unknown[] = [];
const CONTINUED_UPLOAD_WAIT_MS = 10_000;

async function uploadsFinished(page: Page): Promise<boolean> {
  const tally = uploadTallies.get(page);
  if (tally === undefined) return true;
  try {
    await expect
      .poll(() => tally.settled, { timeout: CONTINUED_UPLOAD_WAIT_MS })
      .toBeGreaterThanOrEqual(tally.continued);
    return true;
  } catch {
    return false;
  }
}

test.beforeEach(async ({ page }) => {
  await page.route('https://example.com/**', (route) => route.abort());
});

test.afterEach(async ({ page }) => {
  for (const held of heldUploads.splice(0)) held.resolve('abort');
  const finished = await uploadsFinished(page);
  for (const path of ownedContentPaths.splice(0)) rmSync(path, { force: true, recursive: true });
  const [failure] = uploadFixtureFailures.splice(0);
  if (!finished) {
    throw new Error('an upload the test let through was still running at teardown', {
      cause: failure,
    });
  }
  if (failure !== undefined) throw failure;
});

const EMPTY_SCENE = JSON.stringify({
  type: 'excalidraw',
  version: 2,
  elements: [],
  appState: {},
  files: {},
});

function newRunId(): string {
  return randomUUID().slice(0, 8);
}

function writeOwned(contentDir: string, path: string, body: string | Buffer): void {
  const absolute = join(contentDir, path);
  ownedContentPaths.push(absolute);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, body);
}

function ownFolder(contentDir: string, folder: string): void {
  ownedContentPaths.push(join(contentDir, folder));
}

async function openPage(page: Page, documentPath: string): Promise<void> {
  await page.goto(`/#/${documentPath}.md`);
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
  await waitForActiveProviderSynced(page);
}

function componentBlock(page: Page, name: string): Locator {
  return page.locator(`.ProseMirror:not(.composer-prosemirror) [data-component-name="${name}"]`);
}

async function openPanel(page: Page, name: string): Promise<Locator> {
  const block = componentBlock(page, name);
  await block.hover();
  await block.locator('[data-jsx-gear]').click();
  const panel = page.locator('[data-prop-panel]');
  await expect(panel).toBeVisible();
  return panel;
}

function options(page: Page): Locator {
  return page.getByTestId('suggestion-option');
}

function editorSource(page: Page): Promise<string> {
  return page.evaluate(() => JSON.stringify(window.__activeEditor?.getJSON()));
}

const CHANGED_NOTICE = 'This component changed. Try again.';
const REMOVED_NOTICE = 'This component was removed.';
const GONE_MESSAGE = 'The chosen item is no longer in the list.';

function recordNotices(page: Page): Promise<JSHandle<string[]>> {
  return page.evaluateHandle(() => {
    const notices: string[] = [];
    new MutationObserver((records) => {
      for (const added of records.flatMap((record) => [...record.addedNodes])) {
        if (!(added instanceof Element)) continue;
        const cards = added.matches('[data-slot="notice-card"]')
          ? [added]
          : [...added.querySelectorAll('[data-slot="notice-card"]')];
        notices.push(
          ...cards.map(
            (card) => card.querySelector('[data-slot="notice-title"]')?.textContent ?? '',
          ),
        );
      }
    }).observe(document.body, { childList: true, subtree: true });
    return notices;
  });
}

async function readSource(page: Page, baseURL: string, pageName: string): Promise<string> {
  const response = await page.request.get(documentContentUrl(`${pageName}.md`, baseURL), {
    headers: { 'openknowledge-connection-type': 'browser' },
  });
  expect(response.ok()).toBe(true);
  return DocumentContentSchema.parse(await response.json()).content;
}

test('SRC-BROWSE: opening a filled src field lists every file, past the first eight', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = newRunId();
  const folder = `browse-${runId}`;
  const documentPath = `browse-page-${runId}`;
  ownFolder(workerServer.contentDir, folder);
  await api.seedDocs([
    { name: documentPath, markdown: `<Excalidraw src="/${folder}/board-01.excalidraw" />\n` },
  ]);
  for (let n = 1; n <= 12; n++) {
    writeOwned(
      workerServer.contentDir,
      `${folder}/board-${String(n).padStart(2, '0')}.excalidraw`,
      EMPTY_SCENE,
    );
  }

  await openPage(page, documentPath);
  const panel = await openPanel(page, 'Excalidraw');
  await panel.locator('#prop-src').click();

  await expect(options(page).filter({ hasText: folder })).toHaveCount(12);
  await expect(options(page).filter({ hasText: 'board-01' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await options(page).filter({ hasText: 'board-12' }).click();
  await expect(panel.locator('#prop-src')).toHaveValue(`/${folder}/board-12.excalidraw`);
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toContain(`<Excalidraw src="/${folder}/board-12.excalidraw" />`);
});

test('SRC-ARROW: the arrow of a src field shows a pointer and opens and closes the list', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = newRunId();
  const documentPath = `arrow-${runId}`;
  const folder = `arrow-boards-${runId}`;
  ownFolder(workerServer.contentDir, folder);
  await api.seedDocs([
    { name: documentPath, markdown: `<Excalidraw src="/${folder}/board-01.excalidraw" />\n` },
  ]);
  writeOwned(workerServer.contentDir, `${folder}/board-01.excalidraw`, EMPTY_SCENE);
  writeOwned(workerServer.contentDir, `${folder}/board-02.excalidraw`, EMPTY_SCENE);
  await openPage(page, documentPath);
  const panel = await openPanel(page, 'Excalidraw');
  const src = panel.locator('#prop-src');
  const arrow = panel.locator('div:has(> #prop-src) [data-suggestion-toggle]');
  await expect(arrow).toHaveCSS('cursor', 'pointer');
  await expect(arrow).toHaveRole('button');
  await expect(arrow).toHaveAttribute('tabindex', '-1');
  await expect(arrow).toHaveAttribute('aria-expanded', 'false');

  await arrow.click({ button: 'right' });
  await expect(options(page)).toHaveCount(0);
  await arrow.click();
  await expect(arrow).toHaveAttribute('aria-expanded', 'true');
  await expect(src).toBeFocused();
  await expect(options(page).filter({ hasText: 'board-02' })).toBeVisible();
  await arrow.click();
  await expect(options(page)).toHaveCount(0);
  await expect(src).toBeFocused();
  await expect(src).toHaveValue(`/${folder}/board-01.excalidraw`);
});

test('SRC-SEARCH: search text stays out of the page, and Escape restores the field', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = newRunId();
  const kept = `kept-${runId}.excalidraw`;
  const other = `other-${runId}.excalidraw`;
  const documentPath = `search-page-${runId}`;
  await api.seedDocs([{ name: documentPath, markdown: `<Excalidraw src="/${kept}" />\n` }]);
  writeOwned(workerServer.contentDir, kept, EMPTY_SCENE);
  writeOwned(workerServer.contentDir, other, EMPTY_SCENE);

  await openPage(page, documentPath);
  const panel = await openPanel(page, 'Excalidraw');
  const src = panel.locator('#prop-src');
  const before = await editorSource(page);

  await src.click();
  await src.fill('other');
  await expect(options(page).first()).toContainText(other);
  expect(await editorSource(page)).toBe(before);

  await src.press('Escape');
  await expect(src).toHaveValue(`/${kept}`);
  await expect(panel).toBeVisible();
  expect(await editorSource(page)).toBe(before);

  await src.fill('other');
  await panel.getByRole('button', { name: 'New board' }).focus();
  await expect(src).toHaveValue(`/${kept}`);
  expect(await editorSource(page)).toBe(before);
});

test('SRC-URL: Enter keeps a typed web address when the brain has a file of that name', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = newRunId();
  const documentPath = `url-page-${runId}`;
  const file = `url-photo-${runId}.png`;
  await api.seedDocs([{ name: documentPath, markdown: '<img src="" alt="a" />\n' }]);
  writeOwned(workerServer.contentDir, file, readFileSync(join(FIXTURES_DIR, 'real-shot.png')));

  await openPage(page, documentPath);
  const panel = await openPanel(page, 'img');
  const src = panel.locator('#prop-src');
  await src.click();
  await expect(options(page).filter({ hasText: file })).toHaveCount(1);
  await src.fill(`https://example.com/${file}`);
  await src.press('Enter');
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toContain(`src="https://example.com/${file}"`);
});

test('SRC-ESCAPED-NAME: a file name with a direction character is listed with that character shown as an escape', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = newRunId();
  const documentPath = `escaped-name-${runId}`;
  const file = `escaped-${runId}-re\u202efused.png`;
  await api.seedDocs([{ name: documentPath, markdown: '<img src="" alt="a" />\n' }]);
  writeOwned(workerServer.contentDir, file, readFileSync(join(FIXTURES_DIR, 'real-shot.png')));

  await openPage(page, documentPath);
  const panel = await openPanel(page, 'img');
  const src = panel.locator('#prop-src');
  await src.fill(runId);
  const named = page.getByRole('option', {
    name: new RegExp(`escaped-${runId}-re\\\\u202efused\\.png`),
  });
  await expect(options(page)).toHaveCount(1);
  await expect(named).toHaveText(new RegExp(`escaped-${runId}-re\\\\u202efused\\.png`));
  expect(await named.textContent()).not.toContain('\u202e');
  await named.click();
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toContain(`src="/${file}"`);
});

const LEAVE_PANEL: Record<string, (page: Page) => Promise<void>> = {
  Escape: (page) => page.keyboard.press('Escape'),
  'a Done press that moves no focus': (page) =>
    page.getByRole('button', { name: 'Done', exact: true }).dispatchEvent('click'),
  'a press outside that moves no focus': async (page) => {
    const outline = page.getByRole('navigation', { name: 'Document outline' });
    await outline.getByRole('button', { name: 'Title', exact: true }).hover();
    await outline.getByRole('button', { name: 'Copy link to Title' }).click();
  },
};

const CARET_PLACING_PRESS = { x: 240, y: 6 };

for (const { kind, seed, saved, savedAfterTyping } of [
  {
    kind: 'block',
    seed: '# Title\n\nBefore\n\n<img src="/old.png" alt="a" />\n',
    saved: '# Title\n\nBefore!\n\n<img src="https://example.com/new.png" alt="a" />\n',
    savedAfterTyping: '# Title\n\nBefore?!\n\n<img src="https://example.com/new.png" alt="a" />\n',
  },
  {
    kind: 'inline',
    seed: '# Title\n\nBefore\n\nSee <img src="/old.png" alt="a" /> here.\n',
    saved: '# Title\n\nBefore!\n\nSee <img src="https://example.com/new.png" alt="a" /> here.\n',
    savedAfterTyping:
      '# Title\n\nBefore!\n\nSee <img src="https://example.com/new.png" alt="a" />? here.\n',
  },
]) {
  for (const leave of ['a click into the page', ...Object.keys(LEAVE_PANEL)]) {
    test(`SRC-LEAVE: ${leave} closes ${kind} properties, keeps the typed address and leaves the caret usable`, async ({
      page,
      api,
      workerServer,
    }) => {
      const documentPath = `leave-${kind}-${newRunId()}`;
      await api.seedDocs([{ name: documentPath, markdown: seed }]);
      await openPage(page, documentPath);
      const before = page
        .locator('.ProseMirror:not(.composer-prosemirror) p')
        .filter({ hasText: /^Before/ });
      const panel = page.locator('[data-prop-panel]');
      if (kind === 'block') {
        await before.click({ position: CARET_PLACING_PRESS });
        await page.keyboard.press('End');
        await openPanel(page, 'img');
      } else await openInlineGear(page);
      await expect(panel).toBeVisible();
      await panel.locator('#prop-src').click();
      await panel.locator('#prop-src').fill('https://example.com/new.png');

      await LEAVE_PANEL[leave]?.(page);
      if (leave in LEAVE_PANEL) {
        await expect(panel).toBeHidden();
        await expect(page.locator('.ProseMirror:not(.composer-prosemirror)')).toBeFocused();
        await page.keyboard.type('?');
      }
      await before.click();
      await expect(panel).toBeHidden();
      await page.keyboard.press('End');
      await page.keyboard.type('!');
      await expect
        .poll(() => readSource(page, workerServer.baseURL, documentPath))
        .toBe(leave in LEAVE_PANEL ? savedAfterTyping : saved);
    });
  }
}

for (const { kind, change, seed, peer, notice } of [
  {
    kind: 'block',
    change: 'changes',
    seed: 'Before\n\n<img src="/old.png" alt="a" />\n',
    peer: 'Before\n\n<img src="/old.png" alt="From a peer" />\n',
    notice: CHANGED_NOTICE,
  },
  {
    kind: 'block',
    change: 'removes',
    seed: 'Before\n\n<img src="/old.png" alt="a" />\n\nAfter\n',
    peer: 'Before\n\nAfter\n',
    notice: REMOVED_NOTICE,
  },
  {
    kind: 'inline',
    change: 'changes',
    seed: 'Before\n\nSee **this** <img src="/old.png" alt="a" /> here.\n',
    peer: 'Before\n\nSee **this** <img src="/peer.png" alt="a" /> here.\n',
    notice: CHANGED_NOTICE,
  },
  {
    kind: 'inline',
    change: 'removes',
    seed: 'Before\n\nSee **this** <img src="/old.png" alt="a" /> here.\n',
    peer: 'Before\n\nSee **this** here.\n',
    notice: REMOVED_NOTICE,
  },
]) {
  test(`SRC-PEER: a typed address is dropped when another writer ${change} the ${kind} image`, async ({
    page,
    api,
    workerServer,
  }) => {
    const documentPath = `peer-${kind}-${newRunId()}`;
    await api.seedDocs([{ name: documentPath, markdown: seed }]);
    await openPage(page, documentPath);
    const panel = page.locator('[data-prop-panel]');
    if (kind === 'block') await openPanel(page, 'img');
    else await openInlineGear(page);
    await expect(panel).toBeVisible();
    await panel.locator('#prop-src').click();
    const before = await editorSource(page);
    await panel.locator('#prop-src').fill('https://example.com/new.png');
    expect(await editorSource(page)).toBe(before);

    const notices = await recordNotices(page);
    await api.replaceDoc(documentPath, peer);
    await expect.poll(() => notices.jsonValue()).toEqual([notice]);
    await expect(panel).toHaveCount(0);

    await page
      .locator('.ProseMirror:not(.composer-prosemirror) p')
      .filter({ hasText: /^Before/ })
      .click();
    await page.keyboard.press('End');
    await page.keyboard.type('!');
    await expect
      .poll(() => readSource(page, workerServer.baseURL, documentPath))
      .toBe(peer.replace('Before', 'Before!'));
  });
}

const OLD_ADDRESS = 'https://example.com/old.png';
const OLD_IMAGE = `<img src="${OLD_ADDRESS}" alt="a" />`;
const LATER_ADDRESS = 'https://example.com/later.png';

function unusedNotice(path: string): string {
  return `${basename(path)} is not used by this component. To use it, pick it in Properties once it is listed there.`;
}

async function openInlineGear(page: Page): Promise<void> {
  const inline = page.locator('.ProseMirror:not(.composer-prosemirror) [data-jsx-inline]').first();
  await inline.hover();
  await inline.locator('[data-jsx-gear]').click();
}

async function openImagePanel(page: Page, kind: string): Promise<Locator> {
  if (kind === 'block') return openPanel(page, 'img');
  await openInlineGear(page);
  const panel = page.locator('[data-prop-panel]');
  await expect(panel).toBeVisible();
  return panel;
}

interface UploadTally {
  continued: number;
  settled: number;
}

const UPLOAD_SETTLED_EVENTS: ReadonlySet<unknown> = new Set([
  'ok-upload-stored',
  'ok-upload-failed',
]);
const uploadTallies = new WeakMap<Page, UploadTally>();

function breadcrumbEvent(text: string): unknown {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && 'event' in parsed
      ? parsed.event
      : undefined;
  } catch {
    return undefined;
  }
}

const UPLOAD_CREATE = '**/v1/brains/*/uploads';
const UPLOAD_CREATE_PATH = /\/v1\/brains\/[^/]+\/uploads$/;
const UPLOAD_COMPLETE = '**/v1/brains/*/uploads/*/complete';

interface StoredUploadAnswer {
  readonly path?: string;
  readonly name?: string;
  readonly result?: { readonly asset?: { readonly path?: string } | null } | null;
}

async function fulfillStoredAs(
  route: Route,
  response: APIResponse,
  storedAs: (address: string) => string,
): Promise<void> {
  const answer = response.ok() ? (JSON.parse(await response.text()) as StoredUploadAnswer) : {};
  if (answer.path === undefined) {
    await route.fulfill({ response });
    return;
  }
  await route.fulfill({
    response,
    json: {
      ...answer,
      path: storedAs(answer.path),
      ...(answer.name === undefined ? {} : { name: storedAs(answer.name) }),
      ...(answer.result?.asset?.path === undefined
        ? {}
        : {
            result: {
              ...answer.result,
              asset: { ...answer.result.asset, path: storedAs(answer.result.asset.path) },
            },
          }),
    },
  });
}

async function holdUploads(
  page: Page,
  storedAs?: (address: string) => string,
): Promise<(panel: Locator, name?: string, input?: Locator) => Promise<() => Promise<string>>> {
  const gates: PromiseWithResolvers<'continue' | 'abort'>[] = [];
  const tally: UploadTally = { continued: 0, settled: 0 };
  uploadTallies.set(page, tally);
  page.on('console', (message) => {
    if (UPLOAD_SETTLED_EVENTS.has(breadcrumbEvent(message.text()))) tally.settled += 1;
  });
  await page.route(UPLOAD_CREATE, async (route) => {
    if (route.request().method() !== 'POST') {
      await route.fallback();
      return;
    }
    const gate = gates.shift();
    if (gate === undefined) throw new Error('an upload started that the test did not hold');
    if ((await gate.promise) === 'abort') {
      await route.abort();
      return;
    }
    if (storedAs === undefined) {
      await route.continue();
      return;
    }
    try {
      await fulfillStoredAs(route, await route.fetch(), storedAs);
    } catch (error) {
      uploadFixtureFailures.push(error);
      await route.abort();
    }
  });
  if (storedAs !== undefined)
    await page.route(UPLOAD_COMPLETE, async (route) => {
      try {
        await fulfillStoredAs(route, await route.fetch(), storedAs);
      } catch (error) {
        uploadFixtureFailures.push(error);
        await route.abort();
      }
    });
  return async (
    panel,
    name = uniqueAssetName('picked.png', newRunId()),
    input = panel.locator('[data-prop-upload-input]').first(),
  ) => {
    const gate = Promise.withResolvers<'continue' | 'abort'>();
    gates.push(gate);
    heldUploads.push(gate);
    const runId = newRunId();
    const sent = page.waitForRequest(
      (request) =>
        request.method() === 'POST' && UPLOAD_CREATE_PATH.test(new URL(request.url()).pathname),
    );
    await input.setInputFiles({
      name,
      mimeType: 'image/png',
      buffer: createPngBuffer(runId),
    });
    const request = await sent;
    return async () => {
      gate.resolve('continue');
      tally.continued += 1;
      const response = await request.response();
      if (response === null) throw new Error('the upload got no response');
      const created = (await response.json()) as { path?: unknown };
      if (typeof created.path !== 'string') throw new Error('the upload reserved no path');
      return created.path;
    };
  };
}

async function uploadsSettled(page: Page): Promise<void> {
  const tally = uploadTallies.get(page);
  if (tally === undefined) throw new Error('the test held no uploads on this page');
  await expect
    .poll(() => tally.settled, { message: 'the page never logged the end of every upload' })
    .toBe(tally.continued);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        setTimeout(() => {
          requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0)));
        }, 0);
      }),
  );
}

function editorText(page: Page): Locator {
  return page.locator('.ProseMirror:not(.composer-prosemirror)');
}

for (const { kind, seed } of [
  { kind: 'block', seed: `Before\n\n${OLD_IMAGE}\n` },
  { kind: 'inline', seed: `Before\n\nSee **this** ${OLD_IMAGE} here.\n` },
]) {
  test(`SRC-UPLOAD: an upload that ends after Done sets the ${kind} image and keeps other edits`, async ({
    page,
    api,
    workerServer,
  }) => {
    const documentPath = `upload-done-${kind}-${newRunId()}`;
    ownFolder(workerServer.contentDir, `${documentPath}.assets`);
    await api.seedDocs([{ name: documentPath, markdown: seed }]);
    await openPage(page, documentPath);
    const notices = await recordNotices(page);
    const startUpload = await holdUploads(page);
    const panel = await openImagePanel(page, kind);
    const finishUpload = await startUpload(panel);
    await panel.locator('#prop-alt').fill('wide');
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(panel).toHaveCount(0);
    await api.patchDoc(documentPath, 'Before', 'From a peer');
    await expect(editorText(page)).toContainText('From a peer');

    const path = await finishUpload();
    await expect
      .poll(() => readSource(page, workerServer.baseURL, documentPath))
      .toBe(
        seed
          .replace('Before', 'From a peer')
          .replace(OLD_IMAGE, `<img src="/${path}" alt="wide" />`),
      );
    await expect(panel).toHaveCount(0);
    expect(await notices.jsonValue()).toEqual([]);
  });

  for (const endsFirst of ['earlier', 'newer']) {
    test(`SRC-UPLOAD: a file picked after Properties reopened wins over the earlier one on the ${kind} image when the ${endsFirst} upload ends first`, async ({
      page,
      api,
      workerServer,
    }) => {
      const documentPath = `upload-newer-${kind}-${newRunId()}`;
      ownFolder(workerServer.contentDir, `${documentPath}.assets`);
      await api.seedDocs([{ name: documentPath, markdown: seed }]);
      await openPage(page, documentPath);
      const notices = await recordNotices(page);
      const startUpload = await holdUploads(page);
      const finishFirst = await startUpload(await openImagePanel(page, kind));
      await page.getByRole('button', { name: 'Done', exact: true }).click();
      await expect(page.locator('[data-prop-panel]')).toHaveCount(0);
      const panel = await openImagePanel(page, kind);
      const finishSecond = await startUpload(panel);
      const saved = (address: string, alt: string) =>
        seed.replace(OLD_IMAGE, `<img src="${address}" alt="${alt}" />`);
      const savedSource = () => readSource(page, workerServer.baseURL, documentPath);
      const editAlt = async (alt: string) => {
        await panel.locator('#prop-alt').fill(alt);
        await panel.locator('#prop-alt').press('Tab');
      };

      let second: string;
      if (endsFirst === 'newer') {
        second = await finishSecond();
        await expect.poll(savedSource).toBe(saved(`/${second}`, 'a'));
        await finishFirst();
        await uploadsSettled(page);
        await editAlt('wide');
        await expect.poll(savedSource).toBe(saved(`/${second}`, 'wide'));
      } else {
        await finishFirst();
        await uploadsSettled(page);
        await editAlt('wide');
        await expect.poll(savedSource).toBe(saved(OLD_ADDRESS, 'wide'));
        second = await finishSecond();
        await expect.poll(savedSource).toBe(saved(`/${second}`, 'wide'));
      }
      await uploadsSettled(page);
      expect(await notices.jsonValue()).toEqual([]);
    });
  }

  for (const { later, panelNotices } of [
    { later: 'another writer changed the address', panelNotices: [CHANGED_NOTICE] },
    { later: 'another writer removed the image', panelNotices: [REMOVED_NOTICE] },
    { later: 'its user chose another address', panelNotices: [] },
    { later: 'its user chose another address and then the old one', panelNotices: [] },
  ]) {
    test(`SRC-UPLOAD: an upload does not overwrite the ${kind} image after ${later}`, async ({
      page,
      api,
      workerServer,
    }) => {
      const documentPath = `upload-late-${kind}-${newRunId()}`;
      ownFolder(workerServer.contentDir, `${documentPath}.assets`);
      await api.seedDocs([{ name: documentPath, markdown: seed }]);
      await openPage(page, documentPath);
      const notices = await recordNotices(page);
      const aborted: string[] = [];
      page.on('console', (message) => {
        if (message.text().includes('"event":"jsx-component-action-aborted"')) {
          aborted.push(message.text());
        }
      });
      const startUpload = await holdUploads(page);
      const panel = await openImagePanel(page, kind);
      const finishUpload = await startUpload(panel);
      const chooseAddress = async (address: string) => {
        const shown = (await panel.count()) > 0 ? panel : await openImagePanel(page, kind);
        const src = shown.locator('#prop-src');
        await src.fill(address);
        await src.press('Enter');
        await expect(panel).toHaveCount(0);
      };
      let saved = seed.replace(OLD_ADDRESS, LATER_ADDRESS);
      if (later === 'another writer removed the image') {
        saved = 'Before\n\nSee **this** here.\n';
        await api.replaceDoc(documentPath, saved);
        await expect(panel).toHaveCount(0);
      } else if (later === 'another writer changed the address') {
        await api.replaceDoc(documentPath, saved);
        await expect(panel).toHaveCount(0);
        await openImagePanel(page, kind);
      } else {
        await chooseAddress(LATER_ADDRESS);
        if (later.endsWith('then the old one')) {
          saved = seed;
          await chooseAddress(OLD_ADDRESS);
        }
      }
      await expect.poll(() => readSource(page, workerServer.baseURL, documentPath)).toBe(saved);

      const path = await finishUpload();
      await expect.poll(() => notices.jsonValue()).toEqual([...panelNotices, unusedNotice(path)]);
      const lost = kind === 'block' && later === 'another writer removed the image';
      expect(
        aborted.map((line) => {
          const { action, reason } = JSON.parse(line);
          return { action, reason };
        }),
      ).toEqual(lost ? [{ action: 'edit-properties', reason: 'removed' }] : []);
      await page
        .locator('.ProseMirror:not(.composer-prosemirror) p')
        .filter({ hasText: /^Before/ })
        .click();
      await page.keyboard.press('End');
      await page.keyboard.type('!');
      await expect
        .poll(() => readSource(page, workerServer.baseURL, documentPath))
        .toBe(saved.replace('Before', 'Before!'));
    });
  }
}

test('SRC-UPLOAD: an upload does not overwrite a CommonMark image whose written address changed', async ({
  page,
  api,
  workerServer,
}) => {
  const folder = `guides-${newRunId()}`;
  const documentPath = `${folder}/page`;
  ownFolder(workerServer.contentDir, folder);
  await api.seedDocs([{ name: documentPath, markdown: 'Before\n\n![a](./old.png)\n' }]);
  await openPage(page, documentPath);
  const notices = await recordNotices(page);
  const startUpload = await holdUploads(page);
  const finishUpload = await startUpload(await openPanel(page, 'CommonMarkImage'));
  const peer = `Before\n\n![a](/${folder}/old.png)\n`;
  await api.replaceDoc(documentPath, peer);
  await expect(page.locator('[data-prop-panel]')).toHaveCount(0);
  await expect.poll(() => readSource(page, workerServer.baseURL, documentPath)).toBe(peer);

  const path = await finishUpload();
  await expect.poll(() => notices.jsonValue()).toEqual([CHANGED_NOTICE, unusedNotice(path)]);
  expect(await readSource(page, workerServer.baseURL, documentPath)).toBe(peer);
});

for (const { points, image, unused } of [
  {
    points:
      'names its file as unused when a CommonMark image points at a name with a trailing space',
    image: (name: string) => `![a](<./page.assets/${name} >)`,
    unused: true,
  },
  {
    points:
      'says nothing when a CommonMark image points at its file with a query that holds /../ and a space',
    image: (name: string) => `![a](<./page.assets/${name}?ref=/../${name} >)`,
    unused: false,
  },
]) {
  test(`SRC-UPLOAD: an upload ${points}`, async ({ page, api, workerServer }) => {
    const folder = `guides-${newRunId()}`;
    const documentPath = `${folder}/page`;
    ownFolder(workerServer.contentDir, folder);
    await api.seedDocs([{ name: documentPath, markdown: 'Before\n\n![a](./old.png)\n' }]);
    await openPage(page, documentPath);
    const notices = await recordNotices(page);
    const startUpload = await holdUploads(page);
    const name = uniqueAssetName('picked.png', newRunId());
    const finishUpload = await startUpload(await openPanel(page, 'CommonMarkImage'), name);
    const peer = `Before\n\n${image(name)}\n`;
    await api.replaceDoc(documentPath, peer);
    await expect(page.locator('[data-prop-panel]')).toHaveCount(0);
    await expect.poll(() => readSource(page, workerServer.baseURL, documentPath)).toBe(peer);

    const path = await finishUpload();
    expect(path.replace(/^\//, '')).toBe(`${documentPath}.assets/${name}`);
    await uploadsSettled(page);
    await page
      .locator('.ProseMirror:not(.composer-prosemirror) p')
      .filter({ hasText: /^Before/ })
      .click();
    await page.keyboard.press('End');
    await page.keyboard.type('!');
    await expect
      .poll(() => readSource(page, workerServer.baseURL, documentPath))
      .toBe(peer.replace('Before', 'Before!'));
    if (unused) {
      await expect.poll(() => notices.jsonValue()).toEqual([CHANGED_NOTICE, unusedNotice(path)]);
    } else {
      expect(await notices.jsonValue()).toEqual([CHANGED_NOTICE]);
    }
  });
}

test('SRC-INLINE-OPEN: a click on an inline image opens no properties, and its hover button does', async ({
  page,
  api,
}) => {
  const documentPath = `inline-open-${newRunId()}`;
  await api.seedDocs([
    { name: documentPath, markdown: 'See <img src="/old.png" alt="a" /> here.\n' },
  ]);
  await openPage(page, documentPath);
  const inline = page.locator('.ProseMirror:not(.composer-prosemirror) [data-jsx-inline]');
  const panel = page.locator('[data-prop-panel]');
  const gear = inline.getByRole('button', { name: 'Image properties' });

  await inline.locator('[data-jsx-inline-widget]').click();
  await expect(inline).toHaveClass(/jsx-inline-selected/);
  await expect(panel).toHaveCount(0);

  await inline.hover();
  await expect(gear).toBeVisible();
  await gear.click();
  await expect(panel).toBeVisible();
  await expect(panel.locator('#prop-src')).toHaveValue('/old.png');
  await gear.click();
  await expect(panel).toHaveCount(0);
});

test('SRC-INLINE-OPEN: properties opened from the button with the keyboard give the page the focus on Escape and on Done', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `inline-keys-${newRunId()}`;
  await api.seedDocs([
    {
      name: documentPath,
      markdown: 'See <img src="/old.png" alt="a" /> and <img src="/new.png" alt="b" /> here.\n',
    },
  ]);
  await openPage(page, documentPath);
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)');
  const inline = editor.locator('[data-jsx-inline]').first();
  const nextGear = editor
    .locator('[data-jsx-inline]')
    .nth(1)
    .getByRole('button', { name: 'Image properties' });
  const panel = page.locator('[data-prop-panel]');
  const gear = inline.getByRole('button', { name: 'Image properties' });
  await editor.getByText('See').click();
  await expect(inline).not.toHaveClass(/jsx-inline-selected/);

  await gear.focus();
  await page.keyboard.press('Enter');
  await expect(panel).toBeVisible();
  await expect(inline).toHaveClass(/jsx-inline-selected/);
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(editor).toBeFocused();

  await gear.focus();
  await page.keyboard.press('Enter');
  await expect(panel).toBeVisible();
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(panel).toHaveCount(0);
  await expect(editor).toBeFocused();
  await page.keyboard.type('X');
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toBe('See <img src="/old.png" alt="a" />X and <img src="/new.png" alt="b" /> here.\n');

  await gear.focus();
  await page.keyboard.press('Enter');
  await expect(panel).toBeVisible();
  const outside = page.getByRole('tab', { name: 'Outline' });
  await outside.click();
  await expect(panel).toHaveCount(0);
  await expect(outside).toBeFocused();

  await gear.focus();
  await page.keyboard.press('Enter');
  await expect(panel).toBeVisible();
  await page.getByRole('button', { name: 'Done', exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(panel).toHaveCount(0);
  await expect(nextGear).toBeFocused();
  await page.keyboard.type('Y');
  await expect(nextGear).toBeFocused();
  await editor.getByText('here.').click();
  await page.keyboard.type('Z');
  await expect.poll(() => readSource(page, workerServer.baseURL, documentPath)).toContain('Z');
  expect(await readSource(page, workerServer.baseURL, documentPath)).not.toContain('Y');
});

test('SRC-INLINE-EDITS: several edits in one opening of inline properties are all kept', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `inline-edits-${newRunId()}`;
  await api.seedDocs([
    { name: documentPath, markdown: 'See <img src="/old.png" alt="a" /> here.\n' },
  ]);
  await openPage(page, documentPath);
  const notices = await recordNotices(page);
  await openInlineGear(page);
  const panel = page.locator('[data-prop-panel]');
  await panel.locator('#prop-alt').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' wide photo');
  await panel.locator('#prop-src').fill('https://example.com/new.png');
  await panel.locator('#prop-src').press('Enter');
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toBe('See <img src="https://example.com/new.png" alt="a wide photo" /> here.\n');
  expect(await notices.jsonValue()).toEqual([]);
});

test('MIRROR-EMPTY: an empty Mirror offers Choose a source, and its list holds pages only', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = newRunId();
  const documentPath = `mirror-page-${runId}`;
  const source = `mirror-source-${runId}`;
  await api.seedDocs([
    {
      name: source,
      markdown: '<MirrorSource name="limits">\n\nTen requests per second.\n\n</MirrorSource>\n',
    },
    { name: documentPath, markdown: '<Mirror />\n' },
  ]);
  writeOwned(workerServer.contentDir, `mirror-board-${runId}.excalidraw`, EMPTY_SCENE);
  writeOwned(workerServer.contentDir, `mirror-flow-${runId}.mmd`, 'graph LR\n  A-->B\n');
  writeOwned(workerServer.contentDir, `mirror-data-${runId}.csv`, 'a,b\n1,2\n');

  await openPage(page, documentPath);
  const block = componentBlock(page, 'Mirror');
  await expect(block).toContainText('No source selected');
  await block.getByRole('button', { name: 'Choose a source' }).click();

  const panel = page.locator('[data-prop-panel]');
  await expect(panel.locator(NAME_ARROW)).toBeHidden();
  await panel.locator('#prop-src').click();
  await panel.locator('#prop-src').fill(runId);
  await expect(options(page).filter({ hasText: source })).toHaveCount(1);
  await expect(options(page).filter({ hasText: `mirror-board-${runId}` })).toHaveCount(0);
  await expect(options(page).filter({ hasText: `mirror-flow-${runId}` })).toHaveCount(0);
  await expect(options(page).filter({ hasText: `mirror-data-${runId}` })).toHaveCount(0);

  await options(page).filter({ hasText: source }).click();
  const name = panel.locator('#prop-name');
  await name.click();
  await name.fill('requests');
  await expect(options(page).filter({ hasText: 'limits' })).toHaveCount(1);
  await name.press('Tab');
  await expect(name).toHaveValue('');
  await name.fill('  limits ');
  await name.press('Tab');
  await expect(name).toHaveValue('limits');
  await name.fill('');
  await name.press('Tab');
  await name.click();
  await options(page).filter({ hasText: 'limits' }).click();
  await expect(block).toContainText('Ten requests per second.');
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toContain(`<Mirror src="${source}.md" name="limits" />`);
});

test('MIRROR-SPACES: a source whose name differs only by spaces is picked as itself', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = newRunId();
  const documentPath = `mirror-spaces-${runId}`;
  const source = `mirror-spaces-source-${runId}`;
  await api.seedDocs([
    {
      name: source,
      markdown: [
        '<MirrorSource name=" limits ">\n\nOne hundred pages.\n\n</MirrorSource>',
        '<MirrorSource name="limits">\n\nTen requests per second.\n\n</MirrorSource>\n',
      ].join('\n\n'),
    },
    { name: documentPath, markdown: `<Mirror src="${source}" />\n` },
  ]);

  await openPage(page, documentPath);
  const panel = await openPanel(page, 'Mirror');
  const name = panel.locator('#prop-name');
  await name.click();
  await options(page).filter({ hasText: 'One hundred pages.' }).click();
  await expect(name).toHaveValue(' limits ');
  await expect(componentBlock(page, 'Mirror')).toContainText('One hundred pages.');

  for (const key of ['Tab', 'Enter']) {
    for (const [typed, shown] of [
      ['limits', 'Ten requests per second.'],
      [' limits ', 'One hundred pages.'],
      ['limits ', 'Ten requests per second.'],
      [' limits ', 'One hundred pages.'],
    ]) {
      await name.fill(typed);
      await expect(options(page)).toHaveCount(2);
      await name.press(key);
      await expect(componentBlock(page, 'Mirror')).toContainText(shown);
    }
  }
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toBe(`<Mirror src="${source}" name=" limits " />\n`);
});

test('MIRROR-TYPED-PATH: a typed /path.md is written as the page path that Mirror reads', async ({
  page,
  api,
}) => {
  const runId = newRunId();
  const documentPath = `mirror-typed-${runId}`;
  const source = `mirror-typed-source-${runId}`;
  await api.seedDocs([
    {
      name: source,
      markdown: '<MirrorSource name="limits">\n\nTen requests per second.\n\n</MirrorSource>\n',
    },
    { name: documentPath, markdown: '<Mirror src="" name="limits" />\n' },
  ]);

  await openPage(page, documentPath);
  const panel = await openPanel(page, 'Mirror');
  const src = panel.locator('#prop-src');
  await src.fill(`/${source}.md`);
  await src.press('Tab');
  await expect(src).toHaveValue(`${source}.md`);
  await expect(componentBlock(page, 'Mirror')).toContainText('Ten requests per second.');
});

test('MIRROR-NO-SOURCE: a page without a Mirror Source offers to open that page', async ({
  page,
  api,
}) => {
  const runId = newRunId();
  const documentPath = `mirror-none-${runId}`;
  const plain = `mirror-plain-${runId}`;
  await api.seedDocs([
    { name: plain, markdown: 'Nothing to mirror here.\n' },
    { name: documentPath, markdown: `<Mirror src="${plain}" />\n` },
  ]);

  await page.clock.install();
  const release = await holdLiveDoc(page, `${plain}.md`);
  await openPage(page, documentPath);
  await pausePageClock(page);
  const panel = await openPanel(page, 'Mirror');
  const name = panel.locator('#prop-name');
  const loading = page
    .getByRole('dialog', { name: 'Mirror source names' })
    .getByText(LOADING_NAMES);
  await name.click();
  await name.press('ArrowDown');
  await expect(loading).toBeVisible();
  const expanded = await recordExpanded(page, '#prop-name');

  await page.clock.resume();
  release();
  await expect(panel).toContainText(`No Mirror Source blocks in ${plain}`);
  await expect(
    page.getByRole('status').filter({ hasText: `No Mirror Source blocks in ${plain}` }),
  ).toHaveCount(1);
  await expect(loading).toHaveCount(0);
  await expect(panel.locator(NAME_ARROW)).toBeHidden();
  await expect(page.getByRole('dialog', { name: 'Mirror source names' })).toHaveCount(0);
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await expect(name).toHaveAttribute('aria-expanded', 'false');
  expect(await expanded.jsonValue()).not.toContain('true');
  await panel.locator('#prop-name').fill('limits');
  await panel.locator('#prop-name').press('Tab');
  await expect(panel.locator('#prop-name')).toHaveValue('');
  await panel.getByRole('link', { name: 'Open page' }).click();
  await expect.poll(() => page.evaluate(() => window.location.hash)).toBe(`#/${plain}.md`);
});

test('FILE-TEXT: the File list holds text files the block downloads, and not pages or boards', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = newRunId();
  const documentPath = `file-page-${runId}`;
  await api.seedDocs([
    { name: `file-note-${runId}`, markdown: 'A page.\n' },
    { name: documentPath, markdown: '<File src="" />\n' },
  ]);
  writeOwned(workerServer.contentDir, `file-data-${runId}.csv`, 'a,b\n1,2\n');
  writeOwned(workerServer.contentDir, `file-board-${runId}.excalidraw`, EMPTY_SCENE);

  await openPage(page, documentPath);
  const panel = await openPanel(page, 'File');
  await panel.locator('#prop-src').click();
  await panel.locator('#prop-src').fill(runId);
  await expect(options(page).filter({ hasText: `file-data-${runId}.csv` })).toHaveCount(1);
  await expect(options(page).filter({ hasText: `file-board-${runId}` })).toHaveCount(0);
  await expect(options(page).filter({ hasText: `file-note-${runId}` })).toHaveCount(0);

  await options(page)
    .filter({ hasText: `file-data-${runId}.csv` })
    .click();
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toContain(`<File src="/file-data-${runId}.csv" />`);
  const download = page.waitForEvent('download');
  await componentBlock(page, 'File').locator('.ok-file-attachment').click();
  expect((await download).suggestedFilename()).toBe(`file-data-${runId}.csv`);
});

test('WIKI-FILE: a ![[file]] block can point at another file from its properties', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = newRunId();
  const documentPath = `wiki-page-${runId}`;
  const first = `wiki-first-${runId}.csv`;
  const second = `wiki-second-${runId}.csv`;
  await api.seedDocs([{ name: documentPath, markdown: `Before\n\n![[${first}|Numbers]]\n` }]);
  writeOwned(workerServer.contentDir, first, 'a\n');
  writeOwned(workerServer.contentDir, second, 'b\n');
  writeOwned(workerServer.contentDir, `wiki-board-${runId}.excalidraw`, EMPTY_SCENE);
  writeOwned(workerServer.contentDir, `wiki-zipped-${runId}.zip`, 'c\n');

  await openPage(page, documentPath);
  const panel = await openPanel(page, 'WikiEmbedFile');
  const target = panel.locator('#prop-target');
  await expect(target).toHaveValue(first);
  await target.click();
  await expect(options(page).filter({ hasText: runId })).toHaveText([
    first,
    second,
    `wiki-zipped-${runId}.zip`,
  ]);
  await target.fill(runId);
  await expect(options(page).filter({ hasText: `wiki-board-${runId}` })).toHaveCount(0);
  await options(page).filter({ hasText: second }).click();
  await expect(target).toHaveValue(second);
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toBe(`Before\n\n![[${second}|Numbers]]\n`);

  await target.fill('no such file');
  await target.press('Tab');
  await expect(target).toHaveValue(second);

  await target.fill(first);
  await target.press('Tab');
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toBe(`Before\n\n![[${first}|Numbers]]\n`);
  await target.fill(second);
  await target.press('Tab');
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toBe(`Before\n\n![[${second}|Numbers]]\n`);

  await page.getByRole('button', { name: 'Done', exact: true }).click();
  const download = page.waitForEvent('download');
  await componentBlock(page, 'WikiEmbedFile').locator('.ok-file-attachment').click();
  expect((await download).suggestedFilename()).toBe(second);
});

test('WIKI-HIGHLIGHT: Enter picks the highlighted file when the list changes under it', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = newRunId();
  const documentPath = `highlight-page-${runId}`;
  const [added, first, second] = ['a', 'm', 'z'].map((name) => `${runId}-${name}.zip`);
  const typed = `qwxyk-${newRunId()}.7z`;
  const doubled = `${typed}.7z`;
  await api.seedDocs([{ name: documentPath, markdown: `![[${first}|Numbers]]\n` }]);
  writeOwned(workerServer.contentDir, first, 'a\n');
  writeOwned(workerServer.contentDir, second, 'b\n');

  await openPage(page, documentPath);
  const panel = await openPanel(page, 'WikiEmbedFile');
  const target = panel.locator('#prop-target');
  const listed = options(page).filter({ hasText: runId });
  await target.fill(runId);
  await expect(listed).toHaveText([first, second]);
  await target.press('ArrowDown');
  await expect(listed.filter({ hasText: second })).toHaveAttribute('aria-selected', 'true');

  writeOwned(workerServer.contentDir, added, 'c\n');
  await expect(listed).toHaveText([added, first, second]);
  await expect(listed.filter({ hasText: second })).toHaveAttribute('aria-selected', 'true');
  await target.press('Enter');
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toBe(`![[${second}|Numbers]]\n`);

  writeOwned(workerServer.contentDir, typed, 'd\n');
  writeOwned(workerServer.contentDir, doubled, 'e\n');
  const alike = options(page).filter({ hasText: typed });
  await target.fill(typed);
  await expect(alike).toHaveText([typed, doubled]);
  await target.press('ArrowDown');
  await expect(alike.filter({ hasText: doubled })).toHaveAttribute('aria-selected', 'true');
  rmSync(join(workerServer.contentDir, doubled));
  await expect(alike).toHaveText([typed]);
  const before = await editorSource(page);
  const shownList = page.getByRole('dialog', { name: 'Asset suggestions' });
  await expect(shownList.getByText(GONE_MESSAGE)).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: GONE_MESSAGE })).toHaveCount(1);
  await target.press('Enter');
  await expect(target).toHaveValue(typed);
  expect(await editorSource(page)).toBe(before);

  rmSync(join(workerServer.contentDir, typed));
  await expect(options(page)).toHaveCount(0);
  await expect(shownList.getByText(GONE_MESSAGE)).toBeVisible();
  await expect(shownList.getByText('No matching files.')).toBeVisible();
  await target.press('ArrowDown');
  writeOwned(workerServer.contentDir, typed, 'd\n');
  await expect(alike).toHaveText([typed]);
  await target.press('Enter');
  await expect(target).toHaveValue(typed);
  expect(await editorSource(page)).toBe(before);

  await target.press('ArrowDown');
  await expect(page.getByRole('status').filter({ hasText: GONE_MESSAGE })).toHaveCount(0);
  await expect(alike).toHaveAttribute('aria-selected', 'true');
  await target.press('Enter');
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toBe(`![[${typed}|Numbers]]\n`);
});

test('MERMAID-FROM-FILE: the Mermaid dialog copies a .mmd file into the block', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = newRunId();
  const documentPath = `mermaid-page-${runId}`;
  const file = `mermaid-flow-${runId}.mmd`;
  await api.seedDocs([
    { name: `mermaid-note-${runId}`, markdown: 'A page.\n' },
    { name: documentPath, markdown: 'Before\n\n```mermaid\n```\n' },
  ]);
  writeOwned(workerServer.contentDir, file, 'graph LR\n  Draft-->Review\n');

  await openPage(page, documentPath);
  await page.getByRole('button', { name: 'Add a Mermaid diagram' }).click();
  const dialog = page.getByRole('dialog');
  const picker = dialog.getByRole('combobox', { name: 'Copy from a file' });
  await picker.click();
  await picker.fill(runId);
  await expect(options(page)).toHaveCount(1);
  await options(page).filter({ hasText: file }).click();
  await expect(dialog.getByTestId('ok-code-preview-edit-modal-source')).toContainText(
    'Draft-->Review',
  );
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toContain('```mermaid\ngraph LR\n  Draft-->Review\n```');
});

const NAME_ARROW = 'div:has(> #prop-name) [data-suggestion-toggle]';
const LOADING_NAMES = 'Loading Mirror Source names…';

function mirrorSources(entries: ReadonlyArray<readonly [string, string]>): string {
  return `${entries
    .map(([name, text]) => `<MirrorSource name="${name}">\n\n${text}\n\n</MirrorSource>`)
    .join('\n\n')}\n`;
}

async function mirrorSourcesIndexed(page: Page, files: readonly string[]): Promise<void> {
  await expect
    .poll(
      async () => {
        const response = await page.request
          .fetch('/v1/brains/local/search', {
            headers: { 'openknowledge-connection-type': 'browser' },
            method: 'QUERY',
            timeout: 5_000,
            data: {
              query: 'MirrorSource',
              intent: 'full_text',
              ranking: 'relevance',
              scopes: ['content'],
              limit: 100,
            },
          })
          .catch((error: unknown) => String(error));
        if (typeof response === 'string') return `no answer: ${response}`;
        if (response.status() !== 200) return `status ${response.status()}`;
        const { items } = (await response.json()) as { items: Array<{ path?: string }> };
        if (items.length >= 100) return `${items.length} rows, at the 100 row limit of the lookup`;
        const found = new Set(items.map((entry) => entry.path));
        const missing = files.filter((file) => !found.has(file));
        return `missing: ${missing.join(', ') || 'none'}`;
      },
      {
        message: 'The search service should return every seeded Mirror Source page',
        timeout: 30_000,
      },
    )
    .toBe('missing: none');
}

function framePath(data: Buffer): string | null {
  if (data.length <= 1) return null;
  const key = decoding.readVarString(decoding.createDecoder(data));
  return key.split('\0')[0] ?? key;
}

async function holdLiveDoc(page: Page, held: string): Promise<() => void> {
  let holding = true;
  const queued: Array<() => void> = [];
  await page.routeWebSocket(/\/collab(?:\?|$)/, (socket) => {
    const server = socket.connectToServer();
    server.onMessage((message) => {
      const path = typeof message === 'string' ? null : framePath(message);
      if (holding && path === held) queued.push(() => socket.send(message));
      else socket.send(message);
    });
  });
  return () => {
    holding = false;
    for (const send of queued.splice(0)) send();
  };
}

function recordExpanded(page: Page, selector: string): Promise<JSHandle<string[]>> {
  return page.evaluateHandle((target) => {
    const field = document.querySelector(target);
    if (!(field instanceof HTMLElement)) throw new Error(`${target} is absent`);
    const values = [field.getAttribute('aria-expanded') ?? ''];
    new MutationObserver((records) => {
      for (const record of records) values.push(record.oldValue ?? '');
      values.push(field.getAttribute('aria-expanded') ?? '');
    }).observe(field, {
      attributes: true,
      attributeFilter: ['aria-expanded'],
      attributeOldValue: true,
    });
    return values;
  }, selector);
}

const CLOCK_PAUSE_LEAD_MS = 5_000;

const CLOCK_PAUSE_ATTEMPTS = 3;
const TARGET_PASSED = 'Cannot fast-forward to the past';

async function pausePageClock(page: Page): Promise<void> {
  let refusal: unknown;
  for (let attempt = 0; attempt < CLOCK_PAUSE_ATTEMPTS; attempt += 1) {
    const pageNow = await page.evaluate(() => Date.now());
    try {
      await page.clock.pauseAt(pageNow + CLOCK_PAUSE_LEAD_MS);
      return;
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes(TARGET_PASSED)) throw error;
      refusal = error;
    }
  }
  throw refusal;
}

function recordNameDialogs(page: Page): Promise<JSHandle<string[]>> {
  return page.evaluateHandle(() => {
    const label = '[role="dialog"][aria-label="Mirror source names"]';
    const dialogsIn = (root: ParentNode): string[] =>
      [...root.querySelectorAll(label)].map((dialog) => dialog.textContent ?? '');
    const seen = dialogsIn(document);
    new MutationObserver((records) => {
      for (const added of records.flatMap((record) => [...record.addedNodes])) {
        if (!(added instanceof Element)) continue;
        if (added.matches(label)) seen.push(added.textContent ?? '');
        seen.push(...dialogsIn(added));
      }
    }).observe(document.body, { childList: true, subtree: true });
    return seen;
  });
}

function isPageListRequest(url: URL): boolean {
  return (
    /\/v1\/brains\/[^/]+\/files$/.test(url.pathname) && url.searchParams.get('recursive') === 'true'
  );
}

function savedPageList(page: Page): Promise<string | null> {
  return page.evaluate(async () => {
    const databases = await indexedDB.databases();
    const name = databases.find((database) => database.name?.includes('offline-listing-v1'))?.name;
    if (name === undefined) return null;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      if (!db.objectStoreNames.contains('listings')) return null;
      const stored = await new Promise<unknown>((resolve, reject) => {
        const request = db.transaction('listings').objectStore('listings').get('page-list');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      return stored === undefined ? null : JSON.stringify(stored);
    } finally {
      db.close();
    }
  });
}

function documentExists(page: Page, baseURL: string, path: string): Promise<boolean> {
  return page.request
    .get(documentContentUrl(path, baseURL), {
      headers: { 'openknowledge-connection-type': 'browser' },
    })
    .then((response) => response.ok());
}

async function typeAfterBefore(page: Page): Promise<void> {
  await editorText(page)
    .locator('p')
    .filter({ hasText: /^Before/ })
    .click();
  await page.keyboard.press('End');
  await page.keyboard.type('!');
}

const LITERAL_PERCENT = { sent: '_26', kept: '%26' };

for (const { spelled, file, written, unused, storedAs } of [
  {
    spelled: 'its own address',
    file: (runId: string) => `own-${runId}.png`,
    written: (documentPath: string, name: string) => `/${documentPath}.assets/${name}`,
    unused: false,
  },
  {
    spelled: 'a percent-encoded spelling of its address',
    file: (runId: string) => `spelled-${runId}.png`,
    written: (documentPath: string, name: string) =>
      `/${documentPath}.assets/${name.replace('s', '%73')}`,
    unused: false,
  },
  {
    spelled: 'a page-relative address of its file',
    file: (runId: string) => `relative-${runId}.png`,
    written: (_documentPath: string, name: string) => `./page.assets/${name}`,
    unused: false,
  },
  {
    spelled: 'the address of another file',
    file: (runId: string) => `picked-${runId}.png`,
    written: (documentPath: string, name: string) => `/${documentPath}.assets/other-${name}`,
    unused: true,
  },
  {
    spelled: 'an address that decodes to another file than its literal %26 name',
    file: (runId: string) => `a${LITERAL_PERCENT.kept}b-${runId}.png`,
    written: (documentPath: string, name: string) => `/${documentPath}.assets/${name}`,
    unused: true,
    storedAs: (address: string) =>
      address.replace(
        LITERAL_PERCENT.sent,
        address.startsWith('/') ? encodeURIComponent(LITERAL_PERCENT.kept) : LITERAL_PERCENT.kept,
      ),
  },
]) {
  test(`SRC-UPLOAD: an upload that ends after ${spelled} was typed ${unused ? 'names its file as unused' : 'says nothing'}`, async ({
    page,
    api,
    workerServer,
  }) => {
    const runId = newRunId();
    const folder = `typed-${runId}`;
    const documentPath = `${folder}/page`;
    const seed = `Before\n\nSee ${OLD_IMAGE} here.\n`;
    ownFolder(workerServer.contentDir, folder);
    await api.seedDocs([{ name: documentPath, markdown: seed }]);
    await openPage(page, documentPath);
    const notices = await recordNotices(page);
    const startUpload = await holdUploads(page, storedAs);
    const name = file(runId);
    const panel = await openImagePanel(page, 'inline');
    const finishUpload = await startUpload(panel, name);
    const address = written(documentPath, name);
    await panel.locator('#prop-src').fill(address);
    await panel.locator('#prop-src').press('Tab');
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(panel).toHaveCount(0);
    const saved = seed.replace(OLD_ADDRESS, address);
    await expect.poll(() => readSource(page, workerServer.baseURL, documentPath)).toBe(saved);

    const path = await finishUpload();
    expect(path.replace(/^\//, '')).toBe(`${documentPath}.assets/${name}`);
    await uploadsSettled(page);
    await typeAfterBefore(page);
    await expect
      .poll(() => readSource(page, workerServer.baseURL, documentPath))
      .toBe(saved.replace('Before', 'Before!'));
    if (unused) {
      await expect.poll(() => notices.jsonValue()).toEqual([unusedNotice(path)]);
    } else {
      expect(await notices.jsonValue()).toEqual([]);
    }
  });
}

for (const { spelled, file, written } of [
  {
    spelled: 'a percent-encoded spelling of its address',
    file: (runId: string) => `poster-${runId}.png`,
    written: (documentPath: string, name: string) =>
      `/${documentPath}.assets/${name.replace('p', '%70')}`,
  },
  {
    spelled: 'a page-relative address of its file',
    file: (runId: string) => `poster-${runId}.png`,
    written: (_documentPath: string, name: string) => `./page.assets/${name}`,
  },
]) {
  test(`SRC-UPLOAD: a poster upload that ends after ${spelled} was typed says nothing`, async ({
    page,
    api,
    workerServer,
  }) => {
    const runId = newRunId();
    const folder = `poster-${runId}`;
    const documentPath = `${folder}/page`;
    const seed = 'Before\n\n<video src="https://example.com/clip.mp4" poster="" />\n';
    ownFolder(workerServer.contentDir, folder);
    await api.seedDocs([{ name: documentPath, markdown: seed }]);
    await openPage(page, documentPath);
    const notices = await recordNotices(page);
    const startUpload = await holdUploads(page);
    const panel = await openPanel(page, 'video');
    await panel.getByRole('button', { name: /advanced/i }).click();
    const name = file(runId);
    const finishUpload = await startUpload(
      panel,
      name,
      panel.locator('div:has(> label[for="prop-poster"]) [data-prop-upload-input]'),
    );
    const address = written(documentPath, name);
    await panel.locator('#prop-poster').fill(address);
    await panel.locator('#prop-poster').press('Tab');
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(panel).toHaveCount(0);
    const saved = seed.replace('poster=""', `poster="${address}"`);
    await expect.poll(() => readSource(page, workerServer.baseURL, documentPath)).toBe(saved);

    const path = await finishUpload();
    expect(path.replace(/^\//, '')).toBe(`${documentPath}.assets/${name}`);
    await uploadsSettled(page);
    await typeAfterBefore(page);
    await expect
      .poll(() => readSource(page, workerServer.baseURL, documentPath))
      .toBe(saved.replace('Before', 'Before!'));
    expect(await notices.jsonValue()).toEqual([]);
  });
}

test('SRC-UPLOAD: an upload that ends after its page was left compares the written address with that page', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = newRunId();
  const folder = `parked-${runId}`;
  const documentPath = `${folder}/page`;
  const other = `parked-other-${runId}`;
  ownFolder(workerServer.contentDir, folder);
  await api.seedDocs([
    { name: documentPath, markdown: 'Before\n\n![a](./old.png)\n' },
    { name: other, markdown: 'Another page.\n' },
  ]);
  await openPage(page, documentPath);
  const notices = await recordNotices(page);
  const startUpload = await holdUploads(page);
  const name = uniqueAssetName('picked.png', newRunId());
  const finishUpload = await startUpload(await openPanel(page, 'CommonMarkImage'), name);
  await api.replaceDoc(documentPath, `Before\n\n![a](./page.assets/${name})\n`);
  await expect(page.locator('[data-prop-panel]')).toHaveCount(0);
  await page.evaluate((target) => {
    window.location.hash = `#/${target}.md`;
  }, other);
  await expect(page.getByText('Another page.')).toBeVisible();

  const path = await finishUpload();
  expect(path.replace(/^\//, '')).toBe(`${documentPath}.assets/${name}`);
  await uploadsSettled(page);
  expect(await notices.jsonValue()).toEqual([CHANGED_NOTICE]);
});

for (const { shows, attributes, unused } of [
  {
    shows: 'another file than its sourceUrl',
    attributes: (own: string) => `src="https://example.com/other.png" sourceUrl="${own}"`,
    unused: true,
  },
  {
    shows: 'another file through a string expression beside its sourceUrl',
    attributes: (own: string) => `src={"https://example.com/other.png"} sourceUrl="${own}"`,
    unused: true,
  },
  {
    shows: 'another file through a second src that overrides its file',
    attributes: (own: string) => `src="${own}" src="https://example.com/other.png"`,
    unused: true,
  },
  {
    shows: 'its file through a second src that overrides another file',
    attributes: (own: string) => `src="https://example.com/other.png" src="${own}"`,
    unused: true,
  },
  {
    shows: 'its file through a string expression',
    attributes: (own: string) => `src={"${own}"}`,
    unused: false,
  },
]) {
  test(`SRC-UPLOAD: an upload ${unused ? 'names its file as unused' : 'says nothing'} when a literal CommonMarkImage shows ${shows}`, async ({
    page,
    api,
    workerServer,
  }) => {
    const runId = newRunId();
    const documentPath = `literal-${runId}`;
    const seed =
      'Before\n\nSee <CommonMarkImage src="https://example.com/old.png" alt="a" /> here.\n';
    ownFolder(workerServer.contentDir, `${documentPath}.assets`);
    await api.seedDocs([{ name: documentPath, markdown: seed }]);
    await openPage(page, documentPath);
    const notices = await recordNotices(page);
    const startUpload = await holdUploads(page);
    const name = uniqueAssetName('picked.png', newRunId());
    const finishUpload = await startUpload(await openImagePanel(page, 'inline'), name);
    const peer = seed.replace(
      'src="https://example.com/old.png"',
      attributes(`/${documentPath}.assets/${name}`),
    );
    await api.replaceDoc(documentPath, peer);
    await expect(page.locator('[data-prop-panel]')).toHaveCount(0);

    const path = await finishUpload();
    await uploadsSettled(page);
    if (unused) {
      await expect.poll(() => notices.jsonValue()).toEqual([CHANGED_NOTICE, unusedNotice(path)]);
    } else {
      expect(await notices.jsonValue()).toEqual([CHANGED_NOTICE]);
    }
    expect(await readSource(page, workerServer.baseURL, documentPath)).toBe(peer);
  });
}

test('SRC-UPLOAD: an upload says nothing when a literal CommonMarkImage block writes its file with a query that holds /../ beside a sourceUrl attribute', async ({
  page,
  api,
  workerServer,
}) => {
  const folder = `literal-block-${newRunId()}`;
  const documentPath = `${folder}/page`;
  ownFolder(workerServer.contentDir, folder);
  await api.seedDocs([{ name: documentPath, markdown: 'Before\n\n![a](./old.png)\n' }]);
  await openPage(page, documentPath);
  const notices = await recordNotices(page);
  const startUpload = await holdUploads(page);
  const name = uniqueAssetName('picked.png', newRunId());
  const finishUpload = await startUpload(await openPanel(page, 'CommonMarkImage'), name);
  const peer = `Before\n\n<CommonMarkImage src="./page.assets/${name}?ref=/../other.png" sourceUrl="legacy.png" alt="a" />\n`;
  await api.replaceDoc(documentPath, peer);
  await expect(page.locator('[data-prop-panel]')).toHaveCount(0);
  await expect.poll(() => readSource(page, workerServer.baseURL, documentPath)).toBe(peer);

  const path = await finishUpload();
  expect(path.replace(/^\//, '')).toBe(`${documentPath}.assets/${name}`);
  await uploadsSettled(page);
  expect(await notices.jsonValue()).toEqual([CHANGED_NOTICE]);
  expect(await readSource(page, workerServer.baseURL, documentPath)).toBe(peer);
});

test('SRC-UPLOAD: an upload says nothing after its address was typed into a CommonMark image block that had two src attributes', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = newRunId();
  const documentPath = `twice-${runId}`;
  const seed =
    'Before\n\n<CommonMarkImage src="https://example.com/old.png" src="https://example.com/older.png" alt="a" />\n';
  ownFolder(workerServer.contentDir, `${documentPath}.assets`);
  await api.seedDocs([{ name: documentPath, markdown: seed }]);
  await openPage(page, documentPath);
  const notices = await recordNotices(page);
  const startUpload = await holdUploads(page);
  const name = uniqueAssetName('picked.png', runId);
  const panel = await openPanel(page, 'CommonMarkImage');
  const finishUpload = await startUpload(panel, name);
  const address = `/${documentPath}.assets/${name}`;
  await panel.locator('#prop-src').fill(address);
  await panel.locator('#prop-src').press('Tab');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(panel).toHaveCount(0);
  const saved = `Before\n\n![a](${address})\n`;
  await expect.poll(() => readSource(page, workerServer.baseURL, documentPath)).toBe(saved);

  await finishUpload();
  await uploadsSettled(page);
  expect(await notices.jsonValue()).toEqual([]);
  expect(await readSource(page, workerServer.baseURL, documentPath)).toBe(saved);
});

test('SRC-UPLOAD: a poster upload says that a shared page cannot load its file after its address was typed into a video that spreads other attributes', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = newRunId();
  const documentPath = `spread-${runId}`;
  const seed = 'Before\n\n<video src="https://example.com/clip.mp4" {...extra} />\n';
  ownFolder(workerServer.contentDir, `${documentPath}.assets`);
  await api.seedDocs([{ name: documentPath, markdown: seed }]);
  await openPage(page, documentPath);
  const notices = await recordNotices(page);
  const startUpload = await holdUploads(page);
  const panel = await openPanel(page, 'video');
  await panel.getByRole('button', { name: /advanced/i }).click();
  const name = `poster-${runId}.png`;
  const finishUpload = await startUpload(
    panel,
    name,
    panel.locator('div:has(> label[for="prop-poster"]) [data-prop-upload-input]'),
  );
  const address = `/${documentPath}.assets/${name}`;
  await panel.locator('#prop-poster').fill(address);
  await panel.locator('#prop-poster').press('Tab');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(panel).toHaveCount(0);
  const saved = seed.replace(' />', ` poster="${address}" />`);
  await expect.poll(() => readSource(page, workerServer.baseURL, documentPath)).toBe(saved);

  const path = await finishUpload();
  expect(path.replace(/^\//, '')).toBe(`${documentPath}.assets/${name}`);
  await expect
    .poll(() => notices.jsonValue())
    .toEqual([
      `This tag does not share ${name} on a shared page while it spreads other attributes. To share it from this tag, remove the spread in Markdown source.`,
    ]);
  expect(await readSource(page, workerServer.baseURL, documentPath)).toBe(saved);
});

for (const { saves, attributes, destination, unused } of [
  {
    saves: 'another destination than its last src',
    attributes: (own: string) => `src="https://example.com/other.png" src="${own}" sourceUrl={123}`,
    destination: (_own: string) => '123',
    unused: true,
  },
  {
    saves: 'its file, which only its sourceUrl names',
    attributes: (own: string) => `sourceUrl="${own}"`,
    destination: (own: string) => own,
    unused: false,
  },
]) {
  test(`SRC-UPLOAD: an upload ${unused ? 'names its file as unused' : 'says nothing'} when an edited CommonMark image block saves ${saves}`, async ({
    page,
    api,
    workerServer,
  }) => {
    const runId = newRunId();
    const documentPath = `saved-${runId}`;
    ownFolder(workerServer.contentDir, `${documentPath}.assets`);
    await api.seedDocs([
      { name: documentPath, markdown: 'Before\n\n![a](https://example.com/old.png)\n' },
    ]);
    await openPage(page, documentPath);
    const notices = await recordNotices(page);
    const startUpload = await holdUploads(page);
    const name = uniqueAssetName('picked.png', runId);
    const finishUpload = await startUpload(await openPanel(page, 'CommonMarkImage'), name);
    await api.replaceDoc(
      documentPath,
      `Before\n\n<CommonMarkImage ${attributes(`/${documentPath}.assets/${name}`)} alt="a" />\n`,
    );
    await expect(page.locator('[data-prop-panel]')).toHaveCount(0);
    const panel = await openPanel(page, 'CommonMarkImage');
    await panel.locator('#prop-alt').fill('edited');
    await panel.locator('#prop-alt').press('Tab');
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    const saved = `Before\n\n![edited](${destination(`/${documentPath}.assets/${name}`)})\n`;
    await expect.poll(() => readSource(page, workerServer.baseURL, documentPath)).toBe(saved);

    const path = await finishUpload();
    expect(path.replace(/^\//, '')).toBe(`${documentPath}.assets/${name}`);
    await uploadsSettled(page);
    expect(await notices.jsonValue()).toEqual(
      unused ? [CHANGED_NOTICE, unusedNotice(path)] : [CHANGED_NOTICE],
    );
    expect(await readSource(page, workerServer.baseURL, documentPath)).toBe(saved);
  });
}

test('VIDEO-POSTER: a relative poster on a page in a folder named with # loads from that folder', async ({
  page,
  api,
}) => {
  const runId = newRunId();
  const documentPath = `Sprint#2-${runId}/note`;
  await api.seedDocs([
    {
      name: documentPath,
      markdown: 'Before\n\n<video src="https://example.com/clip.mp4" poster="./thumb.png" />\n',
    },
  ]);
  await page.goto(`/#/${documentPath.replace('#', '%23')}.md`);
  await expect(editorText(page).locator('video')).toHaveAttribute(
    'poster',
    new RegExp(`^/Sprint%232-${runId}/thumb\\.png(\\?|$)`),
  );
});

test('MERMAID-UNREADABLE: a file that cannot be read is named in the error as the list shows it', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = newRunId();
  const documentPath = `mermaid-unreadable-${runId}`;
  const file = `mermaid-${runId}-re‮view.mmd`;
  await api.seedDocs([{ name: documentPath, markdown: 'Before\n\n```mermaid\n```\n' }]);
  writeOwned(workerServer.contentDir, file, 'graph LR\n  A-->B\n');
  const reads: string[] = [];
  await page.route(
    (url) => url.pathname.endsWith('/documents/content') && url.searchParams.get('path') === file,
    async (route) => {
      reads.push(new URL(route.request().url()).searchParams.get('path') ?? '');
      await route.abort();
    },
  );
  await openPage(page, documentPath);
  const notices = await recordNotices(page);
  await page.getByRole('button', { name: 'Add a Mermaid diagram' }).click();
  const picker = page.getByRole('dialog').getByRole('combobox', { name: 'Copy from a file' });
  await picker.click();
  await picker.fill(runId);
  await options(page).filter({ hasText: runId }).click();

  await expect
    .poll(() => notices.jsonValue())
    .toEqual([`Couldn't read mermaid-${runId}-re\\u202eview.mmd. Try again.`]);
  expect(reads).toEqual([file]);
});

test('SUGGEST-ESCAPE: an item chosen before Escape is not picked when it comes back to an empty list', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = newRunId();
  const documentPath = `suggest-escape-${runId}`;
  const source = `suggest-escape-source-${runId}`;
  const local = mirrorSources([['local', 'Local text.']]);
  const savedMarkdown = `<Mirror src="${source}" name="saved" />\n`;
  await api.seedDocs([
    { name: source, markdown: local },
    { name: documentPath, markdown: savedMarkdown },
  ]);
  await openPage(page, documentPath);
  const panel = await openPanel(page, 'Mirror');
  const name = panel.locator('#prop-name');
  await name.click();
  await expect(options(page)).toHaveCount(1);
  await name.press('ArrowDown');
  await expect(options(page).first()).toHaveAttribute('aria-selected', 'true');
  await name.press('Escape');

  await api.replaceDoc(source, 'Nothing to mirror yet.\n');
  await expect(panel).toContainText(`No Mirror Source blocks in ${source}`);
  await name.press('ArrowDown');
  await api.replaceDoc(source, local);
  await expect(options(page)).toHaveCount(1);
  await name.press('Enter');

  await expect(panel).toHaveCount(0);
  const reopenedPanel = await openPanel(page, 'Mirror');
  await expect(reopenedPanel.locator('#prop-name')).toHaveValue('saved');
  await expect.poll(() => page.evaluate(() => window.__activeProvider?.unsyncedChanges)).toBe(0);
  await expect(await page.request.post('/api/test-settle')).toBeOK();
  await expect.poll(() => readSource(page, workerServer.baseURL, documentPath)).toBe(savedMarkdown);
  expect(readFileSync(join(workerServer.contentDir, `${documentPath}.md`), 'utf8')).toBe(
    savedMarkdown,
  );
});

function limitsSources(count: number, exact: boolean): string {
  const entries: Array<readonly [string, string]> = Array.from({ length: count }, (_, n) => [
    `limits-${n}`,
    `Limit ${n}.`,
  ]);
  if (exact) entries.push(['limits', 'The limits.']);
  return mirrorSources(entries);
}

test('SUGGEST-EXACT: Enter picks the item named exactly by the text, also past the first 50 matches', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = newRunId();
  const documentPath = `suggest-exact-${runId}`;
  const source = `suggest-exact-source-${runId}`;
  await api.seedDocs([
    { name: source, markdown: limitsSources(60, true) },
    { name: documentPath, markdown: `<Mirror src="${source}" />\n` },
  ]);
  await openPage(page, documentPath);
  const panel = await openPanel(page, 'Mirror');
  const name = panel.locator('#prop-name');
  await name.fill('limits');
  await expect(options(page).filter({ hasText: 'The limits.' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await name.press('Enter');

  await expect(componentBlock(page, 'Mirror')).toContainText('The limits.');
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toBe(`<Mirror src="${source}" name="limits" />\n`);
});

test('SUGGEST-KEEP: a highlighted item stays in the list when an exact match arrives past the first 50', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = newRunId();
  const documentPath = `suggest-keep-${runId}`;
  const source = `suggest-keep-source-${runId}`;
  await api.seedDocs([
    { name: source, markdown: limitsSources(50, false) },
    { name: documentPath, markdown: `<Mirror src="${source}" />\n` },
  ]);
  await openPage(page, documentPath);
  const panel = await openPanel(page, 'Mirror');
  const name = panel.locator('#prop-name');
  await name.fill('limits');
  await expect(options(page)).toHaveCount(50);
  await name.press('ArrowUp');
  const last = options(page).filter({ hasText: 'Limit 49.' });
  await expect(last).toHaveAttribute('aria-selected', 'true');

  await api.replaceDoc(source, limitsSources(50, true));
  await expect(options(page).filter({ hasText: 'The limits.' })).toHaveCount(1);
  await expect(options(page)).toHaveCount(50);
  await expect(last).toHaveAttribute('aria-selected', 'true');
  await name.press('Enter');

  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toBe(`<Mirror src="${source}" name="limits-49" />\n`);
});

const PRICING = mirrorSources([
  ['plans', 'Starter is free. Team is $8 per seat.'],
  ['faq', 'Can I switch plans?'],
]);

test('MIRROR-SRC-LIST: Src lists the pages that hold a Mirror Source by title and path, and picks the full page path', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = newRunId();
  const documentPath = `mirror-src-list-${newRunId()}`;
  const handbook = `team-${runId}/handbook`;
  await api.seedDocs([
    { name: `pricing-${runId}`, markdown: `# Pricing ${runId}\n\n${PRICING}` },
    {
      name: handbook,
      markdown: `# Handbook ${runId}\n\n${mirrorSources([['rules', 'How we work.']])}`,
    },
    { name: `plain-${runId}`, markdown: `# Plain ${runId}\n\nNothing to mirror here.\n` },
    { name: documentPath, markdown: '<Mirror />\n' },
  ]);
  await mirrorSourcesIndexed(page, [`pricing-${runId}.md`, `${handbook}.md`]);
  await openPage(page, documentPath);
  await componentBlock(page, 'Mirror').getByRole('button', { name: 'Choose a source' }).click();
  const src = page.locator('[data-prop-panel] #prop-src');
  await src.fill(runId);
  await expect(options(page)).toHaveText([
    new RegExp(`^Pricing ${runId}\\s*pricing-${runId}\\.md$`),
    new RegExp(`^Handbook ${runId}\\s*${handbook}\\.md$`),
  ]);
  await src.fill(`team-${runId}/hand`);
  await expect(options(page)).toHaveCount(1);
  await options(page).first().click();
  await expect(src).toHaveValue(`${handbook}.md`);
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toBe(`<Mirror src="${handbook}.md" />\n`);
  const block = componentBlock(page, 'Mirror');
  await expect(block).toContainText(`No Mirror Source name selected for ${handbook}.md`);
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-prop-panel]')).toHaveCount(0);
  await block.getByRole('button', { name: 'Choose a name' }).click();
  await expect(page.locator('[data-prop-panel] #prop-name')).toBeFocused();
});

test('MIRROR-SRC-LIST: Src lists every page with a Mirror Source when more than six hold one only in the body, and an .mdx page', async ({
  page,
  api,
}) => {
  const runId = newRunId();
  const documentPath = `mirror-src-many-${runId}`;
  const sources = Array.from({ length: 7 }, (_, index) => `holder-${runId}-${index + 1}`);
  const mdx = `holder-${runId}-mdx`;
  const twice = `holder-${runId}-twice.md`;
  await api.seedDocs([
    { name: `${twice}.md`, markdown: mirrorSources([['part', 'A part.']]) },
    { name: `${twice}x.md`, markdown: 'Nothing to mirror here.\n' },
    ...sources.map((name) => ({ name, markdown: mirrorSources([['part', 'A part.']]) })),
    { name: `${mdx}.mdx`, markdown: mirrorSources([['part', 'A part.']]) },
    { name: `holder-${runId}-plain`, markdown: 'Nothing to mirror here.\n' },
    { name: documentPath, markdown: '<Mirror />\n' },
  ]);
  await mirrorSourcesIndexed(page, [
    ...sources.map((name) => `${name}.md`),
    `${mdx}.mdx`,
    `${twice}.md`,
  ]);
  await openPage(page, documentPath);
  await componentBlock(page, 'Mirror').getByRole('button', { name: 'Choose a source' }).click();
  const src = page.locator('[data-prop-panel] #prop-src');
  await src.fill(`holder-${runId}`);
  await expect(options(page)).toHaveCount(9);
  await expect(options(page).filter({ hasText: `${mdx}.mdx` })).toHaveCount(1);
  await expect(
    options(page).filter({ hasText: new RegExp(`holder-${runId}-twice\\.md\\.md$`) }),
  ).toHaveCount(1);
  await expect(options(page).filter({ hasText: `${twice}x` })).toHaveCount(0);
  await expect(options(page).filter({ hasText: `holder-${runId}-plain` })).toHaveCount(0);
});

test('MIRROR-SRC-LIST: Enter saves the typed page that holds no Mirror Source, not the listed page that starts with it', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = newRunId();
  const documentPath = `mirror-src-enter-${runId}`;
  const plain = `guide-${runId}`;
  const source = `${plain}-v2`;
  await api.seedDocs([
    { name: plain, markdown: 'Nothing to mirror here.\n' },
    { name: source, markdown: PRICING },
    { name: documentPath, markdown: '<Mirror />\n' },
  ]);
  await mirrorSourcesIndexed(page, [`${source}.md`]);
  await openPage(page, documentPath);
  await componentBlock(page, 'Mirror').getByRole('button', { name: 'Choose a source' }).click();
  const src = page.locator('[data-prop-panel] #prop-src');
  await src.fill(`guide-${runId}-`);
  await expect(options(page)).toHaveText([new RegExp(`${source}\\.md$`)]);
  await src.fill(plain);
  await expect(options(page)).toHaveCount(2);
  await src.press('Enter');
  await expect(src).toHaveValue(`${plain}.md`);
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toBe(`<Mirror src="${plain}.md" />\n`);

  await src.fill(`/${source}.md`);
  await src.press('Enter');
  await expect(src).toHaveValue(`${source}.md`);
  await src.fill(`/${plain}.md`);
  await expect(options(page).first()).toBeVisible();
  await src.press('Enter');
  await expect(src).toHaveValue(`${plain}.md`);
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toBe(`<Mirror src="${plain}.md" />\n`);
});

type SourceLookup = 'down' | readonly string[];

async function answerSourceLookup(page: Page, answer: () => SourceLookup): Promise<void> {
  await page.route(
    (url) => /\/v1\/brains\/[^/]+\/search$/.test(url.pathname),
    async (route) => {
      const request = route.request();
      if (request.method() !== 'QUERY' || request.postDataJSON()?.query !== 'MirrorSource') {
        await route.continue();
        return;
      }
      const lookup = answer();
      if (lookup === 'down') {
        await route.fulfill({ status: 500, json: { message: 'The search is down.' } });
        return;
      }
      await route.fulfill({
        json: {
          items: lookup.map((path) => ({ kind: 'document', path, title: path, snippet: null })),
        } satisfies SearchSuccess,
      });
    },
  );
}

const LOOKUP_REFRESH_WAIT = { timeout: 30_000 };

test('MIRROR-SRC-LIST: Src lists every page while the lookup of Mirror Source pages fails, and narrows again after it', async ({
  page,
  api,
}) => {
  const runId = newRunId();
  const documentPath = `mirror-outage-${runId}`;
  const source = `lookup-${runId}-pricing`;
  const plain = `lookup-${runId}-notes`;
  await api.seedDocs([
    { name: source, markdown: PRICING },
    { name: plain, markdown: 'Nothing to mirror here.\n' },
    { name: documentPath, markdown: '<Mirror />\n' },
  ]);
  let lookup: SourceLookup = [];
  await answerSourceLookup(page, () => lookup);
  await openPage(page, documentPath);
  await componentBlock(page, 'Mirror').getByRole('button', { name: 'Choose a source' }).click();
  const src = page.locator('[data-prop-panel] #prop-src');
  await src.click();
  await expect(page.getByText('No page has a Mirror Source block.').first()).toBeVisible();

  lookup = 'down';
  await src.fill(`lookup-${runId}`);
  await expect(options(page)).toHaveText(
    [new RegExp(`${plain}\\.md$`), new RegExp(`${source}\\.md$`)],
    LOOKUP_REFRESH_WAIT,
  );

  lookup = [`${source}.md`];
  await expect(options(page)).toHaveText([new RegExp(`${source}\\.md$`)], LOOKUP_REFRESH_WAIT);
});

test('MIRROR-NAMES: Name lists the Mirror Sources of the page and narrows them by name or text', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = newRunId();
  const documentPath = `mirror-names-${runId}`;
  const source = `mirror-names-source-${runId}`;
  await api.seedDocs([
    { name: source, markdown: PRICING },
    { name: documentPath, markdown: `<Mirror src="${source}" />\n` },
  ]);
  await openPage(page, documentPath);
  const panel = await openPanel(page, 'Mirror');
  await expect(panel.locator(NAME_ARROW)).toBeVisible();
  const name = panel.locator('#prop-name');
  await name.click();
  await expect(options(page)).toHaveText([
    /^plans\s*Starter is free\. Team is \$8 per seat\.$/,
    /^faq\s*Can I switch plans\?$/,
  ]);
  await name.fill('fa');
  await expect(options(page)).toHaveText([/^faq/]);
  await name.fill('seat');
  await expect(options(page)).toHaveText([/^plans/]);
  await name.fill('');
  await options(page).filter({ hasText: 'Can I switch plans?' }).click();
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toBe(`<Mirror src="${source}" name="faq" />\n`);
});

test('MIRROR-ODD-VALUES: a numeric Src names the page its digits spell, and a valueless Name shows empty', async ({
  page,
  api,
}) => {
  const digits = `4${Date.now()}`;
  const runId = newRunId();
  const numeric = `mirror-numeric-${runId}`;
  const valueless = `mirror-valueless-${runId}`;
  const source = `mirror-valueless-source-${runId}`;
  await api.seedDocs([
    { name: digits, markdown: mirrorSources([['answer', 'Forty-two.']]) },
    { name: source, markdown: PRICING },
    { name: numeric, markdown: `<Mirror src={${digits}} name="plans" />\n` },
    { name: valueless, markdown: `<Mirror src="${source}" name />\n` },
  ]);
  await openPage(page, numeric);
  const panel = await openPanel(page, 'Mirror');
  await expect(panel.locator('#prop-src')).toHaveValue(digits);
  await panel.locator('#prop-name').fill('');
  await expect(options(page)).toHaveText([/^answer\s*Forty-two\.$/]);

  await openPage(page, valueless);
  const second = await openPanel(page, 'Mirror');
  await expect(second.locator('#prop-name')).toHaveValue('');
});

test('MIRROR-IME: Enter that confirms an IME composition picks no page', async ({ page, api }) => {
  const runId = newRunId();
  const documentPath = `mirror-ime-${newRunId()}`;
  const source = `mirror-ime-source-${runId}`;
  await api.seedDocs([
    { name: source, markdown: PRICING },
    { name: documentPath, markdown: '<Mirror />\n' },
  ]);
  await openPage(page, documentPath);
  await componentBlock(page, 'Mirror').getByRole('button', { name: 'Choose a source' }).click();
  const src = page.locator('[data-prop-panel] #prop-src');
  await src.fill(runId.slice(0, 4));
  const cdp = await page.context().newCDPSession(page);
  try {
    const rest = runId.slice(4);
    await cdp.send('Input.imeSetComposition', {
      text: rest,
      selectionStart: rest.length,
      selectionEnd: rest.length,
    });
    await expect(options(page)).toHaveCount(1);
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 229,
      nativeVirtualKeyCode: 229,
    });
    await cdp.send('Input.insertText', { text: rest });
  } finally {
    await cdp.detach();
  }
  await expect(src).toHaveValue(runId);
  await expect(options(page)).toHaveCount(1);
  await src.press('Enter');
  await expect(src).toHaveValue(`${source}.md`);
});

for (const { withSources, markdown, delivered } of [
  {
    withSources: 'with Mirror Sources',
    markdown: PRICING,
    delivered: 'Starter is free. Team is $8 per seat.',
  },
  {
    withSources: 'without Mirror Sources',
    markdown: 'This page only names MirrorSource in its text.\n',
    delivered: 'Mirror name not found.',
  },
]) {
  test(`MIRROR-NAME-CLOSED: Name stays closed for a Src page ${withSources} once focus moved from Name to Src`, async ({
    page,
    api,
    workerServer,
  }) => {
    const runId = newRunId();
    const documentPath = `mirror-closed-${newRunId()}`;
    const source = `mirror-closed-source-${runId}`;
    await api.seedDocs([
      { name: source, markdown },
      { name: documentPath, markdown: '<Mirror name="plans" />\n' },
    ]);
    const release = await holdLiveDoc(page, `${source}.md`);
    await openPage(page, documentPath);
    await componentBlock(page, 'Mirror').getByRole('button', { name: 'Choose a source' }).click();
    const panel = page.locator('[data-prop-panel]');
    const name = panel.locator('#prop-name');
    const src = panel.locator('#prop-src');
    await name.click();
    const expanded = await recordExpanded(page, '#prop-name');
    await src.fill(runId);
    const nameDialogs = await recordNameDialogs(page);
    await options(page).filter({ hasText: source }).click();
    await expect(src).toBeFocused();

    release();
    await expect(componentBlock(page, 'Mirror')).toContainText(delivered);
    await expect
      .poll(() => readSource(page, workerServer.baseURL, documentPath))
      .toContain(`src="${source}.md"`);
    await expect(src).toBeFocused();
    expect(await expanded.jsonValue()).not.toContain('true');
    expect(await nameDialogs.jsonValue()).toEqual([]);
    await expect(page.getByRole('dialog', { name: 'Mirror source names' })).toHaveCount(0);
    await expect(name).toHaveAttribute('aria-expanded', 'false');
    await expect(panel.locator('div:has(> #prop-name) [role="status"]').first()).toHaveText('');
  });
}

test('MIRROR-NAME-FOCUS: a press on the list message keeps the focus in Name', async ({
  page,
  api,
}) => {
  const runId = newRunId();
  const documentPath = `mirror-focus-${runId}`;
  const source = `mirror-focus-source-${runId}`;
  await api.seedDocs([
    { name: source, markdown: PRICING },
    { name: documentPath, markdown: `<Mirror src="${source}" />\n` },
  ]);
  await openPage(page, documentPath);
  const panel = await openPanel(page, 'Mirror');
  const name = panel.locator('#prop-name');
  await name.fill('pricnig');
  const message = page
    .getByRole('dialog', { name: 'Mirror source names' })
    .getByText(`No Mirror Source block in ${source} matches`);
  await expect(message).toBeVisible();
  await message.click();
  await expect(name).toBeFocused();
  await expect(message).toBeVisible();
});

test('MIRROR-LOADING: while the source page loads, Name says so and saves no unverified text', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = newRunId();
  const documentPath = `mirror-loading-${runId}`;
  const source = `mirror-loading-source-${runId}`;
  await api.seedDocs([
    { name: source, markdown: PRICING },
    { name: documentPath, markdown: `<Mirror src="${source}" name="plans" />\n` },
  ]);
  await page.clock.install();
  const release = await holdLiveDoc(page, `${source}.md`);
  await openPage(page, documentPath);
  await pausePageClock(page);
  const panel = await openPanel(page, 'Mirror');
  const name = panel.locator('#prop-name');
  const loading = page
    .getByRole('dialog', { name: 'Mirror source names' })
    .getByText(LOADING_NAMES);
  await name.click();
  await name.press('ArrowDown');
  await expect(loading).toBeVisible();
  await name.fill('faq');
  await expect(loading).toBeVisible();
  await name.press('Tab');
  await expect(name).toHaveValue('plans');

  await page.clock.resume();
  release();
  await name.fill('faq');
  await expect(options(page)).toHaveCount(1);
  await expect(loading).toHaveCount(0);
  await name.press('Tab');
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toBe(`<Mirror src="${source}" name="faq" />\n`);
});

test('MIRROR-LOADING: while the page list loads, a Src it does not hold yet saves no unverified Name', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = newRunId();
  const documentPath = `mirror-listing-${runId}`;
  const source = `mirror-listing-source-${runId}`;
  const known = `mirror-listing-known-${runId}`;
  await api.seedDocs([
    { name: known, markdown: PRICING },
    { name: documentPath, markdown: `<Mirror src="${source}" name="plans" />\n` },
  ]);
  await mirrorSourcesIndexed(page, [`${known}.md`]);
  await openPage(page, documentPath);
  await expect(componentBlock(page, 'Mirror')).toBeVisible();
  await expect.poll(() => savedPageList(page)).toContain(known);
  expect(await savedPageList(page)).not.toContain(source);
  await page.goto('about:blank');
  writeOwned(workerServer.contentDir, `${source}.md`, PRICING);
  await expect.poll(() => documentExists(page, workerServer.baseURL, `${source}.md`)).toBe(true);
  const held = Promise.withResolvers<void>();
  await page.route(isPageListRequest, async (route) => {
    await held.promise;
    await route.continue();
  });
  await page.goto(`/#/${documentPath}.md`);
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
  try {
    const panel = await openPanel(page, 'Mirror');
    const src = panel.locator('#prop-src');
    await src.fill(runId);
    await expect(options(page).filter({ hasText: known })).toHaveCount(1);
    await expect(options(page).filter({ hasText: source })).toHaveCount(0);
    await src.fill(source);
    const name = panel.locator('#prop-name');
    await name.fill('faq');
    await expect(
      page.getByRole('dialog', { name: 'Mirror source names' }).getByText(LOADING_NAMES),
    ).toBeVisible();
    await name.press('Tab');
    await expect(name).toHaveValue('plans');
    await name.fill('');
    await name.press('Tab');
    await expect
      .poll(() => readSource(page, workerServer.baseURL, documentPath))
      .toBe(`<Mirror src="${source}" name="" />\n`);

    await name.fill('unlisted');
    held.resolve();
    await name.press('Tab');
    await expect(name).toHaveValue('');
    await name.click();
    await expect(options(page)).toHaveText([/plans/, /faq/]);
    expect(await readSource(page, workerServer.baseURL, documentPath)).toBe(
      `<Mirror src="${source}" name="" />\n`,
    );
  } finally {
    held.resolve();
  }
});

test('MIRROR-LOADING: with no Src, Name takes typed text while the page list loads', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = newRunId();
  const documentPath = `mirror-nosrc-${runId}`;
  await api.seedDocs([{ name: documentPath, markdown: '<Mirror name="plans" />\n' }]);
  await openPage(page, documentPath);
  const held = Promise.withResolvers<void>();
  await page.route(isPageListRequest, async (route) => {
    await held.promise;
    await route.continue();
  });
  await page.reload();
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
  try {
    const panel = await openPanel(page, 'Mirror');
    await panel.locator('#prop-name').fill('faq');
    await panel.locator('#prop-name').press('Tab');
    await expect
      .poll(() => readSource(page, workerServer.baseURL, documentPath))
      .toBe('<Mirror name="faq" />\n');
  } finally {
    held.resolve();
  }
});

test('MIRROR-LOADING: Name takes typed text when the page list cannot load', async ({
  page,
  api,
  workerServer,
}) => {
  const runId = newRunId();
  const documentPath = `mirror-nolist-${runId}`;
  const source = `mirror-nolist-source-${runId}`;
  await api.seedDocs([
    { name: source, markdown: PRICING },
    { name: documentPath, markdown: `<Mirror src="${source}" name="plans" />\n` },
  ]);
  await page.route(isPageListRequest, (route) =>
    route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"down"}' }),
  );
  const listFailed = page.waitForEvent('console', (message) =>
    message.text().includes('[PageListContext] Failed to load pages'),
  );
  await openPage(page, documentPath);
  await listFailed;
  const panel = await openPanel(page, 'Mirror');
  const name = panel.locator('#prop-name');
  await name.fill('faq');
  await name.press('ArrowDown');
  await expect(
    page.getByRole('dialog', { name: 'Mirror source names' }).getByText(LOADING_NAMES),
  ).toHaveCount(0);
  await name.press('Tab');
  await expect
    .poll(() => readSource(page, workerServer.baseURL, documentPath))
    .toBe(`<Mirror src="${source}" name="faq" />\n`);
});

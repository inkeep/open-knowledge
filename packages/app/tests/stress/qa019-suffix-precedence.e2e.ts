import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { E2E_PAGE_MODULES_SOURCE } from '../../src/build/prebuilt-dev-contract.ts';
import type { PageListCacheSnapshot } from '../../src/editor/page-list-cache';
import type * as PageModules from '../../src/test-utils/e2e-page-modules.ts';
import { isBrainTreeListing, readListedDocumentNames } from '../brain-listing.test-helper';
import {
  deleteBrainPath,
  documentContentUrl,
  expect,
  runsOnConvergedHost,
  servedModuleUrl,
  toggleMode,
  waitForActiveProviderSynced,
} from './_helpers';
import { test } from './qa019-click-capture.test-helper';

const WYSIWYG = '.ProseMirror:not(.composer-prosemirror)';
const ownedContentPaths: string[] = [];
const listingReleases = new WeakMap<Page, () => void>();

test.afterEach(async ({ page }) => {
  listingReleases.get(page)?.();
  await page.unrouteAll({ behavior: 'wait' });
  for (const path of ownedContentPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

async function json<T>(url: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('openknowledge-connection-type', 'browser');
  const r = await fetch(url, { ...init, headers });
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return (await r.json()) as T;
}

async function pageNames(baseURL: string): Promise<string[]> {
  return (await readListedDocumentNames(baseURL)).sort();
}

async function docContent(baseURL: string, path: string): Promise<string> {
  const body = await json<{ content: string }>(documentContentUrl(path, baseURL));
  return body.content;
}

async function readDoc(
  baseURL: string,
  path: string,
): Promise<{ status: number; content: string | null }> {
  const r = await fetch(documentContentUrl(path, baseURL), {
    headers: { 'openknowledge-connection-type': 'browser' },
  });
  if (!r.ok) return { status: r.status, content: null };
  const body = (await r.json()) as { content: string };
  return { status: r.status, content: body.content };
}

async function forwardTargets(baseURL: string, path: string): Promise<string[]> {
  const body = await json<{ items: Array<{ kind: string; target?: string }> }>(
    `${baseURL}/v1/brains/local/links/forward?path=${encodeURIComponent(path)}`,
  );
  return body.items
    .filter(
      (l) =>
        (l.kind === 'document' || l.kind === 'missing_document') && typeof l.target === 'string',
    )
    .map((l) => l.target as string)
    .sort();
}

async function backlinkSources(baseURL: string, path: string): Promise<string[]> {
  const body = await json<{ items: Array<{ path: string }> }>(
    `${baseURL}/v1/brains/local/links/backlinks?path=${encodeURIComponent(path)}`,
  );
  return body.items.map((b) => b.path).sort();
}

async function expectExactHash(page: Page, address: string, label: string): Promise<void> {
  await page
    .waitForFunction(
      (d) => {
        const h = decodeURIComponent(window.location.hash);
        return h === `#/${d}` || h.startsWith(`#/${d}#`);
      },
      address,
      { timeout: 20_000 },
    )
    .catch(async (cause: unknown) => {
      process.stderr.write(
        `QA019-HASH-TIMEOUT ${JSON.stringify({
          label,
          address,
          error:
            cause instanceof Error
              ? { name: cause.name, message: cause.message, stack: cause.stack }
              : { value: String(cause) },
        })}\n`,
      );
      throw new Error(
        `${label}: expected hash #/${address}, got ${decodeURIComponent(page.url().split('#').slice(1).join('#') ? `#${page.url().split('#').slice(1).join('#')}` : '')}`,
        { cause },
      );
    });
}

async function openDoc(page: Page, documentPath: string): Promise<void> {
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await page.waitForSelector(WYSIWYG);
  await page.keyboard.press('Escape');
  await page.locator(`${WYSIWYG} h1`).first().click();
}

test('QA-019: exact / one-suffix-stripped / original-fuzzy precedence agrees across every channel', async ({
  page,
  api,
  workerServer,
  qa019Capture,
}) => {
  const { baseURL } = workerServer;
  test.setTimeout(240_000);
  const K = randomUUID().slice(0, 8);
  const SRC = `src-${K}`;
  const PLAIN = `d1-${K}/x`;
  const DOTTED = `d1-${K}/x.md`;
  const BETA = `notes-${K}/beta`;
  const DECOY = `notes-${K}/beta-md`;
  const FUZZ = `sub-${K}/q.md`;
  const MDX = `mx-${K}/page`;
  const INDEX = `idx-${K}/index`;
  const MISS = `missing-${K}`;

  const pathOf = (documentPath: string) =>
    `${documentPath}${documentPath === MDX ? '.mdx' : '.md'}`;
  const corpus = [
    `[[${DOTTED}]]`,
    `[[${DOTTED}.md]]`,
    `[[${PLAIN}]]`,
    `[[${BETA}.md]]`,
    `[[${BETA}.md#intro|Beta Alias]]`,
    '[[q.md]]',
    `[[${MDX}.mdx]]`,
    `[[idx-${K}]]`,
    '[[BETA]]',
    `[[${MISS}]]`,
  ];

  await api.seedDocs([
    { name: `${PLAIN}.md`, markdown: `# X Plain\n\nmarker MKPLAIN${K}\n` },
    {
      name: `${BETA}.md`,
      markdown: `# Beta\n\nmarker MKBETA${K}\n\n## intro\n\nIntro body.\n`,
    },
    { name: `${DECOY}.md`, markdown: `# Beta Decoy\n\nmarker MKBETAMD${K}\n` },
    { name: `${MDX}.mdx`, markdown: `# Page Mdx\n\nmarker MKMDX${K}\n` },
    { name: `${INDEX}.md`, markdown: `# Index\n\nmarker MKINDEX${K}\n` },
    {
      name: `${SRC}.md`,
      markdown: `# Source\n\n${corpus.map((l, i) => `L${i + 1} ${l}`).join('\n\n')}\n`,
    },
  ]);

  const dottedFiles: Array<[string, string]> = [
    [`d1-${K}/x.md.md`, `# X Dotted\n\nmarker MKDOTTED${K}\n`],
    [`sub-${K}/q.md.md`, `# Q Dotted\n\nmarker MKFUZZ${K}\n`],
  ];
  for (const [rel, markdown] of dottedFiles) {
    const full = join(workerServer.contentDir, rel);
    ownedContentPaths.push(join(workerServer.contentDir, rel.split('/')[0] ?? rel));
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, markdown, 'utf-8');
  }
  expect(existsSync(join(workerServer.contentDir, `sub-${K}/q.md`))).toBe(false);
  const rescan = await fetch(`${baseURL}/api/test-rescan-files`, { method: 'POST' });
  expect(rescan.ok).toBe(true);
  if (!runsOnConvergedHost()) {
    const backlinkRescan = await fetch(`${baseURL}/api/test-rescan-backlinks`, { method: 'POST' });
    expect(backlinkRescan.ok).toBe(true);
  }

  await expect
    .poll(() => pageNames(baseURL), { timeout: 30_000 })
    .toEqual(
      expect.arrayContaining([SRC, PLAIN, DOTTED, BETA, DECOY, FUZZ, MDX, INDEX].map(pathOf)),
    );
  const names = await pageNames(baseURL);
  expect(names).not.toContain('q.md');
  expect(names).not.toContain(FUZZ);
  expect(await docContent(baseURL, `${PLAIN}.md`)).toContain(`MKPLAIN${K}`);
  const dottedReadBack = await readDoc(baseURL, `${DOTTED}.md`);
  const fuzzReadBack = await readDoc(baseURL, `${FUZZ}.md`);
  expect(dottedReadBack.status).toBe(200);
  expect(dottedReadBack.content).toContain(`MKDOTTED${K}`);
  expect(dottedReadBack.content).not.toContain(`MKPLAIN${K}`);
  expect(fuzzReadBack.status).toBe(200);
  expect(fuzzReadBack.content).toContain(`MKFUZZ${K}`);
  expect(await docContent(baseURL, DOTTED)).toContain(`MKPLAIN${K}`);
  expect((await readDoc(baseURL, FUZZ)).status).toBe(404);

  const expectedTargets = [PLAIN, DOTTED, BETA, FUZZ, MDX, INDEX].map(pathOf).sort();
  await expect
    .poll(() => forwardTargets(baseURL, pathOf(SRC)), { timeout: 30_000 })
    .toEqual(expect.arrayContaining(expectedTargets));
  const actualTargets = await forwardTargets(baseURL, pathOf(SRC));
  expect(actualTargets.filter((t) => !expectedTargets.includes(t)).sort()).toEqual(
    [MISS].filter((m) => actualTargets.includes(m)),
  );
  expect(actualTargets).not.toContain(pathOf(DECOY));
  expect(await backlinkSources(baseURL, pathOf(DECOY))).toEqual([]);
  for (const target of expectedTargets) {
    expect(await backlinkSources(baseURL, target), `backlinks of ${target}`).toEqual([pathOf(SRC)]);
  }

  const deadLinks = await json<{ items: Array<{ target: string }> }>(
    `${baseURL}/v1/brains/local/links/dead`,
    {
      method: 'QUERY',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourcePaths: [pathOf(SRC)] }),
    },
  );
  expect(deadLinks.items.map((d) => d.target).sort()).toEqual([MISS]);

  await api.replaceDoc(SRC, `# Source\n\n${corpus.map((l, i) => `L${i + 1} ${l}`).join('\n\n')}\n`);

  const richCases: Array<{ label: string; selector: string; doc: string; marker: string }> = [
    { label: 'L1 exact-path', selector: DOTTED, doc: PLAIN, marker: 'MKPLAIN' },
    { label: 'L2 exact-double-suffix', selector: `${DOTTED}.md`, doc: DOTTED, marker: 'MKDOTTED' },
    { label: 'L3 plain-exact', selector: PLAIN, doc: PLAIN, marker: 'MKPLAIN' },
    { label: 'L4 exact-path-over-decoy', selector: `${BETA}.md`, doc: BETA, marker: 'MKBETA' },
    {
      label: 'L6 original-fuzzy-after-stripped-miss',
      selector: 'q.md',
      doc: FUZZ,
      marker: 'MKFUZZ',
    },
    { label: 'L7 exact-mdx', selector: `${MDX}.mdx`, doc: MDX, marker: 'MKMDX' },
    { label: 'L9 case-insensitive-basename', selector: 'BETA', doc: BETA, marker: 'MKBETA' },
  ];

  const observedHashes: Record<string, string> = {};
  for (const c of richCases) {
    await openDoc(page, SRC);
    const chip = page.locator(`${WYSIWYG} [data-wiki-link][data-target="${c.selector}"]`).first();
    await expect(chip, `${c.label}: chip present`).toBeVisible({ timeout: 20_000 });
    if (c.label === 'L3 plain-exact') {
      expect(
        await page.evaluate(() => {
          return window.__test_pageListCache?.invalidate() ?? false;
        }),
      ).toBe(true);
      expect(
        await page.evaluate(() => window.__test_pageListCache?.beginRefresh() ?? 0),
      ).toBeGreaterThan(0);
      expect(await page.evaluate(() => window.__test_pageListCache?.isNull() ?? false)).toBe(true);
    }
    await qa019Capture.arm(chip, c.label);
    await chip.click();
    if (c.label === 'L3 plain-exact') {
      await expect(page.locator('[data-ok-prop-panel]')).toBeVisible();
      expect(await page.evaluate(() => decodeURIComponent(window.location.hash))).toBe(
        `#/${SRC}.md`,
      );
      expect(await page.evaluate(() => window.__test_pageListCache?.isNull() ?? false)).toBe(true);
      expect(
        await page.evaluate(() => {
          return window.__test_pageListCache?.republish() ?? false;
        }),
      ).toBe(true);
    }
    await expectExactHash(page, pathOf(c.doc), c.label);
    await expect(page.locator(WYSIWYG), `${c.label}: landed marker`).toContainText(
      `${c.marker}${K}`,
      { timeout: 20_000 },
    );
    observedHashes[c.label] = await page.evaluate(() => decodeURIComponent(window.location.hash));
  }

  await openDoc(page, SRC);
  const cancelledChip = page.locator(`${WYSIWYG} [data-wiki-link][data-target="${PLAIN}"]`);
  expect(await page.evaluate(() => window.__test_pageListCache?.invalidate() ?? false)).toBe(true);
  expect(
    await page.evaluate(() => window.__test_pageListCache?.beginRefresh() ?? 0),
  ).toBeGreaterThan(0);
  expect(await page.evaluate(() => window.__test_pageListCache?.isNull() ?? false)).toBe(true);
  await qa019Capture.arm(cancelledChip, 'cancelled unresolved click');
  await cancelledChip.click();
  await expect(page.locator('[data-ok-prop-panel]')).toBeVisible();
  await page.locator(`${WYSIWYG} h1`).first().click();
  expect(await page.evaluate(() => window.__test_pageListCache?.isNull() ?? false)).toBe(true);
  expect(await page.evaluate(() => window.__test_pageListCache?.republish() ?? false)).toBe(true);
  expect(await page.evaluate(() => decodeURIComponent(window.location.hash))).toBe(`#/${SRC}.md`);

  await openDoc(page, SRC);
  const folderChip = page.locator(`${WYSIWYG} [data-wiki-link][data-target="idx-${K}"]`).first();
  await expect(folderChip, 'L8 folder-index chip present').toBeVisible({ timeout: 20_000 });
  await qa019Capture.arm(folderChip, 'L8 folder-index app click');
  await folderChip.click();
  await expectExactHash(page, `idx-${K}/`, 'L8 folder-index app click');
  observedHashes['L8 folder-index'] = await page.evaluate(() =>
    decodeURIComponent(window.location.hash),
  );
  await openDoc(page, INDEX);
  await expect(page.locator(WYSIWYG), 'L8 resolver target is a real document').toContainText(
    `MKINDEX${K}`,
    { timeout: 20_000 },
  );

  await openDoc(page, SRC);
  const aliasChip = page.locator(`${WYSIWYG} [data-wiki-link]`).filter({ hasText: 'Beta Alias' });
  await expect(aliasChip, 'L5 alias chip present').toBeVisible({ timeout: 20_000 });
  await qa019Capture.arm(aliasChip, 'L5 alias+heading');
  await aliasChip.click();
  await expectExactHash(page, `${BETA}.md`, 'L5 alias+heading');
  await expect(page.locator(WYSIWYG)).toContainText(`MKBETA${K}`, { timeout: 20_000 });
  const aliasHash = page.url();

  const missChip = page.locator(`${WYSIWYG} [data-wiki-link][data-target="${MISS}"]`);

  await openDoc(page, SRC);
  await expect(missChip).toBeVisible({ timeout: 20_000 });
  await toggleMode(page, 'source');
  const sourceLinks = page.locator('.cm-content .cm-wiki-link');
  await expect(sourceLinks).toHaveCount(corpus.length, { timeout: 20_000 });
  const brokenLinks = page.locator('.cm-content .cm-wiki-link-broken');
  await expect(brokenLinks).toHaveCount(1, { timeout: 20_000 });
  await expect(brokenLinks.first()).toContainText(MISS);

  const dottedSourceLink = page
    .locator('.cm-content .cm-wiki-link')
    .filter({ hasText: pathOf(DOTTED) })
    .first();
  await expect(dottedSourceLink).toBeVisible({ timeout: 20_000 });
  const openedPromise = page.context().waitForEvent('page', { timeout: 20_000 });
  await qa019Capture.arm(dottedSourceLink, 'source ctrl-click on the exact dotted identity');
  await dottedSourceLink.click({ modifiers: ['ControlOrMeta'] });
  const opened = await openedPromise;
  await expectExactHash(opened, `${DOTTED}.md`, 'source ctrl-click on the exact dotted identity');
  await waitForActiveProviderSynced(opened);
  await toggleMode(opened, 'wysiwyg');
  await expect(opened.locator(WYSIWYG)).toContainText(`MKDOTTED${K}`, { timeout: 20_000 });
  await expect(opened.locator(WYSIWYG)).not.toContainText(`MKPLAIN${K}`);
  await opened.close();

  process.stdout.write(
    `QA019-OBSERVED ${JSON.stringify({
      K,
      forwardTargets: actualTargets,
      deadLinks: deadLinks.items.map((d) => d.target),
      aliasHash,
      observedHashes,
      dottedReadBack,
      fuzzReadBack,
      srcBytes: await docContent(baseURL, `${SRC}.md`),
    })}\n`,
  );
});

test('QA-019: cache-missing new-tab click is not replayed after cache republication', async ({
  page,
  api,
  workerServer,
}) => {
  const { baseURL } = workerServer;
  const K = randomUUID().slice(0, 8);
  const SRC = `src-${K}`;
  const TARGET = `target-${K}`;
  await api.seedDocs([
    { name: `${TARGET}.md`, markdown: `# Target\n\nmarker MKTARGET${K}\n` },
    { name: `${SRC}.md`, markdown: `# Source\n\n[[${TARGET}]]\n` },
  ]);
  await expect
    .poll(() => pageNames(baseURL), { timeout: 30_000 })
    .toEqual(expect.arrayContaining([`${SRC}.md`, `${TARGET}.md`]));
  await openDoc(page, SRC);
  const chip = page.locator(`${WYSIWYG} [data-wiki-link][data-target="${TARGET}"]`).first();
  await expect(chip, 'deferred new-tab chip present').toBeVisible({ timeout: 20_000 });

  const pagesBeforeControl = page.context().pages().length;
  const controlOpenedPromise = page.context().waitForEvent('page', { timeout: 20_000 });
  await chip.click({ modifiers: ['ControlOrMeta'] });
  const controlOpened = await controlOpenedPromise;
  await expectExactHash(controlOpened, `${TARGET}.md`, 'cache-present new-tab control');
  expect(page.context().pages()).toHaveLength(pagesBeforeControl + 1);
  const listingGate = Promise.withResolvers<void>();
  listingReleases.set(page, listingGate.resolve);
  let heldListings = 0;
  await page.route(isBrainTreeListing, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    heldListings += 1;
    await listingGate.promise;
    await route.continue();
  });
  await controlOpened.close();
  expect(page.context().pages()).toHaveLength(pagesBeforeControl);
  const interim = `new-tab-refresh-${K}`;
  await api.createPage(`${interim}.md`);
  await expect.poll(() => heldListings, { timeout: 20_000 }).toBeGreaterThan(0);

  expect(await page.evaluate(() => window.__test_pageListCache?.invalidate() ?? false)).toBe(true);
  expect(
    await page.evaluate(() => window.__test_pageListCache?.beginRefresh() ?? 0),
  ).toBeGreaterThan(0);

  expect(await page.evaluate(() => window.__test_pageListCache?.isNull())).toBe(true);
  const pagesBefore = page.context().pages().length;
  await chip.click({ modifiers: ['ControlOrMeta'] });
  expect(await page.evaluate(() => decodeURIComponent(window.location.hash))).toBe(`#/${SRC}.md`);
  expect(page.context().pages()).toHaveLength(pagesBefore);

  expect(await page.evaluate(() => window.__test_pageListCache?.republish() ?? false)).toBe(true);
  listingGate.resolve();
  await expect
    .poll(() => page.evaluate(observedPageList, `${interim}.md`), { timeout: 20_000 })
    .toMatchObject({ targetPresent: true });
  await page.evaluate(() => Promise.resolve());
  expect(await page.evaluate(() => decodeURIComponent(window.location.hash))).toBe(`#/${SRC}.md`);
  expect(page.context().pages()).toHaveLength(pagesBefore);
});

function observedPageList(documentPath: string) {
  const snapshot = (window as Window & { __okPageListCache?: PageListCacheSnapshot })
    .__okPageListCache;
  const hook = window.__test_pageListCache;
  if (snapshot === undefined || hook === undefined || hook.isNull()) return null;
  return {
    targetPresent: snapshot.pages.has(documentPath),
    pages: [...snapshot.pages],
    scope: snapshot.scope,
  };
}

for (const channel of ['basename', 'folder-index']) {
  for (const publication of ['before', 'after']) {
    test(`QA-019: ${channel} navigation survives a stale non-null list (publication ${publication} click)`, async ({
      page,
      api,
      workerServer,
    }) => {
      const { baseURL } = workerServer;
      const key = randomUUID().slice(0, 8);
      const source = `source-${key}`;
      const folder = `index-${key}`;
      const target = channel === 'basename' ? `notes-${key}/beta` : `${folder}/index`;
      const linkTarget = channel === 'basename' ? 'BETA' : folder;
      const hashTarget = channel === 'basename' ? `${target}.md` : `${folder}/`;
      const marker = `MKSTALE${key}`;
      const markdown = `# Destination\n\n${marker}\n`;
      await api.seedDocs([
        { name: `${target}.md`, markdown },
        { name: `${source}.md`, markdown: `# Source\n\n[[${linkTarget}]]\n` },
      ]);
      await openDoc(page, source);
      const chip = page.locator(`${WYSIWYG} [data-wiki-link][data-target="${linkTarget}"]`);
      await expect(chip).toBeVisible({ timeout: 20_000 });
      await expect
        .poll(() => page.evaluate(observedPageList, `${target}.md`), { timeout: 20_000 })
        .toMatchObject({ targetPresent: true });

      await deleteBrainPath(
        baseURL,
        channel === 'basename' ? 'file' : 'folder',
        channel === 'basename' ? `${target}.md` : folder,
      );
      await expect
        .poll(() => page.evaluate(observedPageList, `${target}.md`), { timeout: 20_000 })
        .toMatchObject({ targetPresent: false });
      expect((await readDoc(baseURL, `${target}.md`)).status).toBe(404);

      const listingGate = new Promise<void>((resolve) => {
        listingReleases.set(page, resolve);
      });
      let heldListings = 0;
      await page.route(isBrainTreeListing, async (route) => {
        if (route.request().method() !== 'GET') return route.fallback();
        heldListings += 1;
        await listingGate;
        await route.continue();
      });
      await api.createPage(`${target}.md`);
      await api.replaceDoc(target, markdown);
      const serverRead = await readDoc(baseURL, `${target}.md`);
      expect(serverRead.status).toBe(200);
      expect(serverRead.content).toContain(marker);
      await expect.poll(() => heldListings, { timeout: 20_000 }).toBeGreaterThan(0);
      const beforeClick = await page.evaluate(observedPageList, `${target}.md`);
      expect(beforeClick).toMatchObject({ targetPresent: false });
      const releaseListing = listingReleases.get(page);
      if (releaseListing === undefined) throw new Error('Listing release was not registered');

      if (publication === 'before') {
        releaseListing();
        await expect
          .poll(() => page.evaluate(observedPageList, `${target}.md`), { timeout: 20_000 })
          .toMatchObject({ targetPresent: true });
      }
      await chip.click();
      if (publication === 'after') {
        expect(await page.evaluate(observedPageList, `${target}.md`)).toMatchObject({
          targetPresent: false,
        });
        releaseListing();
      }
      process.stdout.write(
        `QA019-ORDER ${JSON.stringify({ channel, publication, target, beforeClick, heldListings })}\n`,
      );
      await expectExactHash(page, hashTarget, `${channel} publication ${publication} click`);
      if (channel === 'folder-index') await openDoc(page, target);
      await expect(page.locator(WYSIWYG)).toContainText(marker, { timeout: 20_000 });
    });
  }
}

test('QA-019: a settled missing-target click does not replay after a later page creation', async ({
  page,
  api,
  workerServer,
}) => {
  const { baseURL } = workerServer;
  const key = randomUUID().slice(0, 8);
  const source = `source-${key}`;
  const target = `later-${key}`;
  const sourceMarker = `MKSOURCE${key}`;
  await api.seedDocs([
    { name: `${source}.md`, markdown: `# Source\n\n${sourceMarker}\n\n[[${target}]]\n` },
  ]);
  await openDoc(page, source);
  await expect
    .poll(() => page.evaluate(observedPageList, `${target}.md`), { timeout: 20_000 })
    .toMatchObject({ targetPresent: false });
  const chip = page.locator(`${WYSIWYG} [data-wiki-link][data-target="${target}"]`);
  await expect(chip).toBeVisible({ timeout: 20_000 });
  await chip.click();
  await expect(page.locator('[data-ok-prop-panel]')).toBeVisible();
  expect(await page.evaluate(() => decodeURIComponent(window.location.hash))).toBe(
    `#/${source}.md`,
  );

  await api.createPage(`${target}.md`);
  await api.replaceDoc(target, `# Later destination\n\nMKLATER${key}\n`);
  expect((await readDoc(baseURL, `${target}.md`)).status).toBe(200);
  await expect
    .poll(() => page.evaluate(observedPageList, `${target}.md`), { timeout: 20_000 })
    .toMatchObject({ targetPresent: true });
  expect(await page.evaluate(() => decodeURIComponent(window.location.hash))).toBe(
    `#/${source}.md`,
  );
  await expect(page.locator(WYSIWYG)).toContainText(sourceMarker, { timeout: 20_000 });
});

test('QA-019: an unchanged completed listing settles a missing-target click', async ({
  page,
  api,
  workerServer,
}) => {
  const { baseURL } = workerServer;
  const key = randomUUID().slice(0, 8);
  const source = `source-${key}`;
  const target = `later-${key}`;
  const interim = `interim-${key}`;
  const sourceMarker = `MKSOURCE${key}`;
  await api.seedDocs([
    { name: `${source}.md`, markdown: `# Source\n\n${sourceMarker}\n\n[[${target}]]\n` },
  ]);
  await openDoc(page, source);
  await expect
    .poll(() => page.evaluate(observedPageList, `${target}.md`), { timeout: 20_000 })
    .toMatchObject({ targetPresent: false });
  const chip = page.locator(`${WYSIWYG} [data-wiki-link][data-target="${target}"]`);
  await expect(chip).toBeVisible({ timeout: 20_000 });

  const listingGate = new Promise<void>((resolve) => {
    listingReleases.set(page, resolve);
  });
  let heldListings = 0;
  await page.route(isBrainTreeListing, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    heldListings += 1;
    await listingGate;
    await route.continue();
  });
  await api.createPage(`${interim}.md`);
  await expect.poll(() => heldListings, { timeout: 20_000 }).toBeGreaterThan(0);
  await deleteBrainPath(baseURL, 'file', `${interim}.md`);
  const beforePublication = await page.evaluateHandle(async (moduleUrl) => {
    const cache: typeof PageModules = await import(moduleUrl);
    return {
      snapshot: cache.getPageListCache(),
      generation: cache.pageListRefreshGeneration(),
      attempt: cache.pageListRefreshInFlightAttempt(),
      moduleUrl,
    };
  }, servedModuleUrl(E2E_PAGE_MODULES_SOURCE));
  const beforeClick = await beforePublication.evaluate(
    (state, sourceName) => ({
      sourcePresent: state.snapshot?.pages.has(sourceName),
      generation: state.generation,
      attempt: state.attempt,
    }),
    `${source}.md`,
  );
  expect(beforeClick.sourcePresent).toBe(true);
  expect(beforeClick.generation).toBeGreaterThan(0);
  expect(beforeClick.attempt).not.toBeNull();
  await chip.click();
  await expect(page.locator('[data-ok-prop-panel]')).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(page.locator('[data-ok-prop-panel]')).toBeHidden({ timeout: 20_000 });
  expect(
    await beforePublication.evaluate(async (prior) => {
      const cache: typeof PageModules = await import(prior.moduleUrl);
      return cache.pageListRefreshInFlightAttempt();
    }),
  ).not.toBeNull();
  const releaseListing = listingReleases.get(page);
  if (releaseListing === undefined) throw new Error('Listing release was not registered');
  releaseListing();
  await expect
    .poll(
      () =>
        beforePublication.evaluate(async (prior) => {
          const cache: typeof PageModules = await import(prior.moduleUrl);
          return {
            published: cache.pageListRefreshGeneration() > prior.generation,
            sameSnapshot: cache.getPageListCache() === prior.snapshot,
            attempt: cache.pageListRefreshInFlightAttempt(),
          };
        }),
      { timeout: 20_000 },
    )
    .toEqual({ published: true, sameSnapshot: true, attempt: null });
  await beforePublication.dispose();

  await api.createPage(`${target}.md`);
  await api.replaceDoc(target, `# Later destination\n\nMKLATER${key}\n`);
  expect((await readDoc(baseURL, `${target}.md`)).status).toBe(200);
  await expect
    .poll(() => page.evaluate(observedPageList, `${target}.md`), { timeout: 20_000 })
    .toMatchObject({ targetPresent: true });
  expect(await page.evaluate(() => decodeURIComponent(window.location.hash))).toBe(
    `#/${source}.md`,
  );
  await expect(page.locator(WYSIWYG)).toContainText(sourceMarker, { timeout: 20_000 });
  await expect(page.locator('[data-ok-prop-panel]')).toBeHidden({ timeout: 20_000 });
});

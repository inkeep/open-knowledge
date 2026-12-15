import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ElementHandle, Locator, Page } from '@playwright/test';
import {
  type ApiHelpers,
  createMp3Buffer,
  createMp4Buffer,
  createPngBuffer,
  deleteBrainPath,
  escapeRegExp,
  expect,
  test,
  uploadStored,
  waitForActiveProviderSynced,
} from './_helpers';

const EDITOR = '.ProseMirror:not(.composer-prosemirror)';
const RICH_DROP_LINE = '.prosemirror-dropcursor-block, .prosemirror-dropcursor-inline';
const SOURCE_DROP_LINE = '.cm-dropCursor';
const ANY_DROP_LINE = `${RICH_DROP_LINE}, ${SOURCE_DROP_LINE}`;
const BOTTOM_COMPOSER = '[data-testid="bottom-composer"]';
const HIGHLIGHTED_STRIP = '[data-editor-pane-tab-group][data-sidebar-strip-drop-active]';

type Mode = 'rich' | 'source';
type DropZone = 'rich-body' | 'source-body' | 'tab-strip' | 'pane' | 'other' | 'none';

interface DropRecord {
  highlighted: boolean;
  lineShown: boolean;
  zones: DropZone[];
  ended: number;
}

type RecorderWindow = Window & {
  __sidebarDropRecord?: DropRecord;
  __sidebarDropLastTarget?: EventTarget | null;
};

interface Seed {
  id: string;
  target: string;
  markdown: string;
}

interface Point {
  x: number;
  y: number;
}

test.use({ viewport: { width: 1440, height: 900 } });

const ownedContentPaths: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentPaths.splice(0)) rmSync(path, { force: true });
});

function newSeed(): Seed {
  const id = randomUUID().slice(0, 8);
  return {
    id,
    target: `sidebar-drop-target-${id}`,
    markdown: `Alpha ${id}\n\nBravo ${id}\n\nCharlie ${id}\n`,
  };
}

function visibleEditor(page: Page): Locator {
  return page.locator(`${EDITOR}:visible`);
}

function sidebarRow(page: Page, label: string): Locator {
  return page
    .locator('[data-slot="sidebar-container"]')
    .getByRole('treeitem', { name: label, exact: true });
}

async function seedTarget(api: ApiHelpers, seed: Seed, extraDocs: string[] = []): Promise<void> {
  await api.seedDocs([
    { name: `${seed.target}.md`, markdown: seed.markdown },
    ...extraDocs.map((name) => ({ name: `${name}.md`, markdown: `# ${name}\n` })),
  ]);
}

async function openTarget(page: Page, seed: Seed, mode: Mode): Promise<void> {
  await page.goto(`/#/${seed.target}.md`);
  await waitForActiveProviderSynced(page);
  await expect(visibleEditor(page).getByText(`Charlie ${seed.id}`)).toBeVisible();
  if (mode === 'source') {
    await page.getByRole('button', { name: 'Markdown editor', pressed: false }).click();
    await expect(page.locator('.cm-content').getByText(`Charlie ${seed.id}`)).toBeVisible();
  }
}

async function armDropRecorder(page: Page): Promise<void> {
  await page.evaluate((dropLine) => {
    const record: DropRecord = {
      highlighted: document.querySelector('[data-sidebar-drop-active]') !== null,
      lineShown: document.querySelector(dropLine) !== null,
      zones: [],
      ended: 0,
    };
    const zoneOf = (target: EventTarget | null): DropZone => {
      if (!(target instanceof Element)) return 'none';
      if (target.closest('.cm-content')) return 'source-body';
      if (target.closest('.ProseMirror:not(.composer-prosemirror)')) return 'rich-body';
      if (target.closest('[data-editor-pane-tab-group]')) return 'tab-strip';
      if (target.closest('section[data-editor-pane-id]')) return 'pane';
      return 'other';
    };
    document.addEventListener(
      'dragover',
      (event) => {
        record.zones.push(zoneOf(event.target));
        (window as RecorderWindow).__sidebarDropLastTarget = event.target;
      },
      true,
    );
    window.addEventListener('dragend', () => record.ended++, true);
    new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type === 'attributes' && mutation.oldValue === null) {
          record.highlighted = true;
        }
        for (const node of mutation.addedNodes) {
          if (node instanceof Element && (node.matches(dropLine) || node.querySelector(dropLine))) {
            record.lineShown = true;
          }
        }
      }
    }).observe(document.body, {
      subtree: true,
      childList: true,
      attributeFilter: ['data-sidebar-drop-active'],
      attributeOldValue: true,
    });
    (window as RecorderWindow).__sidebarDropRecord = record;
  }, ANY_DROP_LINE);
}

function dropRecord(page: Page): Promise<DropRecord> {
  return page.evaluate((dropLine) => {
    const record = (window as RecorderWindow).__sidebarDropRecord;
    if (!record) throw new Error('drop recorder was not armed');
    return {
      highlighted:
        record.highlighted || document.querySelector('[data-sidebar-drop-active]') !== null,
      lineShown: record.lineShown || document.querySelector(dropLine) !== null,
      zones: [...record.zones],
      ended: record.ended,
    };
  }, ANY_DROP_LINE);
}

async function lastDragZone(page: Page): Promise<DropZone | null> {
  const { zones } = await dropRecord(page);
  return zones.at(-1) ?? null;
}

function lastDragTargetIsInside(page: Page, selector: string): Promise<boolean> {
  return page.evaluate((within) => {
    const target = (window as RecorderWindow).__sidebarDropLastTarget;
    return target instanceof Element && target.closest(within) !== null;
  }, selector);
}

function lastDragStripPane(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const target = (window as RecorderWindow).__sidebarDropLastTarget;
    if (!(target instanceof Element)) return null;
    const strip = target.closest('[data-editor-pane-tab-group]');
    return strip?.getAttribute('data-editor-pane-tab-group') ?? null;
  });
}

function settleFrames(page: Page): Promise<void> {
  return page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}

function recordUploads(page: Page): string[] {
  const uploads: string[] = [];
  page.on('request', (request) => {
    if (
      request.method() === 'POST' &&
      /\/v1\/brains\/[^/]+\/uploads$/.test(new URL(request.url()).pathname)
    )
      uploads.push(request.url());
  });
  return uploads;
}

function sourceText(page: Page): Promise<string> {
  return page.evaluate(() => window.__activeProvider?.document.getText('source').toString() ?? '');
}

function openTabCount(page: Page): Promise<number> {
  return page.locator('[data-editor-pane-tabs] [data-editor-tab-sortable]').count();
}

async function pointBetweenBravoAndCharlie(page: Page, seed: Seed, mode: Mode): Promise<Point> {
  const block = mode === 'source' ? page.locator('.cm-line') : page.locator(EDITOR).locator('p');
  const bravo = await block.filter({ hasText: `Bravo ${seed.id}` }).boundingBox();
  const charlie = await block.filter({ hasText: `Charlie ${seed.id}` }).boundingBox();
  if (!bravo || !charlie) throw new Error('the Bravo and Charlie blocks must be laid out');
  return { x: bravo.x + 8, y: (bravo.y + bravo.height + charlie.y) / 2 };
}

async function centerOf(target: Locator | ElementHandle): Promise<Point> {
  const box = await target.boundingBox();
  if (!box) throw new Error('drop target must be laid out');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

function tabStrip(page: Page, paneId?: string): Locator {
  return paneId
    ? page.locator(`[data-editor-pane-tab-group="${paneId}"]`)
    : page.locator('[data-editor-pane-tab-group]').first();
}

function stripTab(page: Page, paneId: string, stem: string): Locator {
  return tabStrip(page, paneId).locator(
    `[data-editor-tab-sortable][data-editor-tab-id="${stem}.md"]`,
  );
}

async function tabStripPoint(page: Page, paneId?: string): Promise<Point> {
  const box = await tabStrip(page, paneId).boundingBox();
  if (!box) throw new Error('the tab strip must be laid out');
  return { x: box.x + box.width - 60, y: box.y + box.height / 2 };
}

async function dragRowAlong(
  page: Page,
  row: Locator | ElementHandle,
  path: readonly Point[],
): Promise<void> {
  await row.scrollIntoViewIfNeeded();
  const from = await centerOf(row);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (const point of path) await page.mouse.move(point.x, point.y, { steps: 12 });
  const to = path.at(-1) ?? from;
  await page.mouse.move(to.x, to.y + 1);
}

function dragRowOver(page: Page, row: Locator | ElementHandle, to: Point): Promise<void> {
  return dragRowAlong(page, row, [to]);
}

async function expectDragOverZone(page: Page, zone: DropZone): Promise<void> {
  await expect.poll(() => lastDragZone(page)).toBe(zone);
}

async function releaseDrag(page: Page): Promise<void> {
  const { ended } = await dropRecord(page);
  await page.mouse.up();
  await expect.poll(async () => (await dropRecord(page)).ended).toBeGreaterThan(ended);
  await settleFrames(page);
}

function countMatches(text: string, shape: RegExp): number {
  return [...text.matchAll(new RegExp(shape.source, 'g'))].length;
}

function textOutsideEmbeds(text: string): string {
  return text
    .replace(/<[^>]*>/g, '')
    .replace(/!?\[\[[^\]]*\]\]/g, '')
    .replace(/\[[^\]\n]*\]\([^)\n]*\)/g, '');
}

function expectInsertedBetweenBravoAndCharlie(
  text: string,
  seed: Seed,
  shape: RegExp,
  itemName: string,
): void {
  const bravo = text.indexOf(`Bravo ${seed.id}`);
  const charlie = text.indexOf(`Charlie ${seed.id}`);
  const match = shape.exec(text);
  expect(text).toContain(`Alpha ${seed.id}`);
  expect(bravo).toBeGreaterThanOrEqual(0);
  expect(charlie).toBeGreaterThan(bravo);
  expect(match?.index ?? -1).toBeGreaterThan(bravo);
  expect(match?.index ?? Number.POSITIVE_INFINITY).toBeLessThan(charlie);
  expect(countMatches(text, shape)).toBe(1);
  expect(textOutsideEmbeds(text)).not.toContain(itemName);
}

function expectOwnBlockBetweenBravoAndCharlie(text: string, seed: Seed, line: RegExp): void {
  const id = escapeRegExp(seed.id);
  expect(text).toMatch(
    new RegExp(`(?:^|\\n)Bravo ${id}\\n\\n(?:${line.source})\\n\\nCharlie ${id}(?:\\n|$)`),
  );
}

function mediaLine(element: string, name: string): RegExp {
  return new RegExp(`<${element}\\s+src="/?${escapeRegExp(name)}"[^\\n<>]*>`);
}

interface BodyItem {
  kind: string;
  rowLabel: (seed: Seed) => string;
  itemName: (seed: Seed) => string;
  shape: (seed: Seed) => RegExp;
  line: (seed: Seed) => RegExp;
  create: (api: ApiHelpers, contentDir: string, seed: Seed) => Promise<void>;
}

function assetItem(kind: string, extension: string, bytes: (salt: string) => Buffer): BodyItem {
  const name = (seed: Seed) => `sidebar-drop-${kind}-${seed.id}.${extension}`;
  const element = kind === 'image' ? 'img' : kind;
  return {
    kind,
    rowLabel: name,
    itemName: name,
    shape: (seed) => new RegExp(`<${element}\\s+src="/?${escapeRegExp(name(seed))}"`),
    line: (seed) => mediaLine(element, name(seed)),
    create: async (_api, contentDir, seed) => {
      ownedContentPaths.push(join(contentDir, name(seed)));
      await writeFile(join(contentDir, name(seed)), bytes(seed.id));
    },
  };
}

function attachmentItem(
  kind: string,
  extension: string,
  bytes: (salt: string) => Buffer,
  slug = kind,
): BodyItem {
  const name = (seed: Seed) => `sidebar-drop-${slug}-${seed.id}.${extension}`;
  return {
    kind,
    rowLabel: name,
    itemName: name,
    shape: (seed) => new RegExp(`!\\[\\[${escapeRegExp(name(seed))}(\\|[^\\]]*)?\\]\\]`),
    line: (seed) => new RegExp(`!\\[\\[${escapeRegExp(name(seed))}(\\|[^\\]\\n]*)?\\]\\]`),
    create: async (_api, contentDir, seed) => {
      ownedContentPaths.push(join(contentDir, name(seed)));
      await writeFile(join(contentDir, name(seed)), bytes(seed.id));
    },
  };
}

function relativeLinkItem(
  kind: string,
  extension: string,
  slug: string,
  bytes: (salt: string) => Buffer,
): BodyItem {
  const name = (seed: Seed) => `sidebar-drop-${slug}-${seed.id}.${extension}`;
  const link = (seed: Seed) => `\\[${escapeRegExp(name(seed))}\\]\\(${escapeRegExp(name(seed))}\\)`;
  return {
    kind,
    rowLabel: name,
    itemName: name,
    shape: (seed) => new RegExp(`(?<!!)${link(seed)}`),
    line: (seed) => new RegExp(link(seed)),
    create: async (_api, contentDir, seed) => {
      ownedContentPaths.push(join(contentDir, name(seed)));
      await writeFile(join(contentDir, name(seed)), bytes(seed.id));
    },
  };
}

const pageItem: BodyItem = {
  kind: 'page',
  rowLabel: (seed) => `sidebar-drop-page-${seed.id}.md`,
  itemName: (seed) => `sidebar-drop-page-${seed.id}`,
  shape: (seed) =>
    new RegExp(`(?<!!)\\[\\[${escapeRegExp(`sidebar-drop-page-${seed.id}`)}(\\|[^\\]]*)?\\]\\]`),
  line: (seed) =>
    new RegExp(`\\[\\[${escapeRegExp(`sidebar-drop-page-${seed.id}`)}(\\|[^\\]\\n]*)?\\]\\]`),
  create: async (api, _contentDir, seed) => {
    await api.createPage(`sidebar-drop-page-${seed.id}.md`);
    await api.replaceDoc(`sidebar-drop-page-${seed.id}`, `# Page ${seed.id}\n`);
  },
};

const imageItem = assetItem('image', 'png', createPngBuffer);
const videoItem = assetItem('video', 'mp4', createMp4Buffer);
const audioItem = assetItem('audio', 'mp3', createMp3Buffer);
const pdfItem = attachmentItem('pdf', 'pdf', (salt) =>
  Buffer.from(`%PDF-1.4\n%sidebar drop ${salt}\n`, 'utf8'),
);
const zipItem = attachmentItem('zip', 'zip', (salt) =>
  Buffer.concat([Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(18), Buffer.from(salt)]),
);
const jsonDocumentItem = attachmentItem(
  'json document',
  'json',
  (salt) => Buffer.from(`{"probe": "${salt}"}\n`, 'utf8'),
  'json',
);
const mermaidDocumentItem = relativeLinkItem('mermaid document', 'mmd', 'mermaid', (salt) =>
  Buffer.from(`graph TD\n  A${salt.slice(0, 4)} --> B\n`, 'utf8'),
);

const BODY_CASES: ReadonlyArray<{ mode: Mode; item: BodyItem }> = [
  { mode: 'rich', item: pageItem },
  { mode: 'rich', item: imageItem },
  { mode: 'rich', item: videoItem },
  { mode: 'rich', item: audioItem },
  { mode: 'rich', item: pdfItem },
  { mode: 'rich', item: zipItem },
  { mode: 'rich', item: jsonDocumentItem },
  { mode: 'rich', item: mermaidDocumentItem },
  { mode: 'source', item: pageItem },
  { mode: 'source', item: imageItem },
  { mode: 'source', item: pdfItem },
];

for (const { mode, item } of BODY_CASES) {
  test(`${mode} mode: a sidebar ${item.kind} dropped on the page body inserts at the drop line and opens no tab`, async ({
    page,
    api,
    workerServer,
  }) => {
    const seed = newSeed();
    await seedTarget(api, seed);
    await item.create(api, workerServer.contentDir, seed);
    await openTarget(page, seed, mode);
    const row = sidebarRow(page, item.rowLabel(seed));
    await expect(row).toBeVisible();
    const uploads = recordUploads(page);
    const tabsBefore = await openTabCount(page);
    await armDropRecorder(page);

    await dragRowOver(page, row, await pointBetweenBravoAndCharlie(page, seed, mode));
    await expectDragOverZone(page, mode === 'source' ? 'source-body' : 'rich-body');
    await expect(page.locator(mode === 'source' ? SOURCE_DROP_LINE : RICH_DROP_LINE)).toBeVisible();
    await settleFrames(page);
    expect(await dropRecord(page)).toMatchObject({ lineShown: true, highlighted: false });

    await releaseDrag(page);
    await expect.poll(() => sourceText(page)).toMatch(item.shape(seed));
    const text = await sourceText(page);
    expectInsertedBetweenBravoAndCharlie(text, seed, item.shape(seed), item.itemName(seed));
    expectOwnBlockBetweenBravoAndCharlie(text, seed, item.line(seed));
    expect((await dropRecord(page)).highlighted).toBe(false);
    expect(uploads).toEqual([]);
    expect(await openTabCount(page)).toBe(tabsBefore);
    await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(seed.target)}\\.md$`));
  });
}

for (const mode of ['rich', 'source'] as const) {
  test(`${mode} mode: a sidebar folder over the page body shows no drop line, inserts nothing and opens no tab`, async ({
    page,
    api,
  }) => {
    const seed = newSeed();
    const folder = `sidebar-drop-folder-${seed.id}`;
    await api.seedDocs([
      { name: `${seed.target}.md`, markdown: seed.markdown },
      { name: `${folder}/inner-${seed.id}.md`, markdown: `# Inner ${seed.id}\n` },
    ]);
    await openTarget(page, seed, mode);
    const row = sidebarRow(page, folder);
    await expect(row).toBeVisible();
    const tabsBefore = await openTabCount(page);
    const textBefore = await sourceText(page);
    const editorTextBefore = mode === 'rich' ? await visibleEditor(page).innerText() : '';
    await armDropRecorder(page);

    await dragRowOver(page, row, await pointBetweenBravoAndCharlie(page, seed, mode));
    await expectDragOverZone(page, mode === 'source' ? 'source-body' : 'rich-body');
    await settleFrames(page);
    expect(await dropRecord(page)).toMatchObject({ lineShown: false, highlighted: false });

    await releaseDrag(page);
    expect(await dropRecord(page)).toMatchObject({ lineShown: false, highlighted: false });
    expect(await openTabCount(page)).toBe(tabsBefore);
    await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(seed.target)}\\.md$`));
    if (mode === 'source') expect(await sourceText(page)).toBe(textBefore);
    if (mode === 'rich') expect(await visibleEditor(page).innerText()).toBe(editorTextBefore);
  });
}

test('a sidebar page dropped on the tab strip opens in a tab without an editor drop line', async ({
  page,
  api,
}) => {
  const seed = newSeed();
  const dragged = `sidebar-drop-page-${seed.id}`;
  await seedTarget(api, seed, [dragged]);
  await openTarget(page, seed, 'rich');
  const row = sidebarRow(page, `${dragged}.md`);
  await expect(row).toBeVisible();
  await armDropRecorder(page);

  const strip = await tabStripPoint(page);
  const { x: sidebarX } = await centerOf(row);
  await dragRowAlong(page, row, [{ x: sidebarX, y: strip.y }, strip]);
  await expectDragOverZone(page, 'tab-strip');
  await settleFrames(page);
  expect((await dropRecord(page)).lineShown).toBe(false);

  await page.mouse.up();
  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(dragged)}\\.md$`));
  await expect(visibleEditor(page).getByText(dragged)).toBeVisible();
});

test('a sidebar folder dropped on the tab strip opens its folder view', async ({ page, api }) => {
  const seed = newSeed();
  const folder = `sidebar-drop-folder-${seed.id}`;
  await api.seedDocs([
    { name: `${seed.target}.md`, markdown: seed.markdown },
    { name: `${folder}/inner-${seed.id}.md`, markdown: `# Inner ${seed.id}\n` },
  ]);
  await openTarget(page, seed, 'rich');
  const row = sidebarRow(page, folder);
  await expect(row).toBeVisible();
  await armDropRecorder(page);

  await dragRowOver(page, row, await tabStripPoint(page));
  await expectDragOverZone(page, 'tab-strip');

  await page.mouse.up();
  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(folder)}/$`));
});

test('a sidebar page dragged over the tab strip highlights the strip until the drop', async ({
  page,
  api,
}) => {
  const seed = newSeed();
  const dragged = `sidebar-drop-page-${seed.id}`;
  await seedTarget(api, seed, [dragged]);
  await openTarget(page, seed, 'rich');
  const row = sidebarRow(page, `${dragged}.md`);
  await expect(row).toBeVisible();
  const highlightedStrip = page.locator(HIGHLIGHTED_STRIP);
  await expect(highlightedStrip).toHaveCount(0);
  await armDropRecorder(page);

  await dragRowOver(page, row, await tabStripPoint(page));
  await expectDragOverZone(page, 'tab-strip');
  await expect(highlightedStrip).toHaveCount(1);

  await page.mouse.up();
  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(dragged)}\\.md$`));
  await expect(highlightedStrip).toHaveCount(0);
});

test('a sidebar page dropped on the right pane strip of a split view opens in that pane and leaves the left pane unchanged', async ({
  page,
  api,
}) => {
  const seed = newSeed();
  const other = `sidebar-drop-other-${seed.id}`;
  const dragged = `sidebar-drop-page-${seed.id}`;
  await seedTarget(api, seed, [other, dragged]);
  await openTarget(page, seed, 'rich');
  await sidebarRow(page, `${other}.md`).click();
  await waitForActiveProviderSynced(page);
  const otherTab = page.locator(`[data-editor-tab-sortable][data-editor-tab-id="${other}.md"]`);
  await expect(otherTab).toHaveAttribute('data-active-tab', 'true');
  if ((await otherTab.getAttribute('data-preview-tab')) === 'true') {
    await otherTab.click({ button: 'right' });
    await page.getByTestId('editor-tab-context-keep-open').click();
  }
  await otherTab.click({ button: 'right' });
  await page.getByTestId('editor-tab-context-split-right').click();
  await expect(page.locator('[data-editor-pane-tab-group]')).toHaveCount(2);
  const [leftPane = '', rightPane = ''] = await page
    .locator('[data-editor-pane-tab-group]')
    .evaluateAll((strips) =>
      strips.map((strip) => strip.getAttribute('data-editor-pane-tab-group') ?? ''),
    );
  await expect(stripTab(page, rightPane, other)).toHaveAttribute('data-active-tab', 'true');
  await expect(stripTab(page, leftPane, seed.target)).toHaveAttribute('data-active-tab', 'true');
  await page
    .locator(
      `section[data-editor-pane-id="${leftPane}"] [data-ok-activity-host="${seed.target}.md"] ${EDITOR}`,
    )
    .click();
  await expect(tabStrip(page, leftPane)).toHaveAttribute('data-editor-pane-focused', 'true');
  const row = sidebarRow(page, `${dragged}.md`);
  await expect(row).toBeVisible();
  await armDropRecorder(page);

  await dragRowOver(page, row, await tabStripPoint(page, rightPane));
  await expectDragOverZone(page, 'tab-strip');
  await expect.poll(() => lastDragStripPane(page)).toBe(rightPane);

  await page.mouse.up();
  await expect(stripTab(page, rightPane, dragged)).toHaveAttribute('data-active-tab', 'true');
  await expect(stripTab(page, leftPane, dragged)).toHaveCount(0);
  await expect(stripTab(page, leftPane, seed.target)).toHaveAttribute('data-active-tab', 'true');
});

test('a sidebar page released over the page composer shows no highlight, changes nothing and opens no tab', async ({
  page,
  api,
}) => {
  const seed = newSeed();
  const dragged = `sidebar-drop-page-${seed.id}`;
  await seedTarget(api, seed, [dragged]);
  await openTarget(page, seed, 'rich');
  const row = sidebarRow(page, `${dragged}.md`);
  await expect(row).toBeVisible();
  const composer = page.locator(`${BOTTOM_COMPOSER} .composer-prosemirror`);
  await expect(composer).toBeVisible();
  const tabsBefore = await openTabCount(page);
  const textBefore = await sourceText(page);
  const composerTextBefore = await composer.innerText();
  const to = await centerOf(composer);
  const besideRow = { x: (await centerOf(row)).x, y: to.y };
  await armDropRecorder(page);

  await dragRowAlong(page, row, [besideRow, to]);
  await expectDragOverZone(page, 'pane');
  await expect.poll(() => lastDragTargetIsInside(page, BOTTOM_COMPOSER)).toBe(true);
  await settleFrames(page);
  expect(await dropRecord(page)).toMatchObject({ lineShown: false, highlighted: false });

  await releaseDrag(page);
  expect(await dropRecord(page)).toMatchObject({ lineShown: false, highlighted: false });
  expect(await openTabCount(page)).toBe(tabsBefore);
  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(seed.target)}\\.md$`));
  expect(await sourceText(page)).toBe(textBefore);
  expect(await composer.innerText()).toBe(composerTextBefore);
});

const NO_EDITOR_PANES = [
  {
    name: 'an empty New tab',
    open: (page: Page) => page.getByRole('main').getByTestId('editor-new-tab-button').click(),
  },
  {
    name: 'an asset view',
    open: (page: Page, seed: Seed) => sidebarRow(page, imageItem.rowLabel(seed)).click(),
    expectOpen: (page: Page, seed: Seed) =>
      expect(page).toHaveURL(new RegExp(`${escapeRegExp(imageItem.rowLabel(seed))}$`)),
  },
  {
    name: 'a folder view',
    open: (page: Page, seed: Seed) => sidebarRow(page, `sidebar-drop-folder-${seed.id}`).click(),
    expectOpen: (page: Page, seed: Seed) =>
      expect(page).toHaveURL(new RegExp(`#/sidebar-drop-folder-${seed.id}/$`)),
  },
] as const;

for (const pane of NO_EDITOR_PANES) {
  test(`a sidebar page dropped on ${pane.name} opens it with the pane highlight`, async ({
    page,
    api,
    workerServer,
  }) => {
    const seed = newSeed();
    const dragged = `sidebar-drop-page-${seed.id}`;
    await api.seedDocs([
      { name: `${seed.target}.md`, markdown: seed.markdown },
      { name: `${dragged}.md`, markdown: `# ${dragged}\n` },
      { name: `sidebar-drop-folder-${seed.id}/inner-${seed.id}.md`, markdown: '# Inner\n' },
    ]);
    await imageItem.create(api, workerServer.contentDir, seed);
    await openTarget(page, seed, 'rich');
    await expect(sidebarRow(page, imageItem.rowLabel(seed))).toBeVisible();
    await pane.open(page, seed);
    if ('expectOpen' in pane) await pane.expectOpen(page, seed);
    await expect(visibleEditor(page)).toHaveCount(0);
    const row = sidebarRow(page, `${dragged}.md`);
    await armDropRecorder(page);

    await dragRowOver(page, row, await centerOf(page.locator('section[data-editor-pane-id]')));
    await expectDragOverZone(page, 'pane');
    await expect.poll(async () => (await dropRecord(page)).highlighted).toBe(true);
    expect((await dropRecord(page)).lineShown).toBe(false);

    await page.mouse.up();
    await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(dragged)}\\.md$`));
    await expect(visibleEditor(page).getByText(dragged)).toBeVisible();
  });
}

test('an OS image file dropped on the page body in rich mode uploads and inserts at the drop line', async ({
  page,
  api,
}, testInfo) => {
  const seed = newSeed();
  await seedTarget(api, seed);
  await openTarget(page, seed, 'rich');
  const fileName = `sidebar-drop-os-${seed.id}.png`;
  const filePath = testInfo.outputPath(fileName);
  await writeFile(filePath, createPngBuffer(`os-${seed.id}`));
  const uploads = recordUploads(page);
  const stored = uploadStored(page);
  const to = await pointBetweenBravoAndCharlie(page, seed, 'rich');
  const data = { items: [], files: [filePath], dragOperationsMask: 1 };
  const cdp = await page.context().newCDPSession(page);

  await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', x: to.x, y: to.y - 12, data });
  for (let step = 1; step <= 6; step++) {
    await cdp.send('Input.dispatchDragEvent', {
      type: 'dragOver',
      x: to.x,
      y: to.y - 12 + 2 * step,
      data,
    });
  }
  await expect(page.locator(RICH_DROP_LINE)).toBeVisible();
  await cdp.send('Input.dispatchDragEvent', { type: 'drop', x: to.x, y: to.y, data });

  const src = `${seed.target}.assets/${fileName}`;
  const shape = new RegExp(`<img\\s+src="/?${escapeRegExp(src)}"`);
  await expect.poll(() => sourceText(page)).toMatch(shape);
  const text = await sourceText(page);
  expectInsertedBetweenBravoAndCharlie(text, seed, shape, fileName);
  expectOwnBlockBetweenBravoAndCharlie(text, seed, mediaLine('img', src));
  expect(uploads.length).toBeGreaterThan(0);
  await stored;
  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(seed.target)}\\.md$`));
});

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface DropLine {
  kind: 'block' | 'inline' | 'other';
  box: Box;
}

type Edge = 'upper' | 'lower' | 'left';

const EDGE_SLACK = 0.5;
const CARET_SLACK = 2;

async function boxOf(locator: Locator): Promise<Box> {
  const box = await locator.boundingBox();
  if (!box) throw new Error('the element must be laid out');
  return box;
}

function dropLines(page: Page): Promise<DropLine[]> {
  return page.locator(ANY_DROP_LINE).evaluateAll((elements): DropLine[] =>
    elements.map((element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      const kind = element.classList.contains('prosemirror-dropcursor-block')
        ? 'block'
        : element.classList.contains('prosemirror-dropcursor-inline')
          ? 'inline'
          : 'other';
      return { kind, box: { x, y, width, height } };
    }),
  );
}

function expectBlockLineAtEdge(
  lines: DropLine[],
  construct: Box,
  neighbor: Box,
  edge: 'upper' | 'lower',
): void {
  expect
    .soft(
      lines.map((line) => line.kind),
      'drop lines during the drag',
    )
    .toEqual(['block']);
  const line = lines[0];
  if (!line) return;
  const top = line.box.y;
  const bottom = line.box.y + line.box.height;
  const overlap =
    Math.min(line.box.x + line.box.width, construct.x + construct.width) -
    Math.max(line.box.x, construct.x);
  expect
    .soft(overlap, 'drop line width across the construct')
    .toBeGreaterThanOrEqual(construct.width / 2);
  expect.soft(line.box.height, 'drop line height').toBeGreaterThanOrEqual(1);
  if (edge === 'upper') {
    expect
      .soft(top, 'drop line top against the block above')
      .toBeGreaterThanOrEqual(neighbor.y + neighbor.height - EDGE_SLACK);
    expect
      .soft(bottom, 'drop line bottom against the construct top')
      .toBeLessThanOrEqual(construct.y + EDGE_SLACK);
  } else {
    expect
      .soft(top, 'drop line top against the construct bottom')
      .toBeGreaterThanOrEqual(construct.y + construct.height - EDGE_SLACK);
    expect
      .soft(bottom, 'drop line bottom against the block below')
      .toBeLessThanOrEqual(neighbor.y + EDGE_SLACK);
  }
}

function expectCaretAtLeftEdge(lines: DropLine[], element: Box): void {
  expect
    .soft(
      lines.map((line) => line.kind),
      'drop lines during the drag',
    )
    .toEqual(['inline']);
  const line = lines[0];
  if (!line) return;
  expect
    .soft(Math.abs(line.box.x + line.box.width / 2 - element.x), 'caret offset from the left edge')
    .toBeLessThanOrEqual(CARET_SLACK);
  expect.soft(line.box.height, 'caret height').toBeGreaterThanOrEqual(1);
  expect.soft(line.box.y, 'caret top').toBeLessThan(element.y + element.height);
  expect.soft(line.box.y + line.box.height, 'caret bottom').toBeGreaterThan(element.y);
}

function placedAtBoundary(before: string, construct: string, item: string, edge: Edge): string {
  const start = before.indexOf(construct);
  const end = start + construct.length;
  if (edge === 'lower') return `${before.slice(0, end)}\n\n${item}${before.slice(end)}`;
  const separator = edge === 'upper' ? '\n\n' : '';
  return `${before.slice(0, start)}${item}${separator}${before.slice(start)}`;
}

function betweenAlphaAndCharlie(seed: Seed, block: string): string {
  return `Alpha ${seed.id}\n\n${block}\n\nCharlie ${seed.id}\n`;
}

function codeFence(seed: Seed): string {
  return [
    '```js',
    `const longIdentifierName${seed.id} = 12345;`,
    `const second${seed.id} = 2;`,
    `const third${seed.id} = 3;`,
    '```',
  ].join('\n');
}

function cardName(seed: Seed): string {
  return `sidebar-drop-card-${seed.id}.png`;
}

interface BoundaryCase {
  title: string;
  item: BodyItem;
  edge: Edge;
  construct: (seed: Seed) => string;
  document: (seed: Seed, construct: string) => string;
  node: (editor: Locator, seed: Seed) => Locator;
  targetWithin?: string;
  neighbor?: (seed: Seed) => string;
  point?: (page: Page, seed: Seed) => Promise<Point>;
  prepare?: (contentDir: string, seed: Seed) => Promise<void>;
  ready?: (page: Page, seed: Seed) => Promise<void>;
}

function pointInside(box: Box, edge: Edge): Point {
  if (edge === 'left') return { x: box.x + box.width * 0.25, y: box.y + box.height / 2 };
  return { x: box.x + 40, y: box.y + box.height * (edge === 'upper' ? 0.25 : 0.75) };
}

const BOUNDARY_CASES: readonly BoundaryCase[] = [
  {
    title:
      'a sidebar page dropped on the upper half of a code block shows one line above it and inserts its own block before the fence',
    item: pageItem,
    edge: 'upper',
    construct: codeFence,
    document: betweenAlphaAndCharlie,
    node: (editor) => editor.locator('.node-codeBlock'),
    targetWithin: '.node-codeBlock',
  },
  {
    title:
      'a sidebar image dropped on the lower half of a code block shows one line below it and inserts its own block after the fence',
    item: imageItem,
    edge: 'lower',
    construct: codeFence,
    document: betweenAlphaAndCharlie,
    node: (editor) => editor.locator('.node-codeBlock'),
    targetWithin: '.node-codeBlock',
  },
  {
    title:
      'a sidebar page dropped on the upper half of an unknown component card shows one line above it and inserts its own block before the card',
    item: pageItem,
    edge: 'upper',
    construct: (seed) => `<Widget title="w${seed.id}" />`,
    document: betweenAlphaAndCharlie,
    node: (editor) => editor.locator('.node-rawMdxFallback'),
    targetWithin: '.node-rawMdxFallback',
  },
  {
    title:
      'a sidebar page dropped on the upper half of an image card shows one line above it and inserts its own block before the card',
    item: pageItem,
    edge: 'upper',
    construct: (seed) => `<img src="/${cardName(seed)}" />`,
    document: betweenAlphaAndCharlie,
    node: (editor) => editor.locator('.node-jsxComponent'),
    targetWithin: '.node-jsxComponent',
    prepare: async (contentDir, seed) => {
      ownedContentPaths.push(join(contentDir, cardName(seed)));
      await writeFile(join(contentDir, cardName(seed)), createPngBuffer(`card-${seed.id}`));
    },
    ready: (page, seed) =>
      expect(visibleEditor(page).locator(`img[src*="/${cardName(seed)}"]`)).toBeVisible(),
  },
  {
    title:
      'a sidebar mermaid document dropped on the left half of an inline JSX element shows a caret at its left edge and inserts the link before it',
    item: mermaidDocumentItem,
    edge: 'left',
    construct: (seed) => `<Badge text="b${seed.id}" />`,
    document: (seed, construct) =>
      betweenAlphaAndCharlie(seed, `Inline ${construct} here ${seed.id}`),
    node: (editor) => editor.locator('.node-jsxInline'),
    targetWithin: '.node-jsxInline',
  },
  {
    title:
      'a sidebar page dropped in the gap above a paragraph shows one line in that gap and inserts its own block there',
    item: pageItem,
    edge: 'upper',
    construct: (seed) => `Charlie ${seed.id}`,
    document: (seed) => seed.markdown,
    node: (editor, seed) => editor.locator('p').filter({ hasText: `Charlie ${seed.id}` }),
    neighbor: (seed) => `Bravo ${seed.id}`,
    point: (page, seed) => pointBetweenBravoAndCharlie(page, seed, 'rich'),
  },
  {
    title:
      'a sidebar mermaid document dropped on the left half of a wiki link shows a caret at its left edge and inserts the link before it',
    item: mermaidDocumentItem,
    edge: 'left',
    construct: (seed) => `[[sidebar-drop-ref-${seed.id}]]`,
    document: (seed, construct) =>
      betweenAlphaAndCharlie(seed, `Chip ${construct} here ${seed.id}`),
    node: (editor) => editor.locator('[data-wiki-link]'),
    targetWithin: '[data-wiki-link]',
  },
];

for (const boundary of BOUNDARY_CASES) {
  test(`rich mode: ${boundary.title}`, async ({ page, api, workerServer }) => {
    const fresh = newSeed();
    const construct = boundary.construct(fresh);
    const seed: Seed = { ...fresh, markdown: boundary.document(fresh, construct) };
    await seedTarget(api, seed);
    await boundary.item.create(api, workerServer.contentDir, seed);
    await boundary.prepare?.(workerServer.contentDir, seed);
    await openTarget(page, seed, 'rich');
    await boundary.ready?.(page, seed);
    const editor = visibleEditor(page);
    const node = boundary.node(editor, seed);
    await expect(node).toHaveCount(1);
    const row = sidebarRow(page, boundary.item.rowLabel(seed));
    await expect(row).toBeVisible();
    const before = await sourceText(page);
    expect(before.split(construct)).toHaveLength(2);
    const uploads = recordUploads(page);
    const tabsBefore = await openTabCount(page);
    const to = boundary.point
      ? await boundary.point(page, seed)
      : pointInside(await boxOf(node), boundary.edge);
    await armDropRecorder(page);

    await dragRowOver(page, row, to);
    await expectDragOverZone(page, 'rich-body');
    const within = boundary.targetWithin;
    if (within) {
      await expect.poll(() => lastDragTargetIsInside(page, `${EDITOR} ${within}`)).toBe(true);
    }
    await expect.poll(async () => (await dropLines(page)).length).toBeGreaterThan(0);
    await settleFrames(page);
    const lines = await dropLines(page);
    const nodeBox = await boxOf(node);
    if (boundary.edge === 'left') {
      expectCaretAtLeftEdge(lines, nodeBox);
    } else {
      const neighborText =
        boundary.neighbor?.(seed) ??
        (boundary.edge === 'upper' ? `Alpha ${seed.id}` : `Charlie ${seed.id}`);
      const neighbor = await boxOf(editor.locator('p').filter({ hasText: neighborText }));
      expectBlockLineAtEdge(lines, nodeBox, neighbor, boundary.edge);
    }
    expect((await dropRecord(page)).highlighted).toBe(false);

    await releaseDrag(page);
    await expect.poll(() => sourceText(page)).not.toBe(before);
    const after = await sourceText(page);
    const inserted = after.match(boundary.item.line(seed))?.[0] ?? boundary.item.line(seed).source;
    expect(after).toBe(placedAtBoundary(before, construct, inserted, boundary.edge));
    expect((await dropRecord(page)).highlighted).toBe(false);
    expect(uploads).toEqual([]);
    expect(await openTabCount(page)).toBe(tabsBefore);
    await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(seed.target)}\\.md$`));
  });
}

test('rich mode: a sidebar page drop survives the unknown card editor mounting mid-drag', async ({
  page,
  api,
  workerServer,
}) => {
  const { promise: importReleased, resolve: releaseImport } = Promise.withResolvers<void>();
  let importHeld = false;
  await page.route('**/src/editor/extensions/RawMdxFallbackCMView.tsx*', async (route) => {
    importHeld = true;
    await importReleased;
    await route.continue();
  });

  try {
    const fresh = newSeed();
    const construct = `<Widget title="w${fresh.id}" />`;
    const seed = { ...fresh, markdown: betweenAlphaAndCharlie(fresh, construct) };
    await seedTarget(api, seed);
    await pageItem.create(api, workerServer.contentDir, seed);
    await openTarget(page, seed, 'rich');
    const editor = visibleEditor(page);
    const card = editor.locator('.node-rawMdxFallback');
    const preview = card.locator('[data-raw-mdx-source-text]');
    const row = sidebarRow(page, pageItem.rowLabel(seed));
    await expect.poll(() => importHeld).toBe(true);
    await expect(preview).toBeVisible();
    await expect(row).toBeVisible();
    const before = await sourceText(page);
    const to = pointInside(await boxOf(card), 'upper');
    await armDropRecorder(page);

    await dragRowOver(page, row, to);
    await expectDragOverZone(page, 'rich-body');
    await expect
      .poll(() => lastDragTargetIsInside(page, `${EDITOR} .node-rawMdxFallback`))
      .toBe(true);
    await expect.poll(async () => (await dropLines(page)).length).toBeGreaterThan(0);
    await settleFrames(page);
    const above = await boxOf(editor.locator('p').filter({ hasText: `Alpha ${seed.id}` }));
    expectBlockLineAtEdge(await dropLines(page), await boxOf(card), above, 'upper');

    releaseImport();
    await expect(card.locator('.raw-mdx-fallback-cm .cm-content')).toBeVisible();
    await expect(preview).toHaveCount(0);
    await releaseDrag(page);

    const link = `[[${pageItem.itemName(seed)}]]`;
    await expect
      .poll(() => sourceText(page))
      .toBe(placedAtBoundary(before, construct, link, 'upper'));
  } finally {
    releaseImport();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

async function expectCardHitWhileDragging(card: Locator, point: Point): Promise<void> {
  const hit = await card.evaluate(
    (element, { x, y }) => document.elementFromPoint(x, y) === element,
    point,
  );
  expect(hit, 'the card receives the hit at its source input during the drag').toBe(true);
}

test('canceling a sidebar page drag over an unknown component leaves its source editable', async ({
  page,
  api,
  workerServer,
}) => {
  const fresh = newSeed();
  const construct = `<Widget title="w${fresh.id}" />`;
  const seed = { ...fresh, markdown: betweenAlphaAndCharlie(fresh, construct) };
  await seedTarget(api, seed);
  await pageItem.create(api, workerServer.contentDir, seed);
  await openTarget(page, seed, 'rich');
  const card = visibleEditor(page).locator('.node-rawMdxFallback');
  const input = card.locator('.cm-content');
  await expect(input).toBeVisible();
  const before = await sourceText(page);
  await armDropRecorder(page);
  await dragRowOver(
    page,
    sidebarRow(page, pageItem.rowLabel(seed)),
    pointInside(await boxOf(card), 'upper'),
  );
  await expectDragOverZone(page, 'rich-body');
  await expectCardHitWhileDragging(card, await centerOf(input));
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await dropRecord(page)).ended).toBeGreaterThan(0);
  await page.mouse.up();
  const point = await centerOf(input);
  await page.mouse.click(point.x, point.y);
  await page.keyboard.press('End');
  await page.keyboard.type(' edited');
  await expect.poll(() => sourceText(page)).toBe(before.replace(construct, `${construct} edited`));
});

test('canceling a sidebar page drag after its row detaches leaves the unknown component editable', async ({
  page,
  api,
  workerServer,
}) => {
  const fresh = newSeed();
  const construct = `<Widget title="w${fresh.id}" />`;
  const seed = { ...fresh, markdown: betweenAlphaAndCharlie(fresh, construct) };
  const sourceName = `zzzzzz-sidebar-drag-source-${seed.id}`;
  await seedTarget(api, seed, [sourceName]);
  await openTarget(page, seed, 'rich');
  const card = visibleEditor(page).locator('.node-rawMdxFallback');
  const input = card.locator('.cm-content');
  await expect(input).toBeVisible();
  await expect.poll(() => sourceText(page)).toBe(seed.markdown);
  const point = await centerOf(input);
  const inputHit = await input.evaluate(
    (element, { x, y }) => element.contains(document.elementFromPoint(x, y)),
    point,
  );
  expect(inputHit, 'the source input receives the hit before the drag').toBe(true);

  const sourcePath = `${sourceName}.md`;
  const row = sidebarRow(page, sourcePath);
  await expect(row).toBeVisible();
  const source = await row.elementHandle();
  await armDropRecorder(page);
  await dragRowOver(page, source, pointInside(await boxOf(card), 'upper'));
  await expectDragOverZone(page, 'rich-body');
  await deleteBrainPath(workerServer.baseURL, 'file', sourcePath);
  await expect
    .poll(() => source.evaluate((element) => element.isConnected), {
      message: 'the original drag source detaches before Escape',
    })
    .toBe(false);
  await expectCardHitWhileDragging(card, point);

  await page.keyboard.press('Escape');
  await page.mouse.up();
  await page.mouse.click(point.x, point.y);
  await page.keyboard.press('End');
  await page.keyboard.type(' edited');
  await expect
    .poll(() => sourceText(page), { message: 'the first click after Escape edits the card source' })
    .toBe(seed.markdown.replace(construct, `${construct} edited`));
});

test('releasing a sidebar page as the unknown card preview is removed inserts it at the shown line', async ({
  page,
  api,
  workerServer,
}) => {
  const { promise: importReleased, resolve: releaseImport } = Promise.withResolvers<void>();
  let importHeld = false;
  await page.route('**/src/editor/extensions/RawMdxFallbackCMView.tsx*', async (route) => {
    importHeld = true;
    await importReleased;
    await route.continue();
  });

  try {
    const fresh = newSeed();
    const construct = `<Widget title="w${fresh.id}" />`;
    const seed = { ...fresh, markdown: betweenAlphaAndCharlie(fresh, construct) };
    await seedTarget(api, seed);
    await pageItem.create(api, workerServer.contentDir, seed);
    await openTarget(page, seed, 'rich');
    const editor = visibleEditor(page);
    const card = editor.locator('.node-rawMdxFallback');
    const preview = card.locator('[data-raw-mdx-source-text]');
    await expect.poll(() => importHeld).toBe(true);
    await expect(preview).toBeVisible();

    const row = sidebarRow(page, pageItem.rowLabel(seed));
    await row.scrollIntoViewIfNeeded();
    const before = await sourceText(page);
    const uploads = recordUploads(page);
    const tabsBefore = await openTabCount(page);
    const from = await centerOf(row);
    const to = pointInside(await boxOf(card), 'upper');
    const end = { x: Math.round(to.x), y: Math.round(to.y + 1) };
    const mouse = await page.context().newCDPSession(page);
    await armDropRecorder(page);
    await mouse.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...from });
    await mouse.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      ...from,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    const move = (point: Point) =>
      mouse.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        ...point,
        button: 'left',
        buttons: 1,
      });
    for (let step = 1; step <= 12; step++) {
      await move({
        x: Math.round(from.x + ((to.x - from.x) * step) / 12),
        y: Math.round(from.y + ((to.y - from.y) * step) / 12),
      });
    }
    await move(end);
    await expectDragOverZone(page, 'rich-body');
    await expect
      .poll(() => lastDragTargetIsInside(page, `${EDITOR} .node-rawMdxFallback`))
      .toBe(true);
    const above = await boxOf(editor.locator('p').filter({ hasText: `Alpha ${seed.id}` }));
    expectBlockLineAtEdge(await dropLines(page), await boxOf(card), above, 'upper');

    const removal = await preview.evaluateHandle((element) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      const observer = new MutationObserver(() => {
        if (element.isConnected) return;
        observer.disconnect();
        resolve();
      });
      observer.observe(document, { childList: true, subtree: true });
      return { promise };
    });
    const detached = removal.evaluate(({ promise }) => promise);
    releaseImport();
    await detached;
    await mouse.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      ...end,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
    await removal.dispose();
    await mouse.detach();
    await expect(card.locator('.raw-mdx-fallback-cm .cm-content')).toBeVisible();
    const link = `[[${pageItem.itemName(seed)}]]`;
    await expect
      .poll(() => sourceText(page))
      .toBe(placedAtBoundary(before, construct, link, 'upper'));
    expect((await dropRecord(page)).highlighted).toBe(false);
    expect(uploads).toEqual([]);
    expect(await openTabCount(page)).toBe(tabsBefore);
    await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(seed.target)}\\.md$`));
  } finally {
    releaseImport();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

import type { Locator, Page } from '@playwright/test';
import { E2E_PAGE_MODULES_SOURCE } from '../../src/build/prebuilt-dev-contract.ts';
import type * as PageModules from '../../src/test-utils/e2e-page-modules.ts';
import {
  type ApiHelpers,
  expect,
  landingMarkCount,
  servedModuleUrl,
  test,
  toggleMode,
  waitForActiveProviderSynced,
  waitForLandingSettled,
} from './_helpers';

const WRAPPING_TEXT = 'Words that wrap onto more lines when the editor gets narrower. '.repeat(5);
const DOC = [
  '# Width change doc',
  ...Array.from({ length: 40 }, (_, index) => [
    ...(index % 10 === 0 ? [`## Part ${index / 10 + 1}`] : []),
    `Paragraph ${index + 1}. ${WRAPPING_TEXT}`,
  ]).flat(),
  Array.from({ length: 80 }, (_, index) => `- Item ${index + 1}. ${WRAPPING_TEXT}`).join('\n'),
  'Last paragraph.',
].join('\n\n');

interface TopLine {
  block: string;
  offset: number;
}

type TopLineWindow = Window & { __okTopLine?: Range };

function markTopLine(scroller: Locator): Promise<boolean> {
  return scroller.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    for (const dy of [1, 12, 40]) {
      const caret = document.caretPositionFromPoint(rect.left + rect.width / 2, rect.top + dy);
      const text = caret?.offsetNode;
      if (!(text instanceof Text) || text.length === 0) continue;
      const start = Math.min(caret.offset, text.length - 1);
      const range = document.createRange();
      range.setStart(text, start);
      range.setEnd(text, start + 1);
      (window as TopLineWindow).__okTopLine = range;
      return true;
    }
    return false;
  });
}

function topLine(scroller: Locator): Promise<TopLine | null> {
  return scroller.evaluate((element) => {
    const range = (window as TopLineWindow).__okTopLine;
    if (range === undefined || !range.startContainer.isConnected) return null;
    const block = range.startContainer.parentElement
      ?.closest('p, h2')
      ?.textContent?.match(/^\w+ \d+/)?.[0];
    if (block === undefined) return null;
    const offset = range.getBoundingClientRect().top - element.getBoundingClientRect().top;
    return { block, offset: Math.round(offset) };
  });
}

async function expectTopLineKept(scroller: Locator, before: TopLine) {
  await expect
    .poll(async () => {
      const now = await topLine(scroller);
      if (now === null || now.block !== before.block) return now;
      return Math.abs(now.offset - before.offset) <= 3 ? before : now;
    })
    .toEqual(before);
}

async function contentWidth(scroller: Locator): Promise<number> {
  return scroller.evaluate(
    (element) => element.querySelector('.ProseMirror')?.getBoundingClientRect().width ?? 0,
  );
}

function docName(): string {
  return `width-change-${test.info().workerIndex}`;
}

function otherDocName(): string {
  return `width-change-other-${test.info().workerIndex}`;
}

async function waitForScrollerFree(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(
        async ({ name, pageModules }) => {
          const { isScrollRestoreSuppressed }: typeof PageModules = await import(pageModules);
          return isScrollRestoreSuppressed(name);
        },
        { name: docName(), pageModules: servedModuleUrl(E2E_PAGE_MODULES_SOURCE) },
      ),
    )
    .toBe(false);
}

async function openDocWithCaret(page: Page, api: ApiHelpers): Promise<Locator> {
  await api.seedDocs([
    { name: docName(), markdown: DOC },
    { name: otherDocName(), markdown: '# Other page\n\nA short page.' },
  ]);
  await page.setViewportSize({ width: 1400, height: 800 });
  await page.goto(`/#/${docName()}.md`);
  await waitForActiveProviderSynced(page);
  const scroller = page
    .getByTestId('editor-scroll-container')
    .filter({ hasText: 'Last paragraph.' });
  await expect(scroller).toBeVisible({ timeout: 30_000 });
  await scroller.locator('.ProseMirror > p', { hasText: 'Paragraph 2.' }).click();
  return scroller;
}

async function scrollToBlock(scroller: Locator, label: string) {
  const target = scroller.locator('.ProseMirror p', { hasText: label });
  await expect
    .poll(() =>
      target.evaluate((block) => {
        block.scrollIntoView({ block: 'start' });
        const view = block.closest('[data-testid="editor-scroll-container"]');
        const offset = block.getBoundingClientRect().top - (view?.getBoundingClientRect().top ?? 0);
        return Math.abs(offset) < 1;
      }),
    )
    .toBe(true);
}

async function scrollFirstLineGlyphsAboveView(scroller: Locator, label: string) {
  await scroller.locator('.ProseMirror p', { hasText: label }).evaluate((block) => {
    const view = block.closest('[data-testid="editor-scroll-container"]');
    if (view === null || block.firstChild === null) throw new Error('no block text');
    const range = document.createRange();
    range.setStart(block.firstChild, 0);
    range.setEnd(block.firstChild, 1);
    view.scrollTop += range.getBoundingClientRect().bottom - view.getBoundingClientRect().top + 1;
  });
}

function markedLineBottom(scroller: Locator): Promise<number> {
  return scroller.evaluate((element) => {
    const range = (window as TopLineWindow).__okTopLine;
    if (range === undefined) throw new Error('the top line was not marked');
    return range.getBoundingClientRect().bottom - element.getBoundingClientRect().top;
  });
}

async function waitForStillScroll(scroller: Locator) {
  await expect
    .poll(() =>
      scroller.evaluate(async (element) => {
        const start = element.scrollTop;
        for (let frame = 0; frame < 10; frame += 1) {
          await new Promise((resolve) => requestAnimationFrame(resolve));
        }
        return element.scrollTop === start;
      }),
    )
    .toBe(true);
}

async function markTopLineWhenStill(scroller: Locator) {
  await waitForStillScroll(scroller);
  expect(await markTopLine(scroller)).toBe(true);
  const before = await topLine(scroller);
  if (before === null) throw new Error('the top line was not marked');
  return before;
}

async function leaveAndReturn(page: Page, scroller: Locator): Promise<number> {
  await scrollToBlock(scroller, 'Paragraph 28.');
  await page.mouse.wheel(0, 300);
  await waitForStillScroll(scroller);
  await page.getByRole('treeitem', { name: `${otherDocName()}.md`, exact: true }).click();
  await expect(page.locator('.ProseMirror', { hasText: 'A short page.' })).toBeVisible();
  const returnedAt = await page.evaluate(() => performance.now());
  await page.getByRole('treeitem', { name: `${docName()}.md`, exact: true }).click();
  await expect(scroller).toBeVisible();
  await waitForStillScroll(scroller);
  return returnedAt;
}

const SCROLL_RESTORE_MARK_PREFIX = 'ok/scroll-restore/';
const LANDED_RESTORE_MARKS = ['phase1-success', 'phase2-success'];

function scrollRestoreMarksSince(page: Page, since: number): Promise<string[]> {
  return page.evaluate(
    ({ name, prefix, since }) =>
      performance
        .getEntriesByType('measure')
        .filter((entry) => entry.name.startsWith(prefix) && entry.startTime >= since)
        .filter((entry) => {
          const detail = (entry as PerformanceMeasure).detail as
            | { devtools?: { properties?: Array<[string, string]> } }
            | undefined;
          return (detail?.devtools?.properties ?? []).some(
            ([key, value]) => key === 'docName' && value === name,
          );
        })
        .map((entry) => entry.name.slice(prefix.length)),
    { name: docName(), prefix: SCROLL_RESTORE_MARK_PREFIX, since },
  );
}

async function waitForLandedRestoreToEnd(page: Page, scroller: Locator, returnedAt: number) {
  await expect
    .poll(() => scroller.evaluate((element: HTMLElement) => element.style.overflowAnchor))
    .toBe('auto');
  const marks = await scrollRestoreMarksSince(page, returnedAt);
  expect(marks).not.toHaveLength(0);
  expect(marks.filter((mark) => !LANDED_RESTORE_MARKS.includes(mark))).toEqual([]);
}

async function closeAndReopenSidePanel(page: Page, scroller: Locator, before: TopLine) {
  const toggle = page.locator('[data-doc-panel-toggle]');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const widthWithPanel = await contentWidth(scroller);

  const landingsBeforeClose = await landingMarkCount(page);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect.poll(() => contentWidth(scroller)).toBeGreaterThan(widthWithPanel + 50);
  await expectTopLineKept(scroller, before);
  expect((await waitForLandingSettled(page, { since: landingsBeforeClose })).kind).toBe('land');

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect.poll(() => contentWidth(scroller)).toBeLessThan(widthWithPanel + 2);
  await expectTopLineKept(scroller, before);
}

test.describe('editor width change keeps the reading place', () => {
  test('the side panel keeps the line at the top of a paragraph run', async ({ page, api }) => {
    const scroller = await openDocWithCaret(page, api);
    await scrollToBlock(scroller, 'Paragraph 28.');
    await page.mouse.wheel(0, 300);
    const before = await markTopLineWhenStill(scroller);
    expect(before.block).toMatch(/^Paragraph/);
    await closeAndReopenSidePanel(page, scroller, before);
  });

  test('the side panel keeps the line at the top of a long list', async ({ page, api }) => {
    const scroller = await openDocWithCaret(page, api);
    await scrollToBlock(scroller, 'Item 40.');
    await page.mouse.wheel(0, 300);
    const before = await markTopLineWhenStill(scroller);
    expect(before.block).toMatch(/^Item/);
    await closeAndReopenSidePanel(page, scroller, before);
  });

  test('the side panel keeps a top line whose letters sit just above the view', async ({
    page,
    api,
  }) => {
    const scroller = await openDocWithCaret(page, api);
    await scrollToBlock(scroller, 'Paragraph 28.');
    await scrollFirstLineGlyphsAboveView(scroller, 'Paragraph 28.');
    const before = await markTopLineWhenStill(scroller);
    expect(before.block).toBe('Paragraph 28');
    expect(await markedLineBottom(scroller)).toBeLessThan(0);
    await closeAndReopenSidePanel(page, scroller, before);
  });

  test('the side panel keeps the line at the top after an outline jump', async ({ page, api }) => {
    const scroller = await openDocWithCaret(page, api);
    await scrollToBlock(scroller, 'Paragraph 5.');
    await page.mouse.wheel(0, 300);
    await waitForStillScroll(scroller);
    const landingsBeforeJump = await landingMarkCount(page);
    await page
      .locator('#panel-outline')
      .getByRole('button', { name: 'Part 4', exact: true })
      .click();
    expect((await waitForLandingSettled(page, { since: landingsBeforeJump })).kind).toBe('land');
    await waitForScrollerFree(page);
    const before = await markTopLineWhenStill(scroller);
    expect(before.block).toMatch(/^(Paragraph (3\d|40)|Part 4)$/);
    await closeAndReopenSidePanel(page, scroller, before);
  });

  test('the side panel keeps the line at the top after a visit to Source mode', async ({
    page,
    api,
  }) => {
    const scroller = await openDocWithCaret(page, api);
    await scrollToBlock(scroller, 'Paragraph 5.');
    await page.mouse.wheel(0, 300);
    await waitForStillScroll(scroller);
    await toggleMode(page, 'source');
    await scroller.hover();
    await page.mouse.wheel(0, 3000);
    await waitForStillScroll(scroller);
    const landingsBefore = await landingMarkCount(page);
    await toggleMode(page, 'wysiwyg');
    expect((await waitForLandingSettled(page, { since: landingsBefore })).kind).toBe('land');
    await waitForScrollerFree(page);
    const before = await markTopLineWhenStill(scroller);
    await closeAndReopenSidePanel(page, scroller, before);
  });

  test('the side panel keeps the line at the top after a return from another page', async ({
    page,
    api,
  }) => {
    const scroller = await openDocWithCaret(page, api);
    await leaveAndReturn(page, scroller);
    const view = await scroller.boundingBox();
    if (view === null) throw new Error('the editor is not visible');
    await page.mouse.click(view.x + view.width / 2, view.y + view.height / 2);
    await waitForScrollerFree(page);
    const before = await markTopLineWhenStill(scroller);
    expect(before.block).toMatch(/^Paragraph (2\d|3\d)$/);
    await closeAndReopenSidePanel(page, scroller, before);
  });

  test('the side panel keeps the line at the top after an untouched return from another page', async ({
    page,
    api,
  }) => {
    const scroller = await openDocWithCaret(page, api);
    const returnedAt = await leaveAndReturn(page, scroller);
    await waitForLandedRestoreToEnd(page, scroller, returnedAt);
    const before = await markTopLineWhenStill(scroller);
    expect(before.block).toMatch(/^Paragraph (2\d|3\d)$/);
    await closeAndReopenSidePanel(page, scroller, before);
  });
});

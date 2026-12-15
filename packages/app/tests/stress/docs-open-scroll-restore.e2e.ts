import type { Locator, Page } from '@playwright/test';
import { expect, test, waitForActiveProviderSynced } from './_helpers';

async function openFromSidebar(page: Page, filename: string) {
  const row = page.getByRole('treeitem', { name: filename, exact: true });
  await expect(row).toBeVisible();
  await row.click();
}

const FILLER_LINE = 'Filler paragraph to force scrollable content. '.repeat(10);
const DOC_A = `# Doc A Heading\n\n${Array(30).fill(FILLER_LINE).join('\n\n')}\n\n## Doc A Bottom Marker\n\nEnd of doc A content.`;
const DOC_B = '# Doc B Heading\n\nDoc B unique body paragraph.';
const NUMBERED_DOC = `# Numbered Doc\n\n${Array.from({ length: 150 }, (_, index) => `Numbered paragraph ${index + 1}.`).join('\n\n')}\n`;

const LANDING_TOLERANCE_PX = 1;

interface TopParagraph {
  text: string | null;
  offset: number;
}

function snapToLanding(now: TopParagraph | null, before: TopParagraph): TopParagraph | null {
  if (now === null || Math.abs(now.offset - before.offset) > LANDING_TOLERANCE_PX) return now;
  return { ...now, offset: before.offset };
}

function topParagraph(scroller: Locator): Promise<TopParagraph | null> {
  return scroller.evaluate((element) => {
    const viewTop =
      element.getBoundingClientRect().top +
      Number.parseFloat(getComputedStyle(element).scrollPaddingTop);
    const paragraph = [...element.querySelectorAll('.ProseMirror > p')].find(
      (candidate) => candidate.getBoundingClientRect().bottom > viewTop,
    );
    return paragraph === undefined
      ? null
      : {
          text: paragraph.textContent,
          offset: Math.round(paragraph.getBoundingClientRect().top - viewTop),
        };
  });
}

test.describe('docs-open-scroll-restore', () => {
  test('warm-nav scroll position survives A→B→A', async ({ page, api }) => {
    await api.seedDocs([
      { name: 'doc-a', markdown: DOC_A },
      { name: 'doc-b', markdown: DOC_B },
    ]);

    await page.goto('/');

    await openFromSidebar(page, 'doc-a.md');
    await waitForActiveProviderSynced(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Doc A Bottom Marker' }),
    ).toBeVisible({
      timeout: 30_000,
    });

    const scroller = page
      .getByTestId('editor-scroll-container')
      .filter({ hasText: 'Doc A Bottom Marker' });
    await scroller.evaluate((el) => {
      el.scrollTo({ top: 1500, behavior: 'instant' });
    });
    const scrollBeforeNav = await scroller.evaluate((el) => el.scrollTop);
    expect(scrollBeforeNav).toBeGreaterThan(500);

    await openFromSidebar(page, 'doc-b.md');
    await waitForActiveProviderSynced(page);
    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Doc B Heading' }),
    ).toBeVisible({
      timeout: 30_000,
    });

    await openFromSidebar(page, 'doc-a.md');
    await waitForActiveProviderSynced(page);
    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Doc A Bottom Marker' }),
    ).toBeVisible({
      timeout: 30_000,
    });

    await expect
      .poll(async () => scroller.evaluate((el) => el.scrollTop), {
        timeout: 450,
        intervals: [25, 50, 100],
      })
      .toBeGreaterThan(scrollBeforeNav - 50);
  });

  test('warm-nav A→B→A keeps the same paragraph at the top of the view', async ({ page, api }) => {
    await api.seedDocs([
      { name: 'numbered-doc', markdown: NUMBERED_DOC },
      { name: 'doc-b', markdown: DOC_B },
    ]);
    await page.goto('/');

    await openFromSidebar(page, 'numbered-doc.md');
    await waitForActiveProviderSynced(page);
    const scroller = page
      .getByTestId('editor-scroll-container')
      .filter({ hasText: 'Numbered paragraph 150.' });
    await expect(scroller).toBeVisible({ timeout: 30_000 });
    await scroller.hover();
    await page.mouse.wheel(0, 2500);
    await expect
      .poll(async () => (await topParagraph(scroller))?.text)
      .not.toBe('Numbered paragraph 1.');
    const settled = async () => {
      const first = await topParagraph(scroller);
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );
      return JSON.stringify(first) === JSON.stringify(await topParagraph(scroller)) ? first : null;
    };
    let before!: TopParagraph;
    await expect
      .poll(async () => {
        const reading = await settled();
        if (reading !== null) before = reading;
        return reading;
      })
      .not.toBeNull();

    await openFromSidebar(page, 'doc-b.md');
    await waitForActiveProviderSynced(page);
    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Doc B Heading' }),
    ).toBeVisible({ timeout: 30_000 });

    await openFromSidebar(page, 'numbered-doc.md');
    await waitForActiveProviderSynced(page);
    await expect(scroller).toBeVisible({ timeout: 30_000 });

    await expect.poll(async () => snapToLanding(await settled(), before)).toEqual(before);
  });
});

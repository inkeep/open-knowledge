import { randomUUID } from 'node:crypto';
import type { Page, TestInfo } from '@playwright/test';
import { expect, landingMarkCount, test, waitForLandingSettled } from './_helpers';

const DELAYED_IMAGE_URL = 'https://example.test/section-late.svg';

type SectionImageLoadWindow = Window & {
  sectionImageLoadTimes?: WeakMap<HTMLImageElement, number>;
};

const PARAGRAPH = 'Synthetic paragraph for cold visual section landing. '.repeat(18);
const LONG_DOCUMENT = [
  '---',
  'title: Long section links',
  '---',
  '',
  ...Array.from({ length: 50 }, (_, index) => [
    `## Heading ${index + 1}`,
    '',
    PARAGRAPH,
    '',
    PARAGRAPH,
    '',
  ]).flat(),
].join('\n');

async function stableHeadingTop(page: Page, selector: string): Promise<number> {
  const top = await page.evaluate(async (headingSelector) => {
    const deadline = performance.now() + 5000;
    let previous: number | null = null;
    let stableFrames = 0;
    while (stableFrames < 3) {
      if (performance.now() > deadline) throw new Error('Section heading geometry did not settle');
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const heading = document.querySelector(headingSelector);
      if (!heading) throw new Error('Section heading disappeared before geometry settled');
      const current = heading.getBoundingClientRect().top;
      stableFrames = previous !== null && Math.abs(current - previous) < 1 ? stableFrames + 1 : 0;
      previous = current;
    }
    return previous;
  }, selector);
  if (top === null) throw new Error('No settled heading geometry was observed');
  return top;
}

async function attachSectionLandingFailure(
  page: Page,
  testInfo: TestInfo,
  documentPath: string,
  outcome: Awaited<ReturnType<typeof waitForLandingSettled>>,
): Promise<void> {
  const browserSample = await test
    .step(
      'Sample section landing failure',
      () =>
        page.evaluate(
          ({ fixturePath, imageUrl }) => {
            const activeFragment = location.hash;
            if (activeFragment !== fixturePath && !activeFragment.startsWith(`${fixturePath}#`)) {
              return null;
            }

            const sampledAtMs = performance.now();
            const measures = performance.getEntriesByName('ok/landing/abandoned', 'measure');
            const scroller = Array.from(
              document.querySelectorAll('[data-testid="editor-scroll-container"]'),
            ).find((element) => element.getClientRects().length > 0);
            const editor = scroller?.querySelector('.ProseMirror');
            const image = editor?.querySelector<HTMLImageElement>(`img[src="${imageUrl}"]`);
            const loadTimes = (window as SectionImageLoadWindow).sectionImageLoadTimes;

            const rect = scroller?.getBoundingClientRect();
            const inset = scroller
              ? Number.parseFloat(getComputedStyle(scroller).scrollPaddingTop)
              : 0;
            const visibleTop = rect ? Math.max(0, rect.top + (inset || 0)) : 0;
            const visibleBottom = rect ? Math.min(innerHeight, rect.bottom) : 0;
            const headingTopFromVisibleEditorPx = (selector: string) => {
              const heading = editor?.querySelector(selector);
              return heading && visibleBottom > visibleTop
                ? heading.getBoundingClientRect().top - visibleTop
                : null;
            };

            return {
              timeOriginEpochMs: performance.timeOrigin,
              sampledAtMs,
              terminalMeasureStartAtMs:
                measures.length === 1 ? (measures[0]?.startTime ?? null) : null,
              imageCompleteAtSample: image?.complete ?? null,
              imageLoadEventAtMs: image ? (loadTimes?.get(image) ?? null) : null,
              activeFragment,
              headingTopFromVisibleEditorPx: {
                same: headingTopFromVisibleEditorPx('#same'),
                'same-1': headingTopFromVisibleEditorPx('#same-1'),
              },
            };
          },
          { fixturePath: `#/${documentPath}.md`, imageUrl: DELAYED_IMAGE_URL },
        ),
      { timeout: 1000 },
    )
    .catch(() => null);

  await testInfo.attach('section-landing-failure', {
    contentType: 'application/json',
    body: JSON.stringify({
      outcome: { kind: outcome.kind, target: outcome.target ?? null, delta: outcome.delta },
      browserSample,
    }),
  });
}

test('cold and warm section navigation settles on a long visual document without layout priming', async ({
  page,
  api,
}) => {
  const documentPath = `section-landing-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([{ name: documentPath, markdown: LONG_DOCUMENT }]);
  await page.goto(`/#/${documentPath}.md#heading-35`);
  await page.waitForFunction(() => Boolean(window.__activeProvider?.isSynced));
  await expect(page.locator('.ProseMirror #heading-35')).toBeAttached();
  const cold = await waitForLandingSettled(page, { since: 0 });
  expect(cold.kind).toBe('land');
  expect(Math.abs(cold.delta)).toBeLessThanOrEqual(2);
  const coldTop = await stableHeadingTop(page, '.ProseMirror #heading-35');
  expect(coldTop).toBeGreaterThan(80);
  expect(coldTop).toBeLessThan(150);
  const beforeFirstHeading = await landingMarkCount(page);
  await page
    .locator('#panel-outline')
    .getByRole('button', { name: 'Heading 1', exact: true })
    .click();
  const firstHeading = await waitForLandingSettled(page, { since: beforeFirstHeading });
  expect(firstHeading.kind).toBe('land');
  expect(Math.abs(firstHeading.delta)).toBeLessThanOrEqual(2);
  const since = await landingMarkCount(page);
  await page
    .locator('#panel-outline')
    .getByRole('button', { name: 'Heading 35', exact: true })
    .click();
  const warm = await waitForLandingSettled(page, { since });
  expect(warm.kind).toBe('land');
  expect(Math.abs(warm.delta)).toBeLessThanOrEqual(2);
  const warmTop = await stableHeadingTop(page, '.ProseMirror #heading-35');
  expect(warmTop).toBeGreaterThan(80);
  expect(warmTop).toBeLessThan(150);
});

for (const { interrupt, error } of [
  { interrupt: null, error: false },
  { interrupt: null, error: true },
  { interrupt: 'wheel', error: false },
  { interrupt: 'touchstart', error: false },
  { interrupt: 'keydown', error: false },
] as const) {
  test(`a delayed image ${error ? 'error' : 'load'} settles the duplicate section link unless interrupted by ${interrupt ?? 'nothing'}`, async ({
    page,
    api,
  }, testInfo) => {
    const documentPath = `section-media-${randomUUID().slice(0, 8)}`;
    const { promise: ready, resolve: release } = Promise.withResolvers<void>();
    await page.route('**/section-late.svg', async (route) => {
      await ready;
      await route.fulfill({
        status: error ? 404 : 200,
        contentType: 'image/svg+xml',
        body: error
          ? 'not an image'
          : '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1000"><rect width="800" height="1000" fill="teal"/></svg>',
      });
    });
    try {
      await page.addInitScript(
        ({ captureLoad, imageUrl }) => {
          document.addEventListener(
            'error',
            (event) => {
              if (event.target instanceof HTMLImageElement)
                document.documentElement.dataset.sectionImageError = 'true';
            },
            true,
          );
          if (captureLoad) {
            const loadTimes = new WeakMap<HTMLImageElement, number>();
            (window as SectionImageLoadWindow).sectionImageLoadTimes = loadTimes;
            document.addEventListener(
              'load',
              (event) => {
                const image = event.target;
                if (image instanceof HTMLImageElement && image.currentSrc === imageUrl) {
                  loadTimes.set(image, event.timeStamp);
                }
              },
              { capture: true, passive: true },
            );
          }
        },
        { captureLoad: !error && !interrupt, imageUrl: DELAYED_IMAGE_URL },
      );
      await api.seedDocs([
        {
          name: documentPath,
          markdown: [
            '# Same',
            '',
            `![Synthetic delayed image](${DELAYED_IMAGE_URL})`,
            '',
            '## Same',
            '',
            ...Array.from({ length: 15 }, () => [PARAGRAPH, '']).flat(),
          ].join('\n'),
        },
      ]);
      await page.goto(`/#/${documentPath}.md#same-1`);
      const target = page.locator('.ProseMirror #same-1');
      await expect(target).toBeAttached();
      const image = page.locator('.ProseMirror img:not(.ProseMirror-separator)');
      await expect(image).toBeAttached();
      const pendingSince = await page.evaluate(() => performance.now());
      await page.waitForFunction((started) => {
        const image = document.querySelector<HTMLImageElement>(
          '.ProseMirror img:not(.ProseMirror-separator)',
        );
        return performance.now() - started >= 1100 && image !== null && !image.complete;
      }, pendingSince);
      const heldFor = await page.evaluate((started) => performance.now() - started, pendingSince);
      expect(heldFor).toBeGreaterThanOrEqual(1100);
      expect(await image.evaluate((element: HTMLImageElement) => element.complete)).toBe(false);
      expect(await landingMarkCount(page)).toBe(0);
      const scroller = page.locator('[data-testid="editor-scroll-container"]').first();
      if (interrupt) {
        await scroller.dispatchEvent(
          interrupt,
          interrupt === 'keydown' ? { key: 'Home' } : { deltaY: -500 },
        );
        await scroller.evaluate((element) => {
          element.scrollTop = 0;
        });
      }
      release();
      await expect
        .poll(() => image.evaluate((element: HTMLImageElement) => element.complete))
        .toBe(true);
      if (error)
        await expect(page.locator('html')).toHaveAttribute('data-section-image-error', 'true');
      if (interrupt) {
        await stableHeadingTop(page, '.ProseMirror #same-1');
        expect(await landingMarkCount(page)).toBe(0);
        expect(await scroller.evaluate((element) => element.scrollTop)).toBe(0);
        expect(
          await target.evaluate((element) => element.getBoundingClientRect().top),
        ).toBeGreaterThan(500);
      } else {
        const outcome = await waitForLandingSettled(page, { since: 0 });
        try {
          expect(outcome.kind).toBe('land');
        } finally {
          if (!error && outcome.kind === 'abandoned') {
            try {
              await attachSectionLandingFailure(page, testInfo, documentPath, outcome);
            } catch {
              testInfo.annotations.push({ type: 'section-landing-failure-attachment-unavailable' });
            }
          }
        }
        expect(Math.abs(outcome.delta)).toBeLessThanOrEqual(2);
        const top = await stableHeadingTop(page, '.ProseMirror #same-1');
        expect(top).toBeGreaterThan(80);
        expect(top).toBeLessThan(150);
      }
    } finally {
      release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

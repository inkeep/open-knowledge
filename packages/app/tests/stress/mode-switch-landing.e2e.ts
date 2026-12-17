import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import {
  type ApiHelpers,
  assertLanded,
  blockMarker,
  CHUNK_WRAPPER_SELECTOR,
  expect,
  generateTallDoc,
  landingMarkCount,
  readSourceCaretHead,
  readWysiwygCaretHead,
  scrollWysiwygBlockToTop,
  selectText,
  test,
  toggleMode,
  waitForActiveProviderSynced,
  waitForLandingSettled,
} from './_helpers';

const WYSIWYG = '.ProseMirror:not(.composer-prosemirror)';
const VIEW_IN_SOURCE_BUBBLE = 'view-in-source-bubble-button';
const LANDING_FLASH = '.cm-editor .ok-landing-flash';
const ANCHOR_INDEX = 150;

function documentPath(label: string): string {
  return `mode-switch-landing-${label}-${randomUUID().slice(0, 8)}`;
}

async function openTallDoc(page: Page, api: ApiHelpers, name: string): Promise<void> {
  const { markdown } = generateTallDoc({ blockCount: 400 });
  await api.seedDocs([{ name, markdown }]);
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator(WYSIWYG).first()).toBeVisible();
}

async function anchorAtTop(page: Page, marker: string): Promise<void> {
  const residual = await scrollWysiwygBlockToTop(page, marker);
  expect(
    Math.abs(residual),
    'setup scroll did not converge the anchor to the top of the readable area',
  ).toBeLessThan(40);
}

async function settleScrollPosition(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const el = document.querySelector<HTMLElement>('[data-testid="editor-scroll-container"]');
        if (!el) {
          reject(new Error('settleScrollPosition: no editor scroll container'));
          return;
        }
        const POLL_MS = 50;
        const REQUIRED_STABLE_TICKS = 12;
        const MAX_TICKS = 120;
        let last = Number.NaN;
        let stableTicks = 0;
        let totalTicks = 0;
        const tick = () => {
          totalTicks += 1;
          if (totalTicks > MAX_TICKS) {
            reject(
              new Error(
                `settleScrollPosition: scrollTop never held still for ${
                  REQUIRED_STABLE_TICKS * POLL_MS
                }ms within ${MAX_TICKS * POLL_MS}ms`,
              ),
            );
            return;
          }
          const now = el.scrollTop;
          stableTicks = now === last ? stableTicks + 1 : 0;
          last = now;
          if (stableTicks >= REQUIRED_STABLE_TICKS) {
            resolve();
            return;
          }
          setTimeout(tick, POLL_MS);
        };
        setTimeout(tick, POLL_MS);
      }),
  );
}

interface EstimateDriftReport {
  frames: number;
  steps: number;
  intrinsicHeight: string | null;
  intrinsicHeightPx: number | null;
  lastEstimatePx: number;
}

interface EstimateDriftHandle {
  stop: () => EstimateDriftReport;
}

async function startEstimateDrift(page: Page): Promise<void> {
  await page.evaluate((wrapperSelector) => {
    const SHORT_PX = 100;
    const TALL_PX = 1400;
    const STEP_PX = 4;
    const root = document.documentElement;
    const style = document.createElement('style');
    style.textContent = `
      :root { --test-landing-estimate: var(--ok-cv-h); }
      ${wrapperSelector} { --ok-cv-h: var(--test-landing-estimate) !important; }
    `;
    document.head.append(style);
    let tall = false;
    let frames = 0;
    let steps = 0;
    let frame = 0;
    let lastEstimatePx = SHORT_PX;
    const apply = (): void => {
      lastEstimatePx = (tall ? TALL_PX : SHORT_PX) + steps * STEP_PX;
      root.style.setProperty('--ok-cv-h', `${lastEstimatePx}px`);
    };
    const advance = (): void => {
      steps += 1;
      apply();
    };
    const onFrame = (): void => {
      frames += 1;
      tall = !tall;
      apply();
      frame = requestAnimationFrame(onFrame);
    };
    const observer = new PerformanceObserver((list) => {
      if (
        list
          .getEntries()
          .some(({ name }) => name === 'ok/landing/land' || name === 'ok/landing/abandoned')
      ) {
        stopDrift();
      }
    });
    const stopDrift = (): void => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      document.removeEventListener('contentvisibilityautostatechange', advance, true);
    };
    const stop = (): EstimateDriftReport => {
      stopDrift();
      const wrapper = document.querySelector<HTMLElement>(wrapperSelector);
      const intrinsicHeight = wrapper
        ? getComputedStyle(wrapper).getPropertyValue('contain-intrinsic-height')
        : null;
      const length = intrinsicHeight ? /(-?\d+(?:\.\d+)?)px\s*$/.exec(intrinsicHeight) : null;
      const intrinsicHeightPx = length ? Number(length[1]) : null;
      root.style.removeProperty('--ok-cv-h');
      style.remove();
      return { frames, steps, intrinsicHeight, intrinsicHeightPx, lastEstimatePx };
    };
    // STOP: this must stay a capture-phase registration on an ancestor of the scroll container, because landing-controller.ts measures from its own capture listener on that container.
    document.addEventListener('contentvisibilityautostatechange', advance, true);
    (window as unknown as { __okEstimateDrift?: EstimateDriftHandle }).__okEstimateDrift = { stop };
    observer.observe({ type: 'measure' });
    apply();
    frame = requestAnimationFrame(onFrame);
  }, CHUNK_WRAPPER_SELECTOR);
}

async function expectLandingFlashOn(
  page: Page,
  marker: string,
  opts: { reducedMotion?: boolean } = {},
): Promise<void> {
  const flash = page.locator(LANDING_FLASH);
  await expect(flash.first(), 'the landed range was never highlighted').toBeVisible();
  const covered = (await flash.allTextContents()).join('');
  expect(covered, 'the landing flash covered a different block').toContain(marker);

  const style = await flash.first().evaluate((el) => {
    const computed = getComputedStyle(el);
    return { animationName: computed.animationName, boxShadow: computed.boxShadow };
  });
  if (opts.reducedMotion) {
    expect(style.animationName, 'reduced motion should not animate the flash').toBe('none');
    expect(style.boxShadow, 'reduced motion should paint the static accent bar').not.toBe('none');
  } else {
    expect(style.animationName, 'the landing flash class is not styled').not.toBe('none');
  }
}

async function stopEstimateDrift(page: Page): Promise<EstimateDriftReport | null> {
  return page.evaluate(() => {
    const state = window as unknown as { __okEstimateDrift?: EstimateDriftHandle };
    const handle = state.__okEstimateDrift;
    if (!handle) return null;
    state.__okEstimateDrift = undefined;
    return handle.stop();
  });
}

test('plain toggle from WYSIWYG to source keeps the anchor block in view without touching the selection', async ({
  page,
  api,
}) => {
  const name = documentPath('w2s');
  await openTallDoc(page, api, name);

  const anchor = blockMarker(ANCHOR_INDEX);
  await anchorAtTop(page, anchor);

  const before = await landingMarkCount(page);
  await toggleMode(page, 'source');
  const mark = await waitForLandingSettled(page, { since: before });
  expect(mark.kind, `W->S toggle did not land (grade ${mark.grade})`).toBe('land');

  expect(await readSourceCaretHead(page), 'plain toggle moved the source selection').toBe(0);

  await assertLanded(page, { mode: 'source', targetText: anchor, placement: 'top' });
});

test('plain toggle from source back to WYSIWYG keeps the anchor block in view without touching the selection', async ({
  page,
  api,
}) => {
  const name = documentPath('s2w');
  await openTallDoc(page, api, name);

  const anchor = blockMarker(ANCHOR_INDEX);
  await anchorAtTop(page, anchor);

  const beforeSetup = await landingMarkCount(page);
  await toggleMode(page, 'source');
  expect(
    (await waitForLandingSettled(page, { since: beforeSetup })).kind,
    'setup W->S did not land',
  ).toBe('land');
  await assertLanded(page, { mode: 'source', targetText: anchor, placement: 'top' });

  const caretBefore = await readWysiwygCaretHead(page);

  const before = await landingMarkCount(page);
  await toggleMode(page, 'wysiwyg');
  const mark = await waitForLandingSettled(page, { since: before });
  expect(mark.kind, `S->W toggle did not land (grade ${mark.grade})`).toBe('land');

  expect(await readWysiwygCaretHead(page), 'plain toggle moved the WYSIWYG selection').toBe(
    caretBefore,
  );

  await assertLanded(page, {
    mode: 'wysiwyg',
    targetMarker: anchor,
    decoyMarker: blockMarker(0),
    placement: 'top',
  });
});

test('a second entry into source mode still holds the landing against the composer bottom-pin', async ({
  page,
  api,
}) => {
  const name = documentPath('second-entry');
  await openTallDoc(page, api, name);

  const first = blockMarker(ANCHOR_INDEX);
  await anchorAtTop(page, first);
  let since = await landingMarkCount(page);
  await toggleMode(page, 'source');
  expect((await waitForLandingSettled(page, { since })).kind, 'first W->S did not land').toBe(
    'land',
  );

  since = await landingMarkCount(page);
  await toggleMode(page, 'wysiwyg');
  await waitForLandingSettled(page, { since });

  const second = blockMarker(260);
  await anchorAtTop(page, second);
  since = await landingMarkCount(page);
  await toggleMode(page, 'source');
  expect((await waitForLandingSettled(page, { since })).kind, 'second W->S did not land').toBe(
    'land',
  );

  await settleScrollPosition(page);
  await assertLanded(page, { mode: 'source', targetText: second, placement: 'top' });
});

test('view in source from the bubble menu lands the block centered with the caret at its source start', async ({
  page,
  api,
}) => {
  const name = documentPath('jump');
  await openTallDoc(page, api, name);

  const target = blockMarker(ANCHOR_INDEX);
  await anchorAtTop(page, target);
  await selectText(page, target);

  const bubble = page.getByTestId(VIEW_IN_SOURCE_BUBBLE);
  await expect(bubble, 'the View in source bubble entry did not appear on selection').toBeVisible();

  const before = await landingMarkCount(page);
  await bubble.click();
  const mark = await waitForLandingSettled(page, { since: before });
  expect(mark.kind, `jump did not land (grade ${mark.grade})`).toBe('land');

  await assertLanded(page, { mode: 'source', targetText: target, placement: 'center' });

  const caretHead = await readSourceCaretHead(page);
  const bounds = await page.evaluate((marker) => {
    const src = window.__activeProvider?.document?.getText('source')?.toString() ?? '';
    const markerIdx = src.indexOf(marker);
    const priorBreak = src.lastIndexOf('\n\n', markerIdx);
    return { markerIdx, blockStart: priorBreak === -1 ? 0 : priorBreak + 2 };
  }, target);

  expect(bounds.markerIdx, 'target marker not found in the source document').toBeGreaterThan(0);
  expect(caretHead, 'jump did not place a caret (still at document start)').toBeGreaterThan(0);
  expect(caretHead, 'caret landed before the target block').toBeGreaterThanOrEqual(
    bounds.blockStart,
  );
  expect(caretHead, 'caret landed past the target block start').toBeLessThanOrEqual(
    bounds.markerIdx,
  );

  await expectLandingFlashOn(page, target);
  await expect(page.locator(LANDING_FLASH), 'the landing flash never cleared').toHaveCount(0, {
    timeout: 10_000,
  });
});

test('view in source still lands and flashes under reduced motion', async ({ page, api }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });

  const name = documentPath('jump-reduced-motion');
  await openTallDoc(page, api, name);

  const target = blockMarker(ANCHOR_INDEX);
  await anchorAtTop(page, target);
  await selectText(page, target);

  const bubble = page.getByTestId(VIEW_IN_SOURCE_BUBBLE);
  await expect(bubble, 'the View in source bubble entry did not appear on selection').toBeVisible();

  const before = await landingMarkCount(page);
  await bubble.click();
  const mark = await waitForLandingSettled(page, { since: before });
  expect(mark.kind, `jump did not land under reduced motion (grade ${mark.grade})`).toBe('land');

  await assertLanded(page, { mode: 'source', targetText: target, placement: 'center' });
  expect(
    await readSourceCaretHead(page),
    'jump did not place a caret under reduced motion',
  ).toBeGreaterThan(0);
  await expectLandingFlashOn(page, target, { reducedMotion: true });
});

test('a source-to-WYSIWYG landing that can never settle abandons with a target and delta', async ({
  page,
  api,
}) => {
  const name = documentPath('abandon');
  await openTallDoc(page, api, name);

  const anchor = blockMarker(ANCHOR_INDEX);
  await anchorAtTop(page, anchor);

  const beforeSetup = await landingMarkCount(page);
  await toggleMode(page, 'source');
  expect(
    (await waitForLandingSettled(page, { since: beforeSetup })).kind,
    'setup W->S did not land',
  ).toBe('land');

  await startEstimateDrift(page);
  const before = await landingMarkCount(page);
  let drift: EstimateDriftReport | null = null;
  try {
    await toggleMode(page, 'wysiwyg');
    const mark = await waitForLandingSettled(page, { since: before, timeout: 6_000 });
    drift = await stopEstimateDrift(page);
    if (drift === null) throw new Error('stopEstimateDrift: the handle was gone before teardown');

    expect(
      drift.frames,
      `the estimate drift never advanced its frame loop, so the target was not moving (frames ${drift.frames}, steps ${drift.steps})`,
    ).toBeGreaterThan(10);
    expect(
      drift.intrinsicHeightPx,
      `the estimate drift no longer propagates to the chunk wrappers' computed contain-intrinsic-height (computed ${drift.intrinsicHeight})`,
    ).toBe(drift.lastEstimatePx);

    expect(
      mark.kind,
      `a never-settling landing should abandon, not land (frames ${drift.frames}, steps ${drift.steps}, estimate ${drift.lastEstimatePx}px)`,
    ).toBe('abandoned');
    expect(Number.isFinite(mark.target), 'abandoned mark is missing a numeric target').toBe(true);
    expect(Number.isFinite(mark.delta), 'abandoned mark is missing a numeric delta').toBe(true);
  } finally {
    drift ??= await stopEstimateDrift(page).catch((teardownErr: unknown) => {
      console.warn(
        '[mode-switch-landing] estimate-drift teardown failed:',
        teardownErr instanceof Error ? teardownErr.message : String(teardownErr),
      );
      return null;
    });
    if (drift !== null) {
      await test
        .info()
        .attach('estimate-drift.json', {
          body: JSON.stringify(drift, null, 2),
          contentType: 'application/json',
        })
        .catch((attachErr: unknown) => {
          console.warn(
            '[mode-switch-landing] estimate-drift attach failed:',
            attachErr instanceof Error ? attachErr.message : String(attachErr),
          );
        });
    }
  }
});

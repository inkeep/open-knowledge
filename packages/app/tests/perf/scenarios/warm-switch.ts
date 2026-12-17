/**
 * Post-fix target: warmSwitchMs < 100 AND README content continuity preserved during the transition
 * (precedent #activity-suspense-use-promise G2 — verified by Playwright E2E tests `docs-open.e2e.ts` which aren't re-run here,
 * just not regressed).
 */

import { markerFor } from '../lib/doc-markers.ts';
import { installLongtaskObserver } from '../lib/longtask-observer.ts';
import { pageHash, pageNameOf } from '../lib/page-address.ts';
import { defineScenario } from '../lib/scenario.ts';

const SMALL_DOC_PATH = process.env.OK_PERF_SMALL_DOC ?? 'README.md';
const SMALL_DOC = pageNameOf(SMALL_DOC_PATH);
const BIG_DOC_PATH = process.env.OK_PERF_BIG_DOC ?? 'perf-fixtures/big-doc.md';
const BIG_DOC = pageNameOf(BIG_DOC_PATH);

const WAIT_CONTENT_MS = 90_000;

async function waitForVisibleProseMirrorForDoc(
  page: import('@playwright/test').Page,
  documentPath: string,
  timeoutMs: number,
): Promise<void> {
  const marker = markerFor(documentPath);
  if (marker) {
    await page.waitForFunction(
      (needle: string) => {
        const nodes = document.querySelectorAll('.ProseMirror');
        for (const n of Array.from(nodes)) {
          const rect = (n as HTMLElement).getBoundingClientRect();
          const visible = rect.width > 0 && rect.height > 0;
          if (visible && (n.textContent ?? '').includes(needle)) return true;
        }
        return false;
      },
      marker,
      { timeout: timeoutMs },
    );
    return;
  }
  await page.waitForFunction(
    () => {
      const nodes = document.querySelectorAll('.ProseMirror');
      for (const n of Array.from(nodes)) {
        const rect = (n as HTMLElement).getBoundingClientRect();
        const visible = rect.width > 0 && rect.height > 0;
        if (visible && (n.textContent ?? '').length > 500) return true;
      }
      return false;
    },
    null,
    { timeout: timeoutMs },
  );
}

export default defineScenario({
  name: 'warm-switch',
  description:
    'S2 repro: click sidebar → switch back to a warm small doc after visiting a big doc.',

  async run(ctx) {
    const { page, opts } = ctx;

    await installLongtaskObserver(page);

    await page.goto(`${opts.target}/${pageHash(SMALL_DOC_PATH)}`, {
      waitUntil: 'domcontentloaded',
      timeout: 60_000,
    });
    try {
      await waitForVisibleProseMirrorForDoc(page, SMALL_DOC, WAIT_CONTENT_MS);
    } catch {
      ctx.note(`Step 1 failed: could not confirm ${SMALL_DOC} content`);
      ctx.recordMetric('warmSwitchMs', -1);
      return;
    }

    await page.goto(`${opts.target}/${pageHash(BIG_DOC_PATH)}`, {
      waitUntil: 'domcontentloaded',
      timeout: 60_000,
    });
    try {
      await waitForVisibleProseMirrorForDoc(page, BIG_DOC, WAIT_CONTENT_MS);
    } catch {
      ctx.note(`Step 2 failed: could not confirm ${BIG_DOC} content`);
      ctx.recordMetric('warmSwitchMs', -1);
      return;
    }

    await page.waitForTimeout(250);

    const sidebar = page.locator('[data-slot="sidebar-container"]');
    const smallDocRow = sidebar.getByText(`${SMALL_DOC}.md`, { exact: true });

    await smallDocRow.waitFor({ state: 'visible', timeout: 10_000 });

    const clickAt = Date.now();
    await smallDocRow.click({ timeout: 10_000 });

    try {
      await waitForVisibleProseMirrorForDoc(page, SMALL_DOC, WAIT_CONTENT_MS);
    } catch {
      ctx.note('Step 3 failed: could not confirm switch-back content');
      ctx.recordMetric('warmSwitchMs', -1);
      return;
    }
    const warmSwitchMs = Date.now() - clickAt;

    ctx.recordMetric('smallDoc', SMALL_DOC);
    ctx.recordMetric('bigDoc', BIG_DOC);
    ctx.recordMetric('warmSwitchMs', warmSwitchMs);
  },
});

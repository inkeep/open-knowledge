import { installLongtaskObserver } from '../lib/longtask-observer.ts';
import { pageHash, pageNameOf } from '../lib/page-address.ts';
import { defineScenario } from '../lib/scenario.ts';

const DOC_PATH = 'README.md';
const DOC = pageNameOf(DOC_PATH);
const IDLE_MS = 30_000;
const HEADINGS_API = /\/documents\/[^/]+\/headings$/;

export default defineScenario({
  name: 'outline-polling',
  description:
    'S4 repro: measure listDocumentHeadings request count over a 30s idle window after README loads.',

  async run(ctx) {
    const { page, opts } = ctx;

    await installLongtaskObserver(page);

    const headingRequestsAt: number[] = [];
    page.on('response', (resp) => {
      if (HEADINGS_API.test(new URL(resp.url()).pathname)) {
        headingRequestsAt.push(Date.now());
      }
    });

    await page.goto(`${opts.target}/${pageHash(DOC_PATH)}`, {
      waitUntil: 'domcontentloaded',
      timeout: 60_000,
    });

    try {
      await page.waitForSelector('.ProseMirror', { state: 'attached', timeout: 60_000 });
      await page.waitForFunction(
        () => {
          const el = document.querySelector('.ProseMirror');
          return Boolean(el && (el.textContent ?? '').length > 50);
        },
        null,
        { timeout: 60_000 },
      );
    } catch {
      ctx.note('Editor did not render — aborting idle measurement');
      ctx.recordMetric('apiCallCount', -1);
      return;
    }

    const startAwaitFirst = Date.now();
    while (headingRequestsAt.length === 0 && Date.now() - startAwaitFirst < 10_000) {
      await page.waitForTimeout(200);
    }
    const initialCount = headingRequestsAt.length;
    if (initialCount === 0) {
      ctx.note('OutlinePanel did not fire an initial listDocumentHeadings request within 10s');
    }

    const idleStart = Date.now();
    await page.waitForTimeout(IDLE_MS);
    const idleEnd = Date.now();

    const idleHits = headingRequestsAt.filter((t) => t > idleStart && t <= idleEnd);

    ctx.recordMetric('documentPath', DOC);
    ctx.recordMetric('idleMs', idleEnd - idleStart);
    ctx.recordMetric('initialRequestCount', initialCount);
    ctx.recordMetric('apiCallCount', idleHits.length);
    ctx.recordMetric('expectedPollIntervalMs', 2000);
  },
});

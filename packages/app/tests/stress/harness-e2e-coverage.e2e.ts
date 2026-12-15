import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { type CoverageRecord, recordingCoverage } from './_helpers/e2e-coverage/e2e-coverage.ts';
import type { WorkerServer } from './_helpers/fixtures.ts';

const ORIGIN = 'http://coverage-probe.test';
const PROBE_SCRIPT_PATH = '/src/e2e-coverage-probe.js';
const PROBE_PAGE = `<!doctype html><script src="${PROBE_SCRIPT_PATH}"></script>`;
const PROBE_SCRIPT = 'function ranInThePage() { return 1; }\nranInThePage();\n';

function readRecords(dir: string): CoverageRecord[] {
  return readdirSync(dir).flatMap((file) =>
    readFileSync(join(dir, file), 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as CoverageRecord),
  );
}

test('coverage recording finishes when a watched page crashed, and keeps what the pages that did not crash ran', async ({
  browser,
}, testInfo) => {
  const dir = mkdtempSync(join(tmpdir(), 'ok-e2e-coverage-crash-'));
  const recordedBefore = process.env.OK_E2E_COVERAGE_DIR;
  process.env.OK_E2E_COVERAGE_DIR = dir;
  try {
    await recordingCoverage(
      { browser, workerServer: { baseURL: 'unavailable' } as WorkerServer },
      async (coverage) => {
        const context = await browser.newContext();
        try {
          await context.route(`${ORIGIN}/**`, (route) =>
            new URL(route.request().url()).pathname === PROBE_SCRIPT_PATH
              ? route.fulfill({ contentType: 'text/javascript', body: PROBE_SCRIPT })
              : route.fulfill({ contentType: 'text/html', body: PROBE_PAGE }),
          );
          const healthy = await context.newPage();
          const crashing = await context.newPage();
          for (const page of [healthy, crashing]) {
            await coverage.watchPage(page);
            await page.goto(`${ORIGIN}/`);
            expect(await page.evaluate(() => 'ranInThePage' in globalThis)).toBe(true);
          }

          const cdp = await context.newCDPSession(crashing);
          const crashed = crashing.waitForEvent('crash');
          void cdp.send('Page.crash').catch(() => undefined);
          await crashed;
          expect(crashing.isClosed()).toBe(false);

          await coverage.collectPage(crashing);
          await healthy.close();
        } finally {
          await context.close();
        }
      },
      testInfo,
    );

    const records = readRecords(dir);
    expect(records).toHaveLength(1);
    expect(records[0]?.browser).toContain(`packages/app${PROBE_SCRIPT_PATH}`);
  } finally {
    if (recordedBefore === undefined) delete process.env.OK_E2E_COVERAGE_DIR;
    else process.env.OK_E2E_COVERAGE_DIR = recordedBefore;
    rmSync(dir, { recursive: true, force: true });
  }
});

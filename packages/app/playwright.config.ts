import { availableParallelism } from 'node:os';
import { defineConfig } from '@playwright/test';
import { FINAL_FAILURE_ANNOTATIONS } from '../../test-support/playwright-final-failure-annotations.ts';
import { testRunProvenance } from '../../test-support/test-run-provenance.ts';
import { SETUP_NON_RESULT_REPORTER } from './tests/stress/_helpers/setup-non-result-reporter.ts';

/**
 * Per-worker server isolation: there is no `webServer` block — instead a
 * worker-scoped fixture at `tests/stress/_helpers/fixtures.ts`. Each
 * Playwright worker spawns its own `pnpm run dev` process with a unique
 * tmpdir, eliminating the cross-worker CPU contention that created a
 * structural flake class under shared webServer.
 *
 * Per-test `baseURL` comes from the `baseURL` fixture in `fixtures.ts`, which
 * reads the worker's `workerServer.baseURL`. Consumers use
 * `test('...', async ({ page, api, baseURL }) => ...)` — no
 * `process.env.VITE_PORT` lookup required.
 */

/**
 * Single-browser (Chromium). Most E2E tests use programmatic clipboard
 * injection via `dispatchEvent(new ClipboardEvent(...))`, not real browser
 * clipboard APIs, so cross-browser clipboard differences (Safari
 * user-activation rules, Firefox async clipboard restrictions) aren't
 * exercised. The one exception is the FR8 clipboard-denial case in
 * link-authoring-apex.e2e.ts, which runs a fresh context with clipboard-read
 * withheld to assert the real permission gate degrades silently — it needs no
 * cross-browser matrix either (the denial path is host-agnostic). Running 3×
 * browsers adds ~10 minutes of CI time with zero additional coverage.
 *
 * If future tests exercise REAL browser clipboard reads/writes that DO vary by
 * engine, add per-file project scoping for those tests only — not a global 3×
 * multiplier.
 */
const isCI = !!process.env.CI;

const traceSnapshotsOff = process.env.OK_E2E_TRACE_SNAPSHOTS === 'off';

/**
 * Logical CPUs one worker occupies. Since the per-worker-server migration a
 * worker is not just a browser: it owns a Vite dev server, a Hocuspocus CRDT
 * server, a parse-worker pool, two filesystem watchers, AND its Chromium.
 * Playwright's built-in default (`max(1, floor(os.cpus().length / 2))`) is
 * calibrated for the stock topology it ships with — many browser-only workers
 * sharing one `webServer` —
 * so inheriting it here provisions ~2x the application stacks the host can
 * actually serve. The resulting saturation does not fail any single test
 * deterministically; it makes whichever worker loses the scheduler lottery
 * miss its budget, which is why the failures were always timeouts on an
 * arbitrary test and never assertion mismatches.
 *
 * 4 is the density CI was calibrated at (`workers: 4` on a 16+-vCPU runner,
 * see the `workers` comment below). Deriving the off-CI count from the same
 * ratio keeps every host running the topology the budgets were measured
 * against, instead of a machine-dependent one.
 */
export const LOGICAL_CPUS_PER_WORKER = 4;

/**
 * Worker count for a host with `logicalCpus` logical CPUs, at the density
 * above. Never returns 0 — any host with fewer than
 * 2 × LOGICAL_CPUS_PER_WORKER (8) logical CPUs runs the suite on a single
 * worker, serially.
 * Exported (with `LOGICAL_CPUS_PER_WORKER`) so the density contract is
 * pinned by `tests/meta/playwright-worker-density.test.ts` rather than
 * re-derived by a reader.
 */
export function resolveWorkerCount(logicalCpus: number): number {
  return Math.max(1, Math.floor(logicalCpus / LOGICAL_CPUS_PER_WORKER));
}

/**
 * Shared with the a11y and visual configs, which import it: all three tiers
 * run on the same per-worker fixture, so they share one convergence band.
 * Rationale for the value itself is on `expect` below.
 */
export const EXPECT_TIMEOUT_MS = 15_000;

export default defineConfig({
  metadata: { okTestRun: testRunProvenance(process.platform) },
  outputDir: 'test-results/e2e',
  testDir: './tests/stress',
  testMatch: /.*\.e2e\.ts$/,
  globalSetup: [
    './tests/stress/_helpers/i18n-catalog-compile.ts',
    // Build the per-run Vite optimizer seed cache once, before any worker
    // boots. Every fixture-spawned dev server copies it (see
    // tests/stress/_helpers/server-process.ts `VITE_E2E_SEED_DIR`) so no
    // server pays a cold dependency scan+optimize — the cold-optimizer
    // mid-test reload storms were the suite's dominant cross-cutting flake
    // class. Fail-open: a failed warm build logs and falls back to cold boots.
    './tests/stress/_helpers/global-warm-cache.ts',
    './tests/stress/_helpers/reuse/reuse-run.ts',
    './tests/stress/_helpers/prebuilt/prebuilt-dev-setup.ts',
  ],
  timeout: 120_000,
  // Web-first assertions poll until this budget, not Playwright's 5s default.
  // Under 4-worker CI load the suite's empirical convergence budget for
  // app-driven UI (CRDT round-trip + tree refresh + route update) is the
  // 10-15s band — which is why hundreds of call sites hand-bumped their
  // waits while any NEW bare assertion silently inherited the too-small 5s
  // default (a bare `toHaveURL` after folder-create lost exactly that race
  // and went PR-red). One config-level budget makes bare
  // assertions safe by default; the per-test `timeout: 120_000` still bounds
  // total damage. Keep inline `timeout:` overrides for genuinely exceptional
  // waits only (cold-start, provider sync) — not as the default idiom.
  expect: { timeout: EXPECT_TIMEOUT_MS },
  // failOnFlakyTests: false globally — retries absorb infra flake. Setting it
  // true (so retry-success still fails the PR) promoted infrastructure noise
  // (WebSocket EPIPE/ECONNRESET, transient CC1 broadcast jitter) to PR-red,
  // compounding the architectural CRDT fuzz/stress residual into an effective
  // ~22% PR-tier green rate on correct code. Persistent-flake detection runs
  // daily in the e2e-stability workflow, which drives this same task at
  // --repeat-each=3 --retries=0 so a flake surfaces as a real failure.
  retries: isCI ? 2 : 0,
  failOnFlakyTests: false,
  forbidOnly: isCI,
  // workers=4 on `ubuntu-64gb` (16+ vCPU / 64 GB RAM shared runner). With
  // per-worker server fixtures, each worker spawns its own Vite+Hocuspocus
  // process + content directory, so worker count is bounded by runner CPU +
  // Vite cold-start budget rather than CRDT state contention. On a 2-vCPU
  // runner, workers=4 and workers=2 both oversubscribe and get cancelled at
  // the 15m timeout; only workers=1 (serial with retries, no CPU contention)
  // ran clean. ubuntu-64gb has headroom for 4 × (playwright worker + chromium
  // process + dev server) with retries=2. Per-test docName isolation +
  // per-worker server isolation together make fullyParallel fully safe.
  // If the CI runner tier changes back to 2 vCPU (e.g., ubuntu-64gb quota
  // exhausted), re-downgrade to workers=1.
  //
  // Off-CI the count is derived from the same per-worker density rather than
  // left to Playwright's shared-server default — see LOGICAL_CPUS_PER_WORKER.
  fullyParallel: true,
  workers: isCI ? 4 : resolveWorkerCount(availableParallelism()),
  reporter: [
    ['html', { open: 'never', outputFolder: 'playwright-report/e2e' }],
    ['list'],
    [SETUP_NON_RESULT_REPORTER],
    ...(isCI
      ? [
          [FINAL_FAILURE_ANNOTATIONS] as const,
          ['json', { outputFile: 'playwright-report-json/results.json' }] as const,
        ]
      : []),
  ],
  use: {
    // `baseURL` is populated by the worker-scoped fixture in
    // `tests/stress/_helpers/fixtures.ts`. Leaving it unset here so the
    // fixture's override takes effect cleanly per worker.
    headless: true,
    // 1280×720 matches the most common default viewport; the default 800×450
    // crops the sidebar in narrow-viewport tests. Retained only on failure to
    // bound storage growth.
    video: { mode: 'retain-on-failure', size: { width: 1280, height: 720 } },
    trace: traceSnapshotsOff ? { mode: 'on-first-retry', snapshots: false } : 'on-first-retry',
    screenshot: 'only-on-failure',
  },
});

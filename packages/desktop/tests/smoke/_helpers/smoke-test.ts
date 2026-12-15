import type { ChildProcess } from 'node:child_process';
import { existsSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { expect as baseExpect, test as baseTest, type ElectronApplication } from '@playwright/test';
import {
  type AppProductRead,
  builtVariantProduct,
  type PendingAppProductRead,
  reportAppProducts,
  settleAppProductReads,
  startAppProductRead,
} from './app-product';
import {
  BackgroundHostNotClosedError,
  startedSince,
  stopBackgroundHosts,
} from './background-host-cleanup';
import { emitBootGapLines } from './boot-gap-emit';
import { attachDomStateOnFailure } from './dom-state';
import {
  captureAppProcess,
  cleanupIncompleteReport,
  closeAppsThenAwaitServerRelease,
} from './electron-cleanup';
import {
  attachCapturedStderr,
  captureElectronStderr,
  type ElectronStderrCapture,
} from './electron-stderr';
import { rememberLaunchHome } from './launch-readiness';
import {
  attachBackgroundHostLogEvents,
  attachMainLogEvents,
  attachServerLogEvents,
} from './main-log';
import {
  attachWindowEvidence,
  recordWindowEvidence,
  type WindowEvidenceRecorder,
} from './window-evidence';

export interface SmokeRegistrationOpts {
  cleanupDirs?: readonly string[];
  home?: string;
}

export interface SmokeFixtures {
  captureStderrFor: (app: ElectronApplication, opts?: SmokeRegistrationOpts) => void;
}

export function isolatedHomesOf(
  declared: Iterable<string>,
  reads: readonly AppProductRead[],
  runnerHome: string = homedir(),
): string[] {
  const realRunnerHome = realpathSync(runnerHome);
  const realOf = (home: string) => (existsSync(home) ? realpathSync(home) : home);
  const byRealPath = new Map<string, string>();
  for (const home of declared) {
    const real = realOf(home);
    if (!byRealPath.has(real)) byRealPath.set(real, home);
  }
  for (const read of reads) {
    if (read.kind !== 'read' || read.home === null) continue;
    const real = realOf(read.home);
    if (real === realRunnerHome || byRealPath.has(real)) continue;
    byRealPath.set(real, read.home);
  }
  return [...byRealPath.values()];
}

export const test = baseTest.extend<SmokeFixtures>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright fixture contract
  captureStderrFor: async ({}, use, testInfo) => {
    const captures: ElectronStderrCapture[] = [];
    const procs: ChildProcess[] = [];
    const cleanupDirs: string[] = [];
    const apps: ElectronApplication[] = [];
    const windowEvidence: WindowEvidenceRecorder[] = [];
    const homes = new Set<string>();
    const startedInCase = startedSince(Date.now());
    const jobProduct = builtVariantProduct();
    const productReads: PendingAppProductRead[] = [];
    await use((app, opts) => {
      captures.push(captureElectronStderr(app));
      procs.push(captureAppProcess(app));
      apps.push(app);
      windowEvidence.push(recordWindowEvidence(app));
      productReads.push(startAppProductRead(app));
      if (opts?.home !== undefined) {
        rememberLaunchHome(app, opts.home);
        homes.add(opts.home);
      }
      if (opts?.cleanupDirs) {
        for (const dir of opts.cleanupDirs) cleanupDirs.push(dir);
      }
    });
    const settledReads = await settleAppProductReads(productReads);
    const productFailures = reportAppProducts(settledReads, jobProduct);
    await emitBootGapLines(apps, testInfo);
    await attachDomStateOnFailure(testInfo, apps);
    const attemptFailed =
      testInfo.status !== 'skipped' && testInfo.status !== testInfo.expectedStatus;
    if (attemptFailed) await attachWindowEvidence(testInfo, windowEvidence);
    const hostHomes = isolatedHomesOf(homes, settledReads);
    const hostErrors: Error[] = [];
    const sameHostError = (error: Error) =>
      error instanceof BackgroundHostNotClosedError ? error.sameOutcome : error.message;
    const recordHostErrors = (errors: readonly Error[]) => {
      for (const error of errors)
        if (!hostErrors.some((seen) => sameHostError(seen) === sameHostError(error)))
          hostErrors.push(error);
    };
    recordHostErrors(await stopBackgroundHosts(hostHomes, 'quit', startedInCase));
    for (const app of apps) {
      void app.evaluate(({ app }) => app.quit()).catch(() => {});
    }
    const { unclosed, survivors, closedAfterServerRelease } = await closeAppsThenAwaitServerRelease(
      procs,
      cleanupDirs,
      {
        gracefulMs: 5_000,
        releaseDetachedHosts: async () => {
          recordHostErrors(await stopBackgroundHosts(hostHomes, 'quit', startedInCase));
        },
      },
    );
    recordHostErrors(await stopBackgroundHosts(hostHomes, 'quit', startedInCase));
    for (const { pid, waitedMs } of closedAfterServerRelease) {
      console.log(
        `[smoke-test] app pid ${pid} closed only after the detached servers under its dirs released, ${waitedMs} ms after the last one`,
      );
    }
    const cleanupErrors = [...hostErrors, ...unclosed];
    const report = [
      ...hostErrors.map((error) => error.message),
      cleanupIncompleteReport(unclosed, survivors),
    ]
      .filter((message) => message !== undefined)
      .join('\n');
    if (report.length > 0) {
      try {
        await testInfo.attach('app-cleanup-incomplete', {
          body: report,
          contentType: 'text/plain',
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        console.warn(`[smoke-test] cleanup-diagnostic attach failed: ${reason}`);
      }
    }
    if (attemptFailed || cleanupErrors.length > 0) {
      await attachMainLogEvents(testInfo, hostHomes);
      await attachServerLogEvents(testInfo, hostHomes);
      await attachBackgroundHostLogEvents(testInfo, hostHomes);
    }
    for (const dir of hostErrors.length === 0 ? cleanupDirs : []) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        console.warn(`[smoke-test] tmp-dir cleanup failed for ${dir}: ${reason}`);
      }
    }
    if (attemptFailed || cleanupErrors.length > 0) {
      await attachCapturedStderr(testInfo, captures);
    }
    if (cleanupErrors.length > 0) {
      for (const error of cleanupErrors) {
        console.error(`[smoke-test] cleanup incomplete: ${error.message}`);
      }
      throw new AggregateError(
        cleanupErrors,
        `[smoke-test] ${cleanupErrors.length} process cleanup failure(s)`,
      );
    }
    if (productFailures.length > 0) {
      throw new Error(`[smoke-test] ${productFailures.join('\n')}`);
    }
  },
});

export const expect = baseExpect;

import { writeFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { nestedRunHostingShortfall } from './owned-worker-deadlines.test-helper.ts';
import { type OwnershipCase, type OwnershipRun, runOwnershipCase } from './run-case.test-helper.ts';

function describeNestedVerdict(run: OwnershipRun): string {
  const results = run.matchingSpecs.flatMap((spec) =>
    spec.tests.flatMap((nestedTest) => nestedTest.results),
  );
  return JSON.stringify({
    results: results.map((result) => ({
      status: result.status,
      errors: result.errors.map((error) => error.message),
    })),
    runErrors: run.errors?.map((error) => error.message),
  });
}

export async function expectOwnedServerRun(
  ownershipCase: OwnershipCase,
  nestedRunDeadlineMs?: number,
): Promise<void> {
  if (nestedRunDeadlineMs !== undefined) {
    const shortfall = nestedRunHostingShortfall(test.info().timeout, nestedRunDeadlineMs);
    if (shortfall !== undefined) throw new Error(shortfall);
  }
  const { run, scratchReleased } = await runOwnershipCase(ownershipCase);
  const testInfo = test.info();
  const diagnostics = `${run.transcript}\n${describeNestedVerdict(run)}`;
  expect(run.report, diagnostics).toBeDefined();
  const reportPath = testInfo.outputPath('inner-report.json');
  const eventsPath = testInfo.outputPath('socket-events.json');
  const transcriptPath = testInfo.outputPath('inner-transcript.txt');
  writeFileSync(reportPath, JSON.stringify(run.report));
  writeFileSync(eventsPath, JSON.stringify({ present: run.eventFilePresent, events: run.events }));
  writeFileSync(transcriptPath, run.transcript);
  await testInfo.attach('inner-report', {
    path: reportPath,
    contentType: 'application/json',
  });
  await testInfo.attach('socket-events', {
    path: eventsPath,
    contentType: 'application/json',
  });
  await testInfo.attach('inner-transcript', {
    path: transcriptPath,
    contentType: 'text/plain',
  });
  expect(run.eventFilePresent, diagnostics).toBe(true);
  expect(
    run.events.some(
      (event) =>
        typeof event === 'object' &&
        event !== null &&
        'event' in event &&
        (event.event === 'occupied' || event.event === 'vite-bind-takeover'),
    ),
    `${diagnostics}\n${JSON.stringify(run.events)}`,
  ).toBe(true);
  expect(run.signal, diagnostics).toBeNull();
  expect(run.stdioClosed, diagnostics).toBe(true);
  expect(run.errors, diagnostics).toEqual([]);
  expect(run.matchingSpecs, diagnostics).toHaveLength(1);
  expect(run.matchingSpecs[0]?.tests, diagnostics).toHaveLength(1);
  expect(run.matchingSpecs[0]?.tests[0]?.results, diagnostics).toHaveLength(1);
  expect(
    run.matchingSpecs[0]?.tests[0]?.results[0]?.status,
    `${diagnostics}\n${JSON.stringify(run.events)}`,
  ).toBe('passed');
  expect(run.exitCode, diagnostics).toBe(0);
  await expectScratchReleased(scratchReleased);
}

export async function expectScratchReleased(
  scratchReleased: Promise<Error | undefined>,
): Promise<void> {
  await test.step('scratch lease released', async () => {
    expect(await scratchReleased).toBeUndefined();
  });
}

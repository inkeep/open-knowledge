import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import type { JsonTestResults } from 'vitest/node';
import { spawnUnderOwnerLifeline } from './owner-lifeline.ts';
import { createTempDirFactory } from './temp-dir.test-helper.ts';
import { VITEST_RUN_EVIDENCE_OWNER_ENV } from './vitest-run-evidence.ts';
import { parseWorkflowCommands } from './workflow-commands.test-helper.ts';

const vitestCli = fileURLToPath(
  new URL('./vitest.mjs', import.meta.resolve('vitest/package.json')),
);
const cwd = fileURLToPath(new URL('./fixtures/shared-worker-timers/', import.meta.url));

test('shared worker timers survive setup failures and leaks in the same fork', async ({
  signal,
  onTestFinished,
}) => {
  const dir = createTempDirFactory(onTestFinished)('shared-worker-timers-');
  signal.throwIfAborted();
  const reportPath = join(dir, 'results.json');
  const { child, commandResult } = spawnUnderOwnerLifeline(
    process.execPath,
    [
      vitestCli,
      'run',
      '--config',
      'vitest.config.ts',
      '--configLoader=native',
      '--project',
      'shared',
      '--retry=0',
      '--outputFile',
      reportPath,
    ],
    {
      cwd,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: dir,
        TMPDIR: dir,
        TEMP: dir,
        TMP: dir,
        USERPROFILE: dir,
        CI: 'true',
        NO_COLOR: '1',
        [VITEST_RUN_EVIDENCE_OWNER_ENV]: String(process.pid),
        GITHUB_ACTIONS: 'true',
        GITHUB_WORKSPACE: cwd,
        GITHUB_RUN_ID: '17',
        GITHUB_RUN_ATTEMPT: '2',
      },
    },
  );
  let spawnError: Error | undefined;
  child.once('error', (error) => {
    spawnError = error;
  });
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const stop = () => child.stdin.end();
  signal.addEventListener('abort', stop, { once: true });
  onTestFinished(async () => {
    stop();
    await closed;
    signal.removeEventListener('abort', stop);
  });
  child.stderr.resume();
  const [stdout, result] = await Promise.all([text(child.stdout), commandResult, closed]);
  signal.throwIfAborted();
  if (spawnError) throw spawnError;
  expect(result).toEqual({ code: 1, signal: null });
  const report: JsonTestResults = JSON.parse(readFileSync(reportPath, 'utf8'));
  expect(
    report.testResults
      .filter((file) => file.status === 'failed')
      .map((file) => [basename(file.name), file.message]),
  ).toEqual([['01-failed.fixture.ts', 'Planted package setup failure']]);
  const unhandledErrors: unknown = JSON.parse(
    readFileSync(join(dir, 'unhandled-errors.json'), 'utf8'),
  );
  expect(unhandledErrors).toEqual([]);
  const cases = report.testResults.flatMap((file) => file.assertionResults);
  expect(cases.map(({ fullName, status }) => [fullName, status]).sort()).toEqual([
    ['a file assigns its own performance object', 'passed'],
    ['a file leaves a fake date and performance clock installed', 'passed'],
    ['a file leaves a fake process clock installed', 'passed'],
    ['a file leaves a frame stub over its fake clock', 'passed'],
    ['a file leaves its immediate scheduler installed', 'passed'],
    ['a file leaves the system time set on real timers', 'passed'],
    ['a later fake clock advances without using the retired scheduler', 'passed'],
    ['frames still arrive after cleanup without a second repair', 'passed'],
    ['ordinary global cleanup leaves the repaired frame scheduler installed', 'passed'],
    ['the next file in the same fork can schedule a timeout', 'passed'],
    ['the next file reads the real date and can set the system time again', 'passed'],
    ['the next file reads the real date and performance clock', 'passed'],
    ['the next file reads the real process clock', 'passed'],
    ['the next file reads the worker performance clock', 'passed'],
    ['the repaired fork delivers and cancels frames and fires a timeout', 'passed'],
  ]);
  const warnings = parseWorkflowCommands(stdout).filter(({ command }) => command === 'warning');
  const occurrences = new Set<string>();
  expect(
    warnings.map(({ properties, message }) => {
      expect(message).toMatch(/^OK_TIMER_REPAIR_V1 /);
      const repair = JSON.parse(message.slice('OK_TIMER_REPAIR_V1 '.length));
      expect(properties).toEqual({ file: repair.previous, title: 'Shared worker timer repair' });
      expect(repair).toMatchObject({
        runId: '17',
        runAttempt: '2',
        occurrence: expect.any(String),
      });
      occurrences.add(repair.occurrence);
      return [repair.previous, repair.successor, repair.keys];
    }),
  ).toEqual([
    ['03-scheduler.fixture.ts', '04-async-clock.fixture.ts', ['setImmediate']],
    [
      '05-frame-stub.fixture.ts',
      '06-cleanup.fixture.ts',
      ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
    ],
    ['08-system-time.fixture.ts', '09-date.fixture.ts', ['Date']],
    ['10-date-clock.fixture.ts', '11-clock-reader.fixture.ts', ['Date', 'performance']],
    ['12-performance.fixture.ts', '13-performance-reader.fixture.ts', ['performance']],
    ['14-process-clock.fixture.ts', '15-process-clock-reader.fixture.ts', ['hrtime']],
  ]);
  expect(occurrences.size).toBe(warnings.length);
});

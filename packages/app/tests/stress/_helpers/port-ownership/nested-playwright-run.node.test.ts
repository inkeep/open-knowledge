import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { createNestedPlaywrightEnv } from './nested-playwright-env.test-helper.ts';
import {
  type NestedPlaywrightRun,
  runNestedPlaywright,
  specsOf,
} from './nested-playwright-run.test-helper.ts';

const playwright = createRequire(import.meta.url).resolve('@playwright/test');

describe('nested Playwright outputs', () => {
  for (const output of ['default', 'isolated']) {
    test(`preserves an outer snapshot with ${output} child output`, async () => {
      const root = mkdtempSync(join(tmpdir(), 'ok-nested-output-'));
      try {
        writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'commonjs' }));
        const config = join(root, 'playwright.config.cjs');
        writeFileSync(
          config,
          `module.exports = {
            testDir: '.', testMatch: '*.case.cjs', workers: 1, retries: 0,
            ${output === 'isolated' ? "outputDir: require('node:path').join(process.env.OK_OUTPUT_RUN_DIR, 'test-results')," : ''}
            reporter: [['json', { outputFile: process.env.OK_OUTPUT_REPORT }]],
          };`,
        );
        writeFileSync(
          join(root, 'output.case.cjs'),
          `const { test, expect } = require(${JSON.stringify(playwright)});
          test('passing control', () => expect('actual').toBe('actual'));
          test('failing control', () => expect('actual').toBe('expected'));`,
        );
        const parentOutput = join(root, 'test-results');
        mkdirSync(parentOutput);
        const snapshot = join(parentOutput, 'context-before.heapsnapshot');
        const fd = openSync(snapshot, 'w');
        const bytes = JSON.stringify({ snapshot: 'outer run' });
        let run: NestedPlaywrightRun;
        try {
          run = await runNestedPlaywright({
            args: ['--config', config],
            runDirPrefix: 'ok-nested-output-child-',
            env: (runDir) =>
              createNestedPlaywrightEnv({
                CI: '',
                OK_OUTPUT_RUN_DIR: runDir,
                OK_OUTPUT_REPORT: join(runDir, 'results.json'),
              }),
          });
          writeSync(fd, bytes);
        } finally {
          closeSync(fd);
        }
        expect(run.exitCode, run.transcript).toBe(1);
        expect(run.report?.errors, run.transcript).toEqual([]);
        expect(
          run.report &&
            specsOf(run.report.suites).map((spec) => ({
              title: spec.title,
              status: spec.tests.flatMap((test) => test.results.map((result) => result.status)),
            })),
          run.transcript,
        ).toEqual([
          { title: 'passing control', status: ['passed'] },
          { title: 'failing control', status: ['failed'] },
        ]);
        expect(existsSync(snapshot), 'the nested run removed the outer snapshot').toBe(true);
        expect(readFileSync(snapshot, 'utf8')).toBe(bytes);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

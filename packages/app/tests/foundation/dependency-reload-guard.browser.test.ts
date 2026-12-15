import { describe, expect, test } from 'vitest';
import { commands } from 'vitest/browser';
import type { BrowserFixtureRun } from './browser-fixture-run';
import unlistedPackage from './fixtures/dependency-reload/unlisted-package/package.json';
import { NESTED_RUN_TIMEOUT_MS } from './nested-run-budget';

function fixtureOutcome(run: BrowserFixtureRun, file: string) {
  return {
    exitCode: run.exitCode,
    statuses: run.files?.find((entry) => entry.file === file)?.tests.map((entry) => entry.status),
    output: `${run.stdout}\n${run.stderr}`,
  };
}

describe('a dependency outside the pre-bundled list fails the browser tier instead of reloading it silently', () => {
  test(
    'a run that needs an unlisted dependency fails and names the dependency and the list to add it to',
    async () => {
      const file = 'dependency-reload-unlisted.fixture.ts';
      const outcome = fixtureOutcome(await commands.runBrowserFixture({ files: [file] }), file);

      expect(outcome.statuses).toEqual(['passed']);
      expect(
        outcome.output,
        'The unlisted fixture must discover its dependency after initial pre-bundling.',
      ).toContain('optimized dependencies changed. reloading');
      expect(outcome.output).toMatch(
        new RegExp(`^Error: .*${RegExp.escape(unlistedPackage.name)}\\b`, 'm'),
      );
      expect(outcome.output).toContain('node scripts/check-browser-optimizer-includes.mjs --write');
      expect(outcome.output).toContain('EXPLICIT_BROWSER_OPTIMIZE_DEPS_INCLUDE');
      expect(outcome.exitCode).toBe(1);
    },
    NESTED_RUN_TIMEOUT_MS,
  );

  test(
    'a run whose dependencies are all on the list passes without a reload',
    async () => {
      const file = 'dependency-reload-listed.fixture.ts';
      const outcome = fixtureOutcome(await commands.runBrowserFixture({ files: [file] }), file);

      expect(outcome.statuses).toEqual(['passed']);
      expect(outcome.output).not.toContain('optimized dependencies changed. reloading');
      expect(outcome.output).not.toContain('EXPLICIT_BROWSER_OPTIMIZE_DEPS_INCLUDE');
      expect(outcome.exitCode).toBe(0);
    },
    NESTED_RUN_TIMEOUT_MS,
  );
});

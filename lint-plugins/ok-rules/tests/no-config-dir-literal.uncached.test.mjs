import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  lintOkRulesFixture,
  readRegisteredRuleNames,
  readRuleScope,
} from '../../../test-support/read-ok-rules-config.test-helper.ts';
import { isInScope } from '../scope.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = 'no-config-dir-literal';
const CODE = `ok(${RULE})`;
const FIXTURE_REL = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;

function lintFixture() {
  return lintOkRulesFixture(FIXTURE_REL).filter((d) => d.code === CODE);
}

describe('no-config-dir-literal oxlint rule', () => {
  test('reports exactly 22 errors, once per positive case and on no negative case', () => {
    const diagnostics = lintFixture();
    expect(diagnostics).toHaveLength(22);
    for (const diagnostic of diagnostics) {
      expect(diagnostic.message).toContain('OPENKNOWLEDGE_DIR');
      expect(diagnostic.message).toContain('isReservedConfigSegment');
      expect(diagnostic.message).toContain(`lint-plugins/ok-rules/README.md#${RULE}`);
    }
  });

  test('every error lands on a positive case and every positive case fires', () => {
    const source = readFileSync(join(REPO_ROOT, FIXTURE_REL), 'utf8').split('\n');
    const positiveLines = source.flatMap((line, index) =>
      /^\s*const p\d+ = /.test(line) ? [index + 1] : [],
    );
    const firedLines = lintFixture().map((d) => Number(d.position.split(':')[0]));
    expect(positiveLines).toHaveLength(22);
    expect(firedLines.sort((a, b) => a - b)).toEqual(positiveLines);
  });

  test('rule is registered and switched on as an error in the main config', async () => {
    expect(await readRegisteredRuleNames(REPO_ROOT)).toContain(RULE);
    const url = pathToFileURL(join(REPO_ROOT, 'oxlint.config.ts')).href;
    const { default: config } = await import(url);
    expect(config.rules[`ok/${RULE}`]).toBe('error');
  });

  test('its scope covers production source and leaves the constants file and tests out', () => {
    expect(readRuleScope(REPO_ROOT, RULE)).toContain(FIXTURE_REL);
    for (const path of [
      'packages/server/src/boot.ts',
      'packages/app/src/components/FileTree.tsx',
      'packages/core/src/constants/cc1.ts',
      'packages/desktop/src/main/path-install.ts',
    ]) {
      expect(isInScope(RULE, path), path).toBe(true);
    }
    for (const path of [
      'packages/core/src/constants/openknowledge-dir.ts',
      'packages/server/src/boot.test.ts',
      'packages/app/src/components/FileTree.dom.test.tsx',
      'packages/server/src/test-support.test-helper.ts',
      'packages/app/tests/integration/test-harness.ts',
      'packages/desktop/tests/smoke/_helpers/launch-readiness.ts',
      'packages/core/src/markdown/fixtures/perf/generate.ts',
    ]) {
      expect(isInScope(RULE, path), path).toBe(false);
    }
  });
});

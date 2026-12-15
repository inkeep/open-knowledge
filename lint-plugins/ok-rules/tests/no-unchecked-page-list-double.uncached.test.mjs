import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  lintOkRulesFixture,
  readEnabledRuleIds,
  readRegisteredRuleNames,
  readRuleScope,
} from '../../../test-support/read-ok-rules-config.test-helper.ts';
import { rules } from '../index.mjs';
import { isInScope } from '../scope.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = 'no-unchecked-page-list-double';
const CODE = `ok(${RULE})`;
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const UNPINNED_FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.unpinned.fixture.tsx`;
const README = 'lint-plugins/ok-rules/README.md';
const FIX =
  'build the double with pageListDouble and name each doubled hook in expectPageListDoublesToConform(...)';

function fires(fixture) {
  return lintOkRulesFixture(fixture).filter((fire) => fire.code === CODE);
}

function expectFixMessage(fire, unpinnedHook) {
  expect(fire.message).toContain(`doubles ${unpinnedHook} without`);
  expect(fire.message).toContain(FIX);
  expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
  expect(fire.message.endsWith(`${README}#${RULE}`)).toBe(true);
}

describe(`${RULE} oxlint rule`, () => {
  test('fires on each PageListContext mock that doubles a hook the file does not pin, and on no adjacent negative', () => {
    const found = fires(FIXTURE);
    expect(found.map((fire) => fire.position)).toEqual(['24:1', '26:1', '31:1']);
    const lines = readFileSync(join(ROOT, FIXTURE), 'utf8').split('\n');
    for (const fire of found) {
      const line = Number(fire.position.split(':')[0]);
      expect(lines[line - 2]).toMatch(/^\/\/ p /);
      expectFixMessage(fire, 'usePageList');
    }
  });

  test('fires exactly once on the unpinned pre-fix page-list mock', () => {
    const found = fires(UNPINNED_FIXTURE);
    expect(found.map((fire) => fire.position)).toEqual(['20:1']);
    expectFixMessage(found[0], 'useOptionalPageList');
  });

  test('rule is registered and enabled at error in oxlint.config.ts', async () => {
    expect(await readRegisteredRuleNames(ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(ROOT)).toContain(`ok/${RULE}`);
  });

  test('its scope is the app dom test tier plus its two fixtures', () => {
    expect(readRuleScope(ROOT, RULE)).toEqual([
      'packages/app/src/**/*.dom.test.ts',
      'packages/app/src/**/*.dom.test.tsx',
      'packages/app/tests/**/*.dom.test.ts',
      'packages/app/tests/**/*.dom.test.tsx',
      FIXTURE,
      UNPINNED_FIXTURE,
    ]);
    for (const path of [
      'packages/app/src/editor/components/asset-local-render.dom.test.tsx',
      'packages/app/src/a-directory-added-later/widget.dom.test.ts',
      'packages/app/tests/integration/page-list.dom.test.tsx',
    ]) {
      expect(isInScope(RULE, path), path).toBe(true);
    }
    for (const path of [
      'packages/app/src/components/PageListContext.test.tsx',
      'packages/app/src/components/page-list-double.test-helper.ts',
      'packages/app/src/components/PageListContext.tsx',
      'packages/desktop/src/renderer/widget.dom.test.tsx',
    ]) {
      expect(isInScope(RULE, path), path).toBe(false);
    }
  });

  test('the registered scoped wrapper visits app dom tests and skips other files', () => {
    const visitorsFor = (path) =>
      Object.keys(
        rules[RULE].create({
          physicalFilename: join(ROOT, path),
          filename: join(ROOT, path),
          report() {},
        }),
      );
    expect(
      visitorsFor('packages/app/src/editor/components/asset-local-render.dom.test.tsx'),
    ).toContain('CallExpression');
    expect(visitorsFor('packages/app/src/components/PageListContext.tsx')).toEqual([]);
  });

  test('the README documents the rule at the anchor its message links to', () => {
    const prose = readFileSync(join(ROOT, README), 'utf8');
    expect(prose).toContain(`### \`${RULE}\``);
    expect(prose).toContain(`rules/${RULE}.mjs`);
    expect(prose).toContain(`tests/${RULE}.uncached.test.mjs`);
  });
});

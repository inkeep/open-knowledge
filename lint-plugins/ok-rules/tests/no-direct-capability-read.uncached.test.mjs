import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import {
  lintOkRulesFixture,
  readEnabledRuleIds,
  readRegisteredRuleNames,
} from '../../../test-support/read-ok-rules-config.test-helper.ts';
import { isInScope } from '../scope.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = 'no-direct-capability-read';
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;

test('rejects direct, aliased, optional, destructured and truthy capability reads, of leave too, while permitting readers', () => {
  const fires = lintOkRulesFixture(FIXTURE).filter((fire) => fire.code === `ok(${RULE})`);
  expect(fires.map((fire) => Number(fire.position.split(':')[0]))).toEqual([
    8, 9, 10, 11, 12, 13, 14, 30, 37, 57, 58,
  ]);
  for (const fire of fires) expect(fire.message).toContain('whyNot');
});

test('the rule is registered, enabled and covers consumers while excluding readers and test fixtures', async () => {
  expect(await readRegisteredRuleNames(ROOT)).toContain(RULE);
  expect(await readEnabledRuleIds(ROOT)).toContain(`ok/${RULE}`);
  for (const path of [
    'packages/app/src/view.tsx',
    'packages/desktop/src/main/read.ts',
    'packages/cli/src/read.ts',
    'packages/server/src/http/read.ts',
    FIXTURE,
  ])
    expect(isInScope(RULE, path), path).toBe(true);
  for (const path of [
    'packages/core/src/public-api/capability-list.ts',
    'packages/core/src/public-api/capabilities.ts',
    'packages/app/src/read.test.ts',
    'packages/server/src/page-open-limit-protocol.ts',
  ])
    expect(isInScope(RULE, path), path).toBe(false);
});

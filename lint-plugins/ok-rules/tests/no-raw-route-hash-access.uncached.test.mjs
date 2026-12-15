import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  lintOkRulesFixture,
  readEnabledRuleIds,
  readRegisteredRuleNames,
  readRuleScope,
} from '../../../test-support/read-ok-rules-config.test-helper.ts';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = 'no-raw-route-hash-access';
const CODE = `ok(${RULE})`;
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const DOCS = `lint-plugins/ok-rules/README.md#${RULE}`;

function fires() {
  return lintOkRulesFixture(FIXTURE).filter((d) => d.code === CODE);
}

describe(`${RULE} oxlint rule`, () => {
  test('fires at exactly its 19 raw route-hash accesses and on no adjacent negative', () => {
    const found = fires();
    expect(found.map((fire) => fire.position)).toEqual([
      '24:19',
      '28:3',
      '32:19',
      '35:19',
      '38:19',
      '41:19',
      '44:1',
      '47:1',
      '50:1',
      '53:1',
      '56:1',
      '59:1',
      '62:1',
      '65:1',
      '68:1',
      '72:3',
      '76:1',
      '79:1',
      '82:1',
    ]);
    for (const fire of found) {
      expect(fire.message).toContain('Raw route-hash access');
      expect(fire.message).toContain('currentRoute');
      expect(fire.message).toContain('subscribeRoute');
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(DOCS);
    }
  });

  test('rule is registered and enabled', async () => {
    expect(await readRegisteredRuleNames(REPO_ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(REPO_ROOT)).toContain(`ok/${RULE}`);
  });

  test('its scope table still carries every include and exclude the rule depends on', () => {
    expect(readRuleScope(REPO_ROOT, RULE).sort()).toEqual(
      [
        'packages/app/src/**/*.ts',
        'packages/app/src/**/*.tsx',
        '!packages/app/src/lib/app-route.ts',
        '!packages/app/src/editor/components/Tabs.tsx',
        '!**/*.test.ts',
        '!**/*.test.tsx',
        '!**/*.test-helper.ts',
        '!**/*.test-helper.tsx',
        FIXTURE,
      ].sort(),
    );
  });
});

import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { CLOUD_WEB_UI_FILES } from '../../../oxlint.config.ts';
import {
  lintOkRulesFixture,
  readEnabledRuleIds,
  readRegisteredRuleNames,
  readRuleScope,
} from '../../../test-support/read-ok-rules-config.test-helper.ts';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = 'destructive-action-variant';
const CODE = `ok(${RULE})`;
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const DOCS = `lint-plugins/ok-rules/README.md#${RULE}`;

function branchOf(message) {
  if (message.startsWith('Destructive action without the destructive variant')) return 'variant';
  if (message.startsWith('Destructive confirmation without the destructive flag')) return 'flag';
  return 'unknown';
}

const FIX = {
  variant: 'Set variant="destructive" on it',
  flag: 'Set the destructive prop on it',
};

describe(`${RULE} oxlint rule`, () => {
  test('fires at exactly its positive cases, each on its branch, and on no negative case', () => {
    const fires = lintOkRulesFixture(FIXTURE).filter((d) => d.code === CODE);
    expect(fires.map((fire) => `${fire.position} ${branchOf(fire.message)}`)).toEqual([
      '30:10 variant',
      '36:5 variant',
      '47:5 variant',
      '57:10 variant',
      '63:10 variant',
      '71:7 flag',
      '72:7 flag',
    ]);
    for (const fire of fires) {
      expect(fire.message).toContain(FIX[branchOf(fire.message)]);
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(DOCS);
    }
  });

  test('rule is registered and enabled', async () => {
    expect(await readRegisteredRuleNames(REPO_ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(REPO_ROOT)).toContain(`ok/${RULE}`);
  });

  test('its scope is the Cloud web UI source the shadcn rules cover, without tests or stories', () => {
    expect(readRuleScope(REPO_ROOT, RULE).sort()).toEqual(
      [
        ...CLOUD_WEB_UI_FILES.map((files) => `${files}/*.tsx`),
        '!**/*.test.tsx',
        '!**/*.dom.test.tsx',
        '!**/*.test-helper.tsx',
        '!**/*.stories.tsx',
        FIXTURE,
      ].sort(),
    );
  });
});

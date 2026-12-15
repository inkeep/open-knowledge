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
const RULE = 'no-adjacent-primary-buttons';
const CODE = `ok(${RULE})`;
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const DOCS = `lint-plugins/ok-rules/README.md#${RULE}`;

describe(`${RULE} oxlint rule`, () => {
  test('fires on exactly the second of each adjacent primary pair, by its own code', () => {
    const fires = lintOkRulesFixture(FIXTURE).filter((d) => d.code === CODE);
    expect(fires.map((fire) => fire.position)).toEqual(['29:7', '40:7', '50:7', '51:7']);
    for (const fire of fires) {
      expect(fire.message).toContain(
        'give the other outline-mono or ghost-mono, or destructive for a Delete, Remove or Revoke action',
      );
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

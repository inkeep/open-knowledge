import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  lintOkRulesFixture,
  readEnabledRuleIds,
  readRegisteredRuleNames,
} from '../../../test-support/read-ok-rules-config.test-helper.ts';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = 'no-bare-text-beside-conditional';
const CODE = `ok(${RULE})`;
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const DOCS = `lint-plugins/ok-rules/README.md#${RULE}`;

function fires() {
  return lintOkRulesFixture(FIXTURE)
    .filter((d) => d.code === CODE)
    .map((d) => ({
      position: d.position,
      branch: d.message.startsWith('Bare text right after')
        ? 'after'
        : d.message.startsWith('Conditional that swaps')
          ? 'swaps'
          : d.message.startsWith('Conditional that renders bare text')
            ? 'removes'
            : 'unknown',
      message: d.message,
    }));
}

describe(`${RULE} oxlint rule`, () => {
  test('fires at exactly its positive cases, by its own code, and on no negative case', () => {
    const found = fires();
    expect(found.map(({ position, branch }) => [position, branch])).toEqual([
      ['30:7', 'after'],
      ['37:34', 'after'],
      ['45:7', 'after'],
      ['55:7', 'after'],
      ['64:28', 'removes'],
      ['69:40', 'removes'],
      ['77:15', 'removes'],
      ['84:30', 'removes'],
      ['94:11', 'removes'],
      ['109:17', 'swaps'],
      ['116:8', 'swaps'],
      ['141:7', 'after'],
    ]);
    for (const fire of found) {
      expect(fire.message).toMatch(/Wrap the text|Render every branch the same way/);
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(DOCS);
    }
  });

  test('rule is registered, enabled, and deliberately unscoped', async () => {
    expect(await readRegisteredRuleNames(REPO_ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(REPO_ROOT)).toContain(`ok/${RULE}`);
  });
});

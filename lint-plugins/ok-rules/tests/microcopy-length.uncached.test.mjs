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
const RULE = 'microcopy-length';
const CODE = `ok(${RULE})`;
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const DOCS = `lint-plugins/ok-rules/README.md#${RULE}`;

function branchOf(message) {
  const words = /^Field description runs (\d+) words/.exec(message);
  if (words) return `words=${words[1]}`;
  if (message.startsWith('Field description ends with a period')) return 'period';
  const sentences = /^Tooltip runs (\d+) sentences/.exec(message);
  if (sentences) return `sentences=${sentences[1]}`;
  return 'unknown';
}

const FIX = {
  words: 'Shorten it to 10 words or fewer',
  period: 'Drop the closing period',
  sentences: 'Cut it to 2 sentences or fewer',
};

describe(`${RULE} oxlint rule`, () => {
  test('fires at exactly its positive cases, each with its measured breach, and on no negative case', () => {
    const fires = lintOkRulesFixture(FIXTURE).filter((d) => d.code === CODE);
    expect(fires.map((fire) => `${fire.position} ${branchOf(fire.message)}`)).toEqual([
      '46:19 words=11',
      '54:63 period',
      '64:20 period',
      '64:20 words=12',
      '72:65 period',
      '77:70 words=13',
      '87:34 words=11',
      '98:63 period',
      '99:55 period',
      '99:69 period',
      '111:20 period',
      '112:25 period',
      '121:7 words=11',
      '135:20 words=11',
      '144:7 sentences=3',
      '154:7 sentences=3',
      '170:7 sentences=3',
      '182:32 words=14',
      '183:40 period',
      '185:29 period',
      '345:19 period',
      '345:19 words=12',
      '376:22 words=11',
      '380:22 words=11',
      '384:22 words=11',
      '388:22 words=11',
      '392:22 words=11',
      '395:9 words=11',
      '417:29 period',
      '417:29 words=12',
    ]);
    for (const fire of fires) {
      const kind = branchOf(fire.message).split('=')[0];
      expect(fire.message).toContain(FIX[kind]);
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

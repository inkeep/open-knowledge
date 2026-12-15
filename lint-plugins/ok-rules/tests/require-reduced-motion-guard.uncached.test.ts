import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  lintOkRulesFixture,
  readEnabledRuleIds,
  readRegisteredRuleNames,
} from '../../../test-support/read-ok-rules-config.test-helper.ts';
import fixtureUrl from '../__fixtures__/require-reduced-motion-guard.fixture.tsx?url';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = 'require-reduced-motion-guard';
const CODE = `ok(${RULE})`;
const FIXTURE = fixtureUrl.replace(/^\//, '');
const DOCS = `lint-plugins/ok-rules/README.md#${RULE}`;

function fires() {
  return lintOkRulesFixture(FIXTURE).filter((d) => d.code === CODE);
}

describe(`${RULE} oxlint rule`, () => {
  test('fires at its 2 unconditional smooth-scroll options with smoothScrollBehavior guidance', () => {
    const found = fires().filter((d) => d.message.startsWith('Unconditional smooth scroll'));
    expect(found.map((fire) => fire.position)).toEqual(['18:40', '23:25']);
    for (const fire of found) {
      expect(fire.message).toContain('smoothScrollBehavior()');
      expect(fire.message).toContain('@/hooks/use-reduced-motion');
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(DOCS);
    }
  });

  test('fires at its 6 unguarded Tailwind motion utilities with motion-safe guidance', () => {
    const found = fires().filter((d) => d.message.startsWith('Unguarded Tailwind motion utility'));
    expect(found.map((fire) => fire.position)).toEqual([
      '28:26',
      '33:12',
      '38:50',
      '43:26',
      '48:17',
      '53:26',
    ]);
    for (const fire of found) {
      expect(fire.message).toContain('motion-safe:');
      expect(fire.message).toContain('motion-reduce:animate-none');
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(DOCS);
    }
  });

  test('fires at its 2 unguarded scroll-smooth utilities and on no negative case', () => {
    const all = fires();
    const scrollSmooth = all.filter((d) =>
      d.message.startsWith('Unguarded `scroll-smooth` utility'),
    );
    expect(scrollSmooth.map((fire) => fire.position)).toEqual(['58:25', '63:25']);
    for (const fire of scrollSmooth) {
      expect(fire.message).toContain('motion-safe:scroll-smooth');
      expect(fire.message).toContain('motion-reduce:scroll-auto');
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(DOCS);
    }
    expect(all).toHaveLength(10);
  });

  test('rule is registered and enabled', async () => {
    expect(await readRegisteredRuleNames(REPO_ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(REPO_ROOT)).toContain(`ok/${RULE}`);
  });
});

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
import { apiCatalog, INTERPOLATION, namesApiPath } from '../api-catalog.mjs';
import { RULE_NAME } from '../rules/no-hand-written-api-path.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = RULE_NAME;
const CODE = `ok(${RULE})`;
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const README = 'lint-plugins/ok-rules/README.md';

function branchOf(message) {
  if (message.startsWith('Hand-written API path:')) return 'public';
  if (message.startsWith('Hand-written internal API path:')) return 'internal';
  return 'unknown';
}

describe(`${RULE} oxlint rule`, () => {
  test('fires once on each of its 11 positive lines, at the literal and on its branch, and on none of its 13 negatives', () => {
    const lines = readFileSync(join(ROOT, FIXTURE), 'utf8').split('\n');
    const positives = lines.flatMap((line, index) => {
      const marked = /\/\/ p (public|internal) /.exec(line);
      return marked ? [`${index + 1} ${marked[1]}`] : [];
    });
    expect(positives).toHaveLength(11);
    expect(lines.filter((line) => line.includes('// n '))).toHaveLength(13);
    const fires = lintOkRulesFixture(FIXTURE).filter((fire) => fire.code === CODE);
    expect(fires.map((fire) => `${fire.position.split(':')[0]} ${branchOf(fire.message)}`)).toEqual(
      positives,
    );
    for (const fire of fires) {
      const [line, column] = fire.position.split(':').map(Number);
      expect(lines[line - 1].slice(column - 1)).toMatch(/^['`](?:\$\{\w+\})?\//);
      expect(fire.message).toMatch(/typed contract client|internal API contract/);
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(`${README}#${RULE}`);
    }
  });

  test('matches a whole published path and nothing shorter, longer or wildcarded', () => {
    const { paths } = apiCatalog();
    expect(paths.length).toBeGreaterThan(150);
    expect(namesApiPath('/v1/me', paths)).toBe(true);
    expect(namesApiPath(`/v1/brains/${INTERPOLATION}`, paths)).toBe(true);
    expect(namesApiPath('/v1/brains/brn_123?x=1', paths)).toBe(true);
    expect(namesApiPath('/v1/brains/', paths)).toBe(false);
    expect(namesApiPath('/v1/brains/*', paths)).toBe(false);
    expect(namesApiPath('/v1', paths)).toBe(false);
    expect(namesApiPath(`/v1/${INTERPOLATION}`, paths)).toBe(false);
    expect(namesApiPath(`/v1/workspaces/{workspaceId}${INTERPOLATION}`, paths)).toBe(false);
    expect(namesApiPath('/v1/me/not-a-route', paths)).toBe(false);
    expect(namesApiPath('/v1/brains/brn_123/imports/imp_1/seal', paths)).toBe(true);
    expect(namesApiPath('/api/config', paths)).toBe(false);
  });

  test('rule is registered and enabled at error in oxlint.config.ts', async () => {
    expect(await readRegisteredRuleNames(ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(ROOT)).toContain(`ok/${RULE}`);
  });

  test('its scope is the same as no-hand-kept-operation-list, with its own fixture', () => {
    const own = readRuleScope(ROOT, RULE);
    const sibling = readRuleScope(ROOT, 'no-hand-kept-operation-list');
    expect(own.filter((glob) => !glob.includes('__fixtures__'))).toEqual(
      sibling.filter((glob) => !glob.includes('__fixtures__')),
    );
    expect(own).toContain(FIXTURE);
  });

  test('the README documents the rule at the anchor its message links to', () => {
    const prose = readFileSync(join(ROOT, README), 'utf8');
    expect(prose).toContain(`### \`${RULE}\``);
    expect(prose).toContain(`rules/${RULE}.mjs`);
    expect(prose).toContain(`tests/${RULE}.uncached.test.mjs`);
  });
});

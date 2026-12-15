import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  lintOkRulesFixture,
  readEnabledRuleIds,
  readRegisteredRuleNames,
} from '../../../test-support/read-ok-rules-config.test-helper.ts';
import { PERMISSION_REFUSALS, RULE_NAME } from '../rules/no-handler-permission-refusal.mjs';
import { isInScope } from '../scope.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = RULE_NAME;
const CODE = `ok(${RULE})`;
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const README = 'lint-plugins/ok-rules/README.md';

describe(`${RULE} oxlint rule`, () => {
  test('fires once on each positive line, at the refusal it calls, and on no negative', () => {
    const fires = lintOkRulesFixture(FIXTURE).filter((fire) => fire.code === CODE);
    const lines = readFileSync(join(ROOT, FIXTURE), 'utf8').split('\n');
    const positiveLines = lines.flatMap((line, index) => (/\/\/ p /.test(line) ? [index + 1] : []));
    expect(positiveLines).toHaveLength(14);
    expect(fires.map((fire) => Number(fire.position.split(':')[0]))).toEqual(positiveLines);
    for (const fire of fires) {
      const [line, column] = fire.position.split(':').map(Number);
      expect(lines[line - 1].slice(column - 1)).toMatch(
        new RegExp(`^(?:${PERMISSION_REFUSALS.join('|')})\\b`),
      );
      expect(fire.message).toContain('control-plane/scope-guard.ts');
      expect(fire.message).toContain(`${README}#${RULE}`);
    }
  });

  test('rule is registered and enabled at error in oxlint.config.ts', async () => {
    expect(await readRegisteredRuleNames(ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(ROOT)).toContain(`ok/${RULE}`);
  });

  test('its scope is the control-plane modules that implement public API handlers, and nothing beside them', () => {
    for (const path of [
      'packages/example/control-plane/public-api.ts',
      'packages/example/control-plane/invitation-api.ts',
      'packages/example/control-plane/routes/brain-api.ts',
      FIXTURE,
    ])
      expect(isInScope(RULE, path), path).toBe(true);
    for (const path of [
      'packages/example/control-plane/document-access-internal-api.ts',
      'packages/example/control-plane/routes/sync-internal-api.ts',
      'packages/example/control-plane/scope-guard.ts',
      'packages/example/control-plane/workspace-action-guard.ts',
      'packages/example/control-plane/invitations.ts',
      'packages/example/control-plane/public-api.test.ts',
      'packages/example/src/public-api.ts',
    ])
      expect(isInScope(RULE, path), path).toBe(false);
  });

  test('every control-plane module this tree has that builds public API handlers is in scope', () => {
    const handlerModules = readdirSync(join(ROOT, 'packages'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap(({ name }) => {
        const folder = join(ROOT, 'packages', name, 'control-plane');
        return existsSync(folder)
          ? readdirSync(folder, { recursive: true })
              .map(String)
              .filter((file) => file.endsWith('.ts') && !/\.(test|test-helper)\.ts$/.test(file))
              .map((file) => `packages/${name}/control-plane/${file.split(sep).join('/')}`)
          : [];
      })
      .filter((path) => {
        const source = readFileSync(join(ROOT, path), 'utf8');
        return /\bimplement\(/.test(source) && /\.handler\(/.test(source);
      });
    expect(handlerModules.filter((path) => !isInScope(RULE, path))).toEqual([]);
  });

  test('the README documents the rule at the anchor its message links to', () => {
    const prose = readFileSync(join(ROOT, README), 'utf8');
    expect(prose).toContain(`### \`${RULE}\``);
    expect(prose).toContain(`rules/${RULE}.mjs`);
    expect(prose).toContain(`tests/${RULE}.uncached.test.mjs`);
  });
});

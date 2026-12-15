import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  lintOkRulesFixture,
  readEnabledRuleIds,
  readRegisteredRuleNames,
} from '../../../test-support/read-ok-rules-config.test-helper.ts';
import { TEST_ONLY_SOURCE_SUFFIXES } from '../../../test-support/test-only-source-file.mjs';
import { RULE_NAME, WORKSPACE_ROLE_READERS } from '../rules/no-workspace-role-parse.mjs';
import { isInScope, WORKSPACE_ROLE_READING_MODULES } from '../scope.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = RULE_NAME;
const CODE = `ok(${RULE})`;
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const README = 'lint-plugins/ok-rules/README.md';

describe(`${RULE} oxlint rule`, () => {
  test('fires once on each positive line, at a workspace role reader, and on no negative', () => {
    const fires = lintOkRulesFixture(FIXTURE).filter((fire) => fire.code === CODE);
    const lines = readFileSync(join(ROOT, FIXTURE), 'utf8').split('\n');
    const positiveLines = lines.flatMap((line, index) => (/\/\/ p /.test(line) ? [index + 1] : []));
    expect(positiveLines).toHaveLength(7);
    expect(fires.map((fire) => Number(fire.position.split(':')[0]))).toEqual(positiveLines);
    for (const fire of fires) {
      const [line, column] = fire.position.split(':').map(Number);
      expect(lines[line - 1].slice(column - 1)).toMatch(
        new RegExp(`^['\`]?(?:${WORKSPACE_ROLE_READERS.join('|')})\\b`),
      );
      expect(fire.message).toContain('can(readWorkspaceCapabilities(entry.capabilities), action)');
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(`${README}#${RULE}`);
    }
  });

  test('rule is registered and enabled at error in oxlint.config.ts', async () => {
    expect(await readRegisteredRuleNames(ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(ROOT)).toContain(`ok/${RULE}`);
  });

  test('its scope is app, desktop and plugin production source, less the modules that read your own workspace role for a label or a notice', () => {
    expect(WORKSPACE_ROLE_READING_MODULES).toEqual([
      'packages/app/src/settings/sections/AccountWorkspacesSection.tsx',
    ]);
    for (const path of [
      'packages/app/src/cloud-web/SettingsStorage.tsx',
      'packages/app/src/lib/cloud-brain-catalog.ts',
      'packages/app/src/lib/data/settings-write.ts',
      'packages/app/src/settings/sections/WorkspaceBillingSection.tsx',
      'packages/app/src/settings/sections/WorkspaceMembersSection.tsx',
      'packages/app/src/a-folder-added-later/gate.ts',
      'packages/desktop/src/main/cloud/convert/account.ts',
      'packages/desktop/src/renderer/role.tsx',
      'packages/plugin/src/role.ts',
      FIXTURE,
    ])
      expect(isInScope(RULE, path), path).toBe(true);
    for (const path of [
      ...WORKSPACE_ROLE_READING_MODULES,
      'packages/app/src/cloud-web/SettingsStorage.browser.test.tsx',
      'packages/app/src/lib/data/settings-api.test-helper.ts',
      'packages/app/src/settings/kit/settings-list-row.stories.tsx',
      'packages/core/src/public-api/workspace-member-decisions.ts',
      ...TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `packages/app/src/lib/role${suffix}`),
    ])
      expect(isInScope(RULE, path), path).toBe(false);
  });

  test('each module the scope leaves out still reads a workspace role, so the list holds no stale entry', () => {
    for (const module of WORKSPACE_ROLE_READING_MODULES) {
      const source = readFileSync(join(ROOT, module), 'utf8');
      expect(
        WORKSPACE_ROLE_READERS.some((name) => source.includes(name)),
        module,
      ).toBe(true);
    }
  });

  test('the README documents the rule at the anchor its message links to', () => {
    const prose = readFileSync(join(ROOT, README), 'utf8');
    expect(prose).toContain(`### \`${RULE}\``);
    expect(prose).toContain(`rules/${RULE}.mjs`);
    expect(prose).toContain(`tests/${RULE}.uncached.test.mjs`);
  });
});

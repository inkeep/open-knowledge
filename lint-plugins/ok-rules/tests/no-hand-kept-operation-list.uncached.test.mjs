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
import { apiCatalog } from '../api-catalog.mjs';
import { RULE_NAME } from '../rules/no-hand-kept-operation-list.mjs';
import { isInScope } from '../scope.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = RULE_NAME;
const CODE = `ok(${RULE})`;
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const README = 'lint-plugins/ok-rules/README.md';

function fixtureLines() {
  return readFileSync(join(ROOT, FIXTURE), 'utf8').split('\n');
}

function markedLines(lines, marker) {
  return lines.flatMap((line, index) => (line.includes(`// ${marker} `) ? [index + 1] : []));
}

describe(`${RULE} oxlint rule`, () => {
  test('fires once on each of its 7 positive lines, at the list, and on none of its 9 negatives', () => {
    const lines = fixtureLines();
    const positives = markedLines(lines, 'p');
    expect(positives).toHaveLength(7);
    expect(markedLines(lines, 'n')).toHaveLength(9);
    const fires = lintOkRulesFixture(FIXTURE).filter((fire) => fire.code === CODE);
    expect(fires.map((fire) => Number(fire.position.split(':')[0]))).toEqual(positives);
    for (const fire of fires) {
      const [line, column] = fire.position.split(':').map(Number);
      expect(lines[line - 1].slice(column - 1)).toMatch(/^(?:\[|\{|switch\b)/);
      expect(fire.message).toContain('Hand-kept operation list');
      expect(fire.message).toContain('getPublicApiMeta');
      expect(fire.message).toContain('listPublicApiProcedures');
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(`${README}#${RULE}`);
    }
  });

  test('reads every operationId the published documents define, and the fixture names real ones', () => {
    const { operationIds } = apiCatalog();
    expect(operationIds.size).toBeGreaterThan(200);
    for (const id of [
      'me_get',
      'workspaces_list',
      'brains_get',
      'brains_documents_get',
      'local_clientLogs_submit',
      'local_agents_handOff',
    ])
      expect(operationIds.has(id), id).toBe(true);
    for (const id of ['brains_fake_list', 'me_unknown_get', 'not_an_operation'])
      expect(operationIds.has(id), id).toBe(false);
  });

  test('rule is registered and enabled at error in oxlint.config.ts', async () => {
    expect(await readRegisteredRuleNames(ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(ROOT)).toContain(`ok/${RULE}`);
  });

  test('its scope is package source outside the contracts, scripts and tests', () => {
    for (const path of [
      'packages/server/src/local-server-api.ts',
      'packages/app/src/lib/cloud-startup.ts',
      'packages/cli/src/background-host/notifications/poll.ts',
      'packages/node-sqlite-host/src/brain-open-gate.ts',
      'packages/desktop/src/main/cloud/account.tsx',
      'packages/daemon/src/sync.mjs',
      FIXTURE,
    ])
      expect(isInScope(RULE, path), path).toBe(true);
    for (const path of [
      'packages/core/src/public-api/contract.ts',
      'packages/core/src/public-api/brain-content-schemas.ts',
      'packages/core/src/local-api/agents.ts',
      'packages/server/scripts/cloud-tool-contract.ts',
      'packages/app/tests/foundation/fixtures/public-api-answered.fixture.ts',
      'packages/app/test-support/api.ts',
      'packages/cli/src/background-host/testing/contending-host.test-helper.mjs',
      'packages/server/src/operations.test.mjs',
      ...TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `packages/server/src/operations${suffix}`),
    ])
      expect(isInScope(RULE, path), path).toBe(false);
  });

  test('the README documents the rule at the anchor its message links to', () => {
    const prose = readFileSync(join(ROOT, README), 'utf8');
    expect(prose).toContain(`### \`${RULE}\``);
    expect(prose).toContain(`rules/${RULE}.mjs`);
    expect(prose).toContain(`tests/${RULE}.uncached.test.mjs`);
  });
});

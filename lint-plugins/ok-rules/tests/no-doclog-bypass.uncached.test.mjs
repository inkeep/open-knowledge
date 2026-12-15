import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  lintOkRulesFixture,
  readEnabledRuleIds,
  readRegisteredRuleNames,
  readRuleScope,
} from '../../../test-support/read-ok-rules-config.test-helper.ts';
import { isInScope } from '../scope.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = 'no-doclog-bypass';
const CODE = `ok(${RULE})`;
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const README = 'lint-plugins/ok-rules/README.md';
const DOCS = `${README}#${RULE}`;
const BRANCHES = [
  ['insert', 'Direct insert into the update log or keyframes outside DocLog'],
  ['head', 'Document head read from doc_updates outside DocLog'],
  ['primitive', 'Log insert primitive imported outside DocLog'],
];

const DOCLOG_MODULE = [
  'packages/sqlite-storage/src/doclog/**',
  'packages/sqlite-storage/src/persistence/payloads.ts',
];
const MIGRATION_BUNDLES = [
  'packages/sqlite-storage/src/db/migrations.generated.ts',
  'packages/sqlite-storage/src/db/migrations-checkpoint.generated.ts',
];
const LOG_SEEDING_HELPERS = [
  'packages/sqlite-storage/src/db/doc-log-state-scenario.test-helper.ts',
  'packages/sqlite-storage/src/db/old-who-columns-scenario.test-helper.ts',
  'packages/sqlite-storage/src/namespace/content-modified-scenario.test-helper.ts',
];
const TEST_FILES = ['**/*.test.ts', '**/*.test.tsx', '**/*.test.mts'];

function branchOf(message) {
  return BRANCHES.find(([, marker]) => message.includes(marker))?.[0] ?? 'unknown';
}

function fires() {
  return lintOkRulesFixture(FIXTURE).filter((d) => d.code === CODE);
}

describe(`${RULE} oxlint rule`, () => {
  test('fires at exactly its 18 positive cases, each on its branch, by its own code', () => {
    const found = fires();
    expect(found.map((fire) => `${fire.position} ${branchOf(fire.message)}`)).toEqual([
      '9:3 primitive',
      '10:3 primitive',
      '13:10 primitive',
      '38:14 insert',
      '40:14 insert',
      '42:14 insert',
      '44:14 insert',
      '46:14 head',
      '48:14 head',
      '50:14 head',
      '52:17 head',
      '54:14 insert',
      '56:15 insert',
      '58:15 head',
      '60:15 head',
      '62:15 head',
      '64:18 head',
      '66:15 head',
    ]);
    for (const fire of found) {
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(DOCS);
    }
  });

  test('each remedy names the DocLog entry points that replace the bypass', () => {
    for (const fire of fires()) {
      const branch = branchOf(fire.message);
      if (branch === 'head') expect(fire.message).toContain('readLogHead or storedLogHeadSql');
      else expect(fire.message).toContain('appendLogUpdate, appendLogUpdates, appendLogRowAtSeq');
    }
  });

  test('every literal fire lands on a labelled positive case and none on the negatives', () => {
    const source = readFileSync(join(REPO_ROOT, FIXTURE), 'utf8').split('\n');
    const literal = fires().filter((fire) => branchOf(fire.message) !== 'primitive');
    expect(literal.length).toBe(15);
    for (const fire of literal) {
      const line = Number(fire.position.split(':')[0]);
      expect(source[line - 1]).toMatch(/^ {2}const p\d+ = /);
      expect(source[line - 2]).toMatch(/^ {2}\/\/ P\d+: /);
    }
  });

  test('rule is registered and switched on as an error', async () => {
    expect(await readRegisteredRuleNames(REPO_ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(REPO_ROOT)).toContain(`ok/${RULE}`);
  });

  test('its allowlist names only the DocLog module, the generated migration modules and the named log-seeding helpers', () => {
    const exclusions = readRuleScope(REPO_ROOT, RULE)
      .filter((glob) => glob.startsWith('!'))
      .map((glob) => glob.slice(1));
    expect(exclusions).toEqual([
      ...DOCLOG_MODULE,
      ...MIGRATION_BUNDLES,
      ...LOG_SEEDING_HELPERS,
      ...TEST_FILES,
    ]);
    for (const path of [...DOCLOG_MODULE.slice(1), ...MIGRATION_BUNDLES, ...LOG_SEEDING_HELPERS]) {
      expect(existsSync(join(REPO_ROOT, path)), path).toBe(true);
    }
  });

  test('its scope covers TypeScript outside DocLog, including scripts and unnamed helpers', () => {
    expect(readRuleScope(REPO_ROOT, RULE)).toContain(FIXTURE);
    for (const path of [
      'packages/sqlite-storage/src/history/history-store.ts',
      'packages/sqlite-storage/src/persistence/append.ts',
      'packages/sqlite-storage/src/persistence/keyframe.ts',
      'packages/sqlite-storage/src/persistence/replay.ts',
      'packages/sqlite-storage/src/brain-import/apply.ts',
      'packages/sqlite-storage/src/registry/registry.ts',
      'packages/local-brain/src/import.ts',
      'packages/node-sqlite-host/src/named-brain.ts',
      'packages/app/tests/integration/test-harness.ts',
    ]) {
      expect(isInScope(RULE, path), path).toBe(true);
    }
  });

  test('DocLog, the generated migration modules, the named helpers and test files are out of scope', () => {
    for (const path of [
      'packages/sqlite-storage/src/doclog/append.ts',
      'packages/sqlite-storage/src/doclog/log-state.ts',
      'packages/sqlite-storage/src/doclog/log-heads.test-helper.ts',
      'packages/sqlite-storage/src/persistence/payloads.ts',
      ...MIGRATION_BUNDLES,
      ...LOG_SEEDING_HELPERS,
      'packages/app/src/components/TimelinePanel.dom.test.tsx',
    ]) {
      expect(isInScope(RULE, path), path).toBe(false);
    }
  });

  test('the README carries a heading for the rule, and the rule module exists', () => {
    const readme = readFileSync(join(REPO_ROOT, README), 'utf8');
    expect(readme).toContain(`### \`${RULE}\``);
    expect(existsSync(join(REPO_ROOT, `lint-plugins/ok-rules/rules/${RULE}.mjs`))).toBe(true);
  });
});

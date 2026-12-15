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
import { DELETED_NAMES } from '../rules/no-document-name-guess.mjs';
import { isInScope } from '../scope.mjs';
import { EXEMPT_SITES, PACKAGE_DIRS } from './no-document-name-guess.reads.mjs';
import { suppressionCensus } from './suppression-census.test-helper.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = 'no-document-name-guess';
const CODE = `ok(${RULE})`;
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const README = 'lint-plugins/ok-rules/README.md';
const DOCS = `${README}#${RULE}`;
const { scopedSources, ruleDirectives, unusedDirectives } = suppressionCensus({
  repoRoot: REPO_ROOT,
  rule: RULE,
  linted: /\.(?:ts|tsx|mts|cts|mjs)$/,
});
const TEST_FILES = [
  '**/*.test.ts',
  '**/*.test.tsx',
  '**/*.test.mts',
  '**/*.test.cts',
  '**/*.test.mjs',
  '**/*.test-helper.ts',
  '**/*.test-helper.tsx',
  '**/*.test-helper.mts',
  '**/*.test-helper.cts',
  '**/*.test-helper.mjs',
  '**/*.e2e.ts',
  '**/*.type-tests.ts',
  '**/tests/**',
  '**/test-support/**',
];

function fires() {
  return lintOkRulesFixture(FIXTURE).filter((d) => d.code === CODE);
}

describe(`${RULE} oxlint rule`, () => {
  test('fires at exactly its 11 positive cases, by its own code, and on no negative case', () => {
    const found = fires();
    expect(found.map((fire) => fire.position)).toEqual([
      '21:13',
      '23:14',
      '25:13',
      '27:5',
      '29:5',
      '31:5',
      '33:5',
      '35:5',
      '37:5',
      '42:50',
      '47:51',
    ]);
    expect(found.map((fire) => fire.message.split('.')[0])).toEqual([
      '`stripDocExtension` is a name the full-path change deleted',
      '`idForName` is a name the full-path change deleted',
      '`DocName` is a name the full-path change deleted',
      'Strips `',
      'Strips `',
      'Strips `',
      'Supplies a default `',
      'Supplies a default `',
      'Supplies a default `',
      'Supplies a default `',
      'Supplies a default `',
    ]);
    for (const fire of found) {
      expect(fire.message).toContain('full path with its extension');
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(DOCS);
    }
  });

  test('every fire lands on the line under a labelled positive case', () => {
    const source = readFileSync(join(REPO_ROOT, FIXTURE), 'utf8').split('\n');
    const found = fires();
    expect(found.length).toBe(11);
    for (const fire of found) {
      const line = Number(fire.position.split(':')[0]);
      expect(source[line - 2]).toMatch(/^ *\/\/ P\d+: /);
    }
  });

  test('bans every name the full-path change deleted, and no other', () => {
    expect([...DELETED_NAMES].sort()).toEqual([
      'DocName',
      'canonicalDocName',
      'docNameToMarkdownPath',
      'docNameToRelativePath',
      'documentPathCandidates',
      'filePathToDocName',
      'idForName',
      'linkedDocumentPaths',
      'listedDocumentName',
      'listedDocumentNamer',
      'nameForId',
      'pagePathsOfName',
      'readByDocName',
      'readFirstDocument',
      'readFirstDocumentPath',
      'resolveSkillMarkdownPath',
      'serverDocName',
      'stripDocExtension',
    ]);
  });

  test('rule is registered and switched on as an error', async () => {
    expect(await readRegisteredRuleNames(REPO_ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(REPO_ROOT)).toContain(`ok/${RULE}`);
  });

  test('its scope leaves out only test files', () => {
    const scope = readRuleScope(REPO_ROOT, RULE);
    expect(scope).toContain(FIXTURE);
    const exclusions = scope.filter((glob) => glob.startsWith('!')).map((glob) => glob.slice(1));
    expect(exclusions).toEqual(TEST_FILES);
  });

  test('its scope covers production source in every package that names documents', () => {
    for (const path of [
      'packages/core/src/document-path.ts',
      'packages/server/src/brain-pages/move.ts',
      'packages/sqlite-storage/src/comments-service.ts',
      ...PACKAGE_DIRS.map((name) => `packages/${name}/src/worker/document-locator.ts`),
      'packages/local-brain/src/inventory.ts',
      'packages/daemon/src/sync-coordinator.ts',
      'packages/desktop/src/main/landing/app-links.ts',
      'packages/app/src/components/SkillFileCreateDialog.tsx',
      'packages/cli/src/commands/migrate/notion/link-targets.ts',
    ]) {
      expect(isInScope(RULE, path), path).toBe(true);
    }
  });

  test('test files are out of scope', () => {
    for (const path of [
      'packages/core/src/document-path.test.ts',
      'packages/daemon/src/asset-fake-cloud.test-helper.ts',
      'packages/app/src/editor/extensions/single-file-link-clicks.browser.test.tsx',
      'packages/app/tests/integration/symlink-alias.test.ts',
      'packages/app/tests/stress/mdx-page-naming.e2e.ts',
    ]) {
      expect(isInScope(RULE, path), path).toBe(false);
    }
  });

  test('every directive that suppresses the rule, named or blanket, is a next-line exemption with a reason, at a listed site', () => {
    const sources = scopedSources();
    expect(sources.length).toBeGreaterThan(1000);
    for (const path of Object.keys(EXEMPT_SITES)) expect(sources, path).toContain(path);
    const directives = ruleDirectives(sources);
    expect(directives.filter(({ sanctioned }) => !sanctioned)).toEqual([]);
    const counts = {};
    for (const { path } of directives) counts[path] = (counts[path] ?? 0) + 1;
    expect(counts).toEqual(EXEMPT_SITES);
  });

  test('every exemption suppresses a fire of the rule, so an unused one fails', () => {
    const files = Object.keys(EXEMPT_SITES).sort();
    expect(unusedDirectives(files)).toEqual([]);
  });

  test('the README carries a heading for the rule, and the rule module exists', () => {
    const readme = readFileSync(join(REPO_ROOT, README), 'utf8');
    expect(readme).toContain(`### \`${RULE}\``);
    expect(existsSync(join(REPO_ROOT, `lint-plugins/ok-rules/rules/${RULE}.mjs`))).toBe(true);
  });
});

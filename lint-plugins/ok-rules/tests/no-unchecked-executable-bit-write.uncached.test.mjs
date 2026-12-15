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
import { SANCTIONED_WRITERS } from './no-unchecked-executable-bit-write.reads.mjs';
import { suppressionCensus } from './suppression-census.test-helper.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = 'no-unchecked-executable-bit-write';
const CODE = `ok(${RULE})`;
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const README = 'lint-plugins/ok-rules/README.md';
const DOCS = `${README}#${RULE}`;
const { directivesIn, scopedSources, ruleDirectives, unusedDirectives } = suppressionCensus({
  repoRoot: REPO_ROOT,
  rule: RULE,
  linted: /\.(?:ts|tsx|mts|cts)$/,
});
const BRANCHES = [
  ['column', 'Executable bit written outside its writers'],
  ['writer', 'Executable bit writer called outside the identity-checked writers'],
  ['identity', 'Bound folder identity minted outside the folder sync check'],
  ['alias', 'Executable bit writer held as a value'],
];

const SANCTIONED_SITES = 24;
const TEST_FILES = [
  '**/*.test.ts',
  '**/*.test.tsx',
  '**/*.test.mts',
  '**/*.test-helper.ts',
  '**/*.e2e.ts',
];

const DIRECTIVE_FORMS = [
  [
    'a sanctioned writer site',
    'sanctioned',
    `// oxlint-disable-next-line ok/${RULE} -- the bit comes from the replaced file`,
  ],
  ['a reasonless directive naming the rule', 'counted', `// oxlint-disable-next-line ok/${RULE}`],
  ['a bare next-line directive', 'counted', '// oxlint-disable-next-line'],
  [
    'a bare next-line directive with a reason',
    'counted',
    '// oxlint-disable-next-line -- whatever the next line does, it is fine',
  ],
  ['a two-line block directive', 'counted', `/* oxlint-disable-next-line\n   ok/${RULE} */`],
  ['a file-level block directive', 'counted', '/* oxlint-disable */'],
  [
    'a same-line directive',
    'counted',
    `run(); // oxlint-disable-line ok/${RULE} -- the bit comes from the replaced file`,
  ],
  [
    'an eslint-style directive',
    'counted',
    `// eslint-disable-next-line ok/${RULE} -- the bit comes from the replaced file`,
  ],
  [
    'a directive naming another rule',
    'ignored',
    '// oxlint-disable-next-line ok/no-raw-error-toast -- a toast that is not raw',
  ],
  [
    'a directive naming a rule whose name extends this one',
    'ignored',
    `// oxlint-disable-next-line ok/${RULE}-v2 -- a different rule`,
  ],
  ['prose that mentions a directive', 'ignored', '// see the oxlint-disable-next-line convention'],
  ['a blanket enable', 'ignored', '/* oxlint-enable */'],
];

function branchOf(message) {
  return BRANCHES.find(([, marker]) => message.includes(marker))?.[0] ?? 'unknown';
}

function fires() {
  return lintOkRulesFixture(FIXTURE).filter((d) => d.code === CODE);
}

describe(`${RULE} oxlint rule`, () => {
  test('fires at exactly its 53 positive cases, each on its branch, by its own code', () => {
    const found = fires();
    expect(found.map((fire) => `${fire.position} ${branchOf(fire.message)}`)).toEqual([
      '53:14 column',
      '55:14 column',
      '57:14 column',
      '59:14 column',
      '61:14 column',
      '63:14 column',
      '65:14 column',
      '67:14 writer',
      '69:14 writer',
      '75:3 writer',
      '77:3 writer',
      '79:3 writer',
      '83:42 identity',
      '85:15 identity',
      '91:15 column',
      '93:15 column',
      '95:15 column',
      '97:15 column',
      '102:15 column',
      '170:15 identity',
      '172:3 writer',
      '177:10 identity',
      '198:15 identity',
      '200:15 identity',
      '202:15 identity',
      '204:15 identity',
      '206:11 identity',
      '209:15 identity',
      '214:10 identity',
      '237:15 identity',
      '239:15 identity',
      '241:15 identity',
      '243:15 identity',
      '245:15 identity',
      '250:31 identity',
      '255:31 identity',
      '308:15 identity',
      '310:15 identity',
      '312:15 identity',
      '314:15 identity',
      '316:15 identity',
      '318:15 identity',
      '320:30 identity',
      '323:30 identity',
      '331:15 identity',
      '356:10 alias',
      '361:3 writer',
      '363:15 alias',
      '365:11 alias',
      '367:15 alias',
      '369:15 alias',
      '377:3 writer',
      '387:15 alias',
    ]);
    for (const fire of found) {
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(DOCS);
    }
  });

  test('each remedy names the identity-checked route that replaces the write', () => {
    for (const fire of fires()) {
      const branch = branchOf(fire.message);
      if (branch === 'column') expect(fire.message).toContain('sqlSetDocExecutable');
      else if (branch === 'writer' || branch === 'alias')
        expect(fire.message).toContain('document_mode folder sync operation');
      else expect(fire.message).toContain('boundFolderIdentityOf(admission, headers, credential)');
    }
  });

  test('every fire lands on a labelled positive case and none on the negatives', () => {
    const source = readFileSync(join(REPO_ROOT, FIXTURE), 'utf8').split('\n');
    const found = fires();
    expect(found.length).toBe(53);
    for (const fire of found) {
      const line = Number(fire.position.split(':')[0]);
      const above = source[line - 2];
      const label = /^ *\/\/ biome-ignore /.test(above) ? source[line - 3] : above;
      expect(label).toMatch(/^ *\/\/ P\d+: /);
    }
  });

  test('rule is registered and switched on as an error', async () => {
    expect(await readRegisteredRuleNames(REPO_ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(REPO_ROOT)).toContain(`ok/${RULE}`);
  });

  test('its scope excludes only test files, so a new write in a writer file is linted too', () => {
    const exclusions = readRuleScope(REPO_ROOT, RULE)
      .filter((glob) => glob.startsWith('!'))
      .map((glob) => glob.slice(1));
    expect(exclusions).toEqual(TEST_FILES);
    for (const path of SANCTIONED_WRITERS) {
      expect(existsSync(join(REPO_ROOT, path)), path).toBe(true);
      expect(isInScope(RULE, path), path).toBe(true);
    }
  });

  test.each(DIRECTIVE_FORMS)('the census reads %s as %s', (_form, verdict, text) => {
    const found = directivesIn(text);
    if (verdict === 'ignored') expect(found).toEqual([]);
    else
      expect(found.map(({ sanctioned }) => (sanctioned ? 'sanctioned' : 'counted'))).toEqual([
        verdict,
      ]);
  });

  test('the suppression census keeps production writers and excludes generator output ignored by oxlint', () => {
    const sources = scopedSources();
    for (const path of SANCTIONED_WRITERS) expect(sources, path).toContain(path);
    expect(sources).not.toContain('packages/native-config/index.d.ts');
  });

  test('every directive that suppresses the rule, named or blanket, in any comment form and in any file it lints, is a sanctioned writer site with a reason', () => {
    const sources = scopedSources();
    for (const path of SANCTIONED_WRITERS) expect(sources, path).toContain(path);
    const directives = ruleDirectives(sources);
    expect(directives.filter(({ sanctioned }) => !sanctioned)).toEqual([]);
    expect(directives.length).toBe(SANCTIONED_SITES);
    expect([...new Set(directives.map(({ path }) => path))].sort()).toEqual(
      [...SANCTIONED_WRITERS].sort(),
    );
  });

  test('every sanctioned directive suppresses a fire of the rule, so an unused one fails', () => {
    const files = [...new Set(ruleDirectives(scopedSources()).map(({ path }) => path))].sort();
    expect(files.length).toBeGreaterThan(0);
    expect(unusedDirectives(files)).toEqual([]);
  });

  test('its scope covers production TypeScript outside the writers in every package', () => {
    expect(readRuleScope(REPO_ROOT, RULE)).toContain(FIXTURE);
    for (const path of [
      'packages/server/src/brain-http.ts',
      'packages/server/src/bash/crdt-fs.ts',
      'packages/server/src/mcp/brain/tools/upload.ts',
      'packages/sqlite-storage/src/registry/uploads/upload-records.ts',
      'packages/sqlite-storage/src/db/migrations.generated.ts',
      'packages/daemon/src/asset-lane.ts',
      'packages/local-brain/src/asset-lane.ts',
      'packages/desktop/src/main/cloud/asset-write.ts',
      'packages/cli/src/commands/start.ts',
    ]) {
      expect(isInScope(RULE, path), path).toBe(true);
    }
  });

  test('test files are out of scope', () => {
    for (const path of [
      'packages/app/src/components/AssetPreview.stored-text.dom.test.tsx',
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

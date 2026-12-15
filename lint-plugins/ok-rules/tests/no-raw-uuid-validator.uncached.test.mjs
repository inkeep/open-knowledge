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
import { UUID_METHODS } from '../rules/no-raw-uuid-validator.mjs';
import { isInScope } from '../scope.mjs';
import { EXEMPT_SITES } from './no-raw-uuid-validator.reads.mjs';
import { suppressionCensus } from './suppression-census.test-helper.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = 'no-raw-uuid-validator';
const CODE = `ok(${RULE})`;
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const README = 'lint-plugins/ok-rules/README.md';
const DOCS = `${README}#${RULE}`;
const { directivesIn, scopedSources, ruleDirectives, unusedDirectives } = suppressionCensus({
  repoRoot: REPO_ROOT,
  rule: RULE,
  linted: /\.(?:ts|tsx|mts|cts|mjs)$/,
});
const ID_MODULE = [
  'packages/core/src/resource-id-format.ts',
  'packages/core/src/resource-id-suffix.ts',
  'packages/core/src/resource-ids.ts',
];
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

const DIRECTIVE_FORMS = [
  [
    'a next-line directive with a reason',
    'sanctioned',
    `// oxlint-disable-next-line ok/${RULE} -- a lease token compared and never looked up`,
  ],
  [
    'a next-line directive the formatter put after a conditional operator',
    'sanctioned',
    `  ? // oxlint-disable-next-line ok/${RULE} -- a lease token compared and never looked up`,
  ],
  ['a reasonless directive naming the rule', 'counted', `// oxlint-disable-next-line ok/${RULE}`],
  [
    'a directive whose reason is too short to say why',
    'counted',
    `// oxlint-disable-next-line ok/${RULE} -- a token`,
  ],
  ['a bare next-line directive', 'counted', '// oxlint-disable-next-line'],
  ['a file-level block directive', 'counted', '/* oxlint-disable */'],
  [
    'a same-line directive',
    'counted',
    `const id = z.uuid(); // oxlint-disable-line ok/${RULE} -- a lease token compared and never looked up`,
  ],
  [
    'an eslint-style directive',
    'counted',
    `// eslint-disable-next-line ok/${RULE} -- a lease token compared and never looked up`,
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
];

function fires() {
  return lintOkRulesFixture(FIXTURE).filter((d) => d.code === CODE);
}

describe(`${RULE} oxlint rule`, () => {
  test('fires at exactly its 15 positive cases, by its own code, and on no negative case', () => {
    const found = fires();
    expect(found.map((fire) => fire.position)).toEqual([
      '29:5',
      '31:5',
      '33:5',
      '35:5',
      '37:5',
      '39:5',
      '41:5',
      '43:5',
      '45:5',
      '47:5',
      '49:5',
      '51:16',
      '53:16',
      '55:23',
      '57:7',
    ]);
    for (const fire of found) {
      expect(fire.message).toContain('Raw UUID validator outside the id module');
      expect(fire.message).toContain('ResourceIdSchemas[kind]');
      expect(fire.message).toContain(`oxlint-disable-next-line ok/${RULE} --`);
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(DOCS);
    }
  });

  test('every fire lands on the line under a labelled positive case', () => {
    const source = readFileSync(join(REPO_ROOT, FIXTURE), 'utf8').split('\n');
    const found = fires();
    expect(found.length).toBe(15);
    for (const fire of found) {
      const line = Number(fire.position.split(':')[0]);
      expect(source[line - 2]).toMatch(/^ *\/\/ P\d+: /);
    }
  });

  test('flags every Zod UUID method and no other', () => {
    expect([...UUID_METHODS].sort()).toEqual(['guid', 'uuid', 'uuidv4', 'uuidv6', 'uuidv7']);
  });

  test('rule is registered and switched on as an error', async () => {
    expect(await readRegisteredRuleNames(REPO_ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(REPO_ROOT)).toContain(`ok/${RULE}`);
  });

  test('its scope leaves out only the id module and test files', () => {
    const scope = readRuleScope(REPO_ROOT, RULE);
    expect(scope).toContain(FIXTURE);
    const exclusions = scope.filter((glob) => glob.startsWith('!')).map((glob) => glob.slice(1));
    expect(exclusions).toEqual([...ID_MODULE, ...TEST_FILES]);
    for (const path of ID_MODULE) expect(existsSync(join(REPO_ROOT, path)), path).toBe(true);
  });

  test('its scope covers production source in every package, scripts and plain JavaScript included', () => {
    for (const path of [
      'packages/core/src/comments/operations.ts',
      'packages/core/src/resource-id-minting.ts',
      'packages/server/src/public-api/documents.ts',
      'packages/sqlite-storage/src/history/version-id.ts',
      'packages/daemon/src/folder-sync-binding.ts',
      'packages/desktop/src/main/cloud/local-render.ts',
      'packages/app/src/comments/v1-client.ts',
    ]) {
      expect(isInScope(RULE, path), path).toBe(true);
    }
  });

  test('test files are out of scope', () => {
    for (const path of [
      'packages/core/src/resource-ids.test.ts',
      'packages/app/src/components/AssetPreview.stored-text.dom.test.tsx',
      'packages/app/tests/integration/test-harness.ts',
      'packages/core/src/resource-ids.type-tests.ts',
      'packages/core/src/resource-ids.test.cts',
      'packages/core/src/resource-ids.test-helper.mts',
      'packages/core/src/resource-ids.test-helper.cts',
    ]) {
      expect(isInScope(RULE, path), path).toBe(false);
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

  test('every directive that suppresses the rule, named or blanket, is a next-line exemption with a reason, at a listed site', () => {
    const sources = scopedSources();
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

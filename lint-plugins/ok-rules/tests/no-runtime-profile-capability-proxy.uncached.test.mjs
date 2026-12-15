import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  lintOkRulesFixture,
  readEnabledRuleIds,
  readRegisteredRuleNames,
  readRuleScope,
} from '../../../test-support/read-ok-rules-config.test-helper.ts';
import { TAG_SURFACE_FILENAME } from '../../no-comments/tag-scope.mjs';
import { rules } from '../index.mjs';
import { RUNTIME_PROFILE_CAPABILITY_ALLOWLIST } from '../runtime-profile-capability-allowlist.mjs';
import { isInScope } from '../scope.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = 'no-runtime-profile-capability-proxy';
const CODE = `ok(${RULE})`;
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const README = 'lint-plugins/ok-rules/README.md';
const ALLOWLIST_MODULE = 'lint-plugins/ok-rules/runtime-profile-capability-allowlist.mjs';
const ALLOWLISTED = Object.keys(RUNTIME_PROFILE_CAPABILITY_ALLOWLIST);
const READER = 'reader';
const COMPARISON = 'comparison';

const REPO_LINT_INPUTS = [
  'oxlint.config.ts',
  'tsconfig.json',
  'no-comments.config.jsonc',
  'PRECEDENTS.md',
  'lint-plugins',
  'test-support/test-only-source-file.mjs',
];
const OPTIONAL_REPO_LINT_INPUTS = [TAG_SURFACE_FILENAME];

function branchOf(message) {
  if (message.startsWith('Runtime profile reader imported')) return READER;
  if (message.startsWith('Runtime profile compared')) return COMPARISON;
  return 'unknown';
}

function copyRepoLintConfig() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-runtime-profile-lint-')));
  const present = OPTIONAL_REPO_LINT_INPUTS.filter((input) => existsSync(join(ROOT, input)));
  for (const input of [...REPO_LINT_INPUTS, ...present]) {
    mkdirSync(dirname(join(root, input)), { recursive: true });
    cpSync(join(ROOT, input), join(root, input), { recursive: true });
  }
  symlinkSync(join(ROOT, 'node_modules'), join(root, 'node_modules'), 'dir');
  return root;
}

function plant(root, path, source) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), source);
}

function filesThisRuleFires(root, files) {
  const result = spawnSync(join(ROOT, 'node_modules/.bin/oxlint'), ['-f', 'json', ...files], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  expect(result.error).toBeUndefined();
  const output = JSON.parse(result.stdout);
  expect(output.number_of_files).toBe(files.length);
  return [
    ...new Set(
      output.diagnostics
        .filter((diagnostic) => diagnostic.code === CODE)
        .map((diagnostic) => diagnostic.filename),
    ),
  ].sort();
}

describe(`${RULE} oxlint rule`, () => {
  test('fires at its 19 positive forms, 11 reader imports and 8 comparisons, each on its branch, and on no negative', () => {
    const fires = lintOkRulesFixture(FIXTURE).filter((fire) => fire.code === CODE);
    expect(fires.map((fire) => `${fire.position} ${branchOf(fire.message)}`)).toEqual([
      `3:10 ${READER}`,
      `4:37 ${READER}`,
      `5:8 ${READER}`,
      `6:10 ${READER}`,
      `7:1 ${READER}`,
      `8:21 ${READER}`,
      `15:21 ${COMPARISON}`,
      `16:18 ${COMPARISON}`,
      `18:18 ${COMPARISON}`,
      `19:21 ${COMPARISON}`,
      `20:9 ${COMPARISON}`,
      `24:3 ${COMPARISON}`,
      `39:10 ${READER}`,
      `40:10 ${READER}`,
      `41:10 ${READER}`,
      `42:19 ${COMPARISON}`,
      `44:3 ${COMPARISON}`,
      `56:8 ${READER}`,
      `57:8 ${READER}`,
    ]);
    for (const fire of fires) {
      expect(fire.message).toContain(ALLOWLIST_MODULE);
      expect(fire.message).toContain('brain-capabilities.ts');
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(`${README}#${RULE}`);
    }
  });

  test('rule is registered and enabled at error in oxlint.config.ts', async () => {
    expect(await readRegisteredRuleNames(ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(ROOT)).toContain(`ok/${RULE}`);
  });

  test('its scope is app and Desktop production source minus test-only files and exactly the allowlist', () => {
    expect(readRuleScope(ROOT, RULE)).toEqual([
      'packages/app/src/**/*.ts',
      'packages/app/src/**/*.tsx',
      'packages/desktop/src/**/*.ts',
      'packages/desktop/src/**/*.tsx',
      '!**/*.test.ts',
      '!**/*.test.tsx',
      '!**/*.test-helper.ts',
      '!**/*.test-helper.tsx',
      '!**/*.type-tests.ts',
      '!**/*.type-tests.tsx',
      '!**/*.e2e.ts',
      ...ALLOWLISTED.map((path) => `!${path}`),
      FIXTURE,
    ]);
    for (const path of [
      'packages/app/src/a-feature-added-later/use-thing.ts',
      'packages/app/src/lib/brain-capabilities.ts',
      'packages/desktop/src/main/index.ts',
    ]) {
      expect(isInScope(RULE, path), path).toBe(true);
    }
    for (const path of [
      ...ALLOWLISTED,
      'packages/app/src/lib/runtime-profile.test.ts',
      'packages/app/src/components/DocPanel.dom.test.tsx',
      'packages/server/src/http/config-api-node.ts',
    ]) {
      expect(isInScope(RULE, path), path).toBe(false);
    }
  });

  test('every allowlist entry names an existing file and carries a reason', () => {
    expect(ALLOWLISTED.length).toBeGreaterThan(0);
    expect(ALLOWLISTED).toEqual([...ALLOWLISTED].sort());
    for (const [path, reason] of Object.entries(RUNTIME_PROFILE_CAPABILITY_ALLOWLIST)) {
      expect(existsSync(join(ROOT, path)), path).toBe(true);
      expect(typeof reason, path).toBe('string');
      expect(reason.trim().length, path).toBeGreaterThan(20);
    }
  });

  test('the registered scoped wrapper visits a new file and skips an allowlisted one', () => {
    const rule = rules[RULE];
    const visitorsFor = (path) =>
      Object.keys(
        rule.create({
          physicalFilename: join(ROOT, path),
          filename: join(ROOT, path),
          report() {},
        }),
      );
    expect(visitorsFor('packages/app/src/a-feature-added-later/use-thing.ts')).toContain(
      'ImportDeclaration',
    );
    expect(visitorsFor(ALLOWLISTED[0])).toEqual([]);
  });

  test('a copy of the repository lint configuration fails a new file, passes the allowlist, and every allowlisted file still branches on the profile', () => {
    const root = copyRepoLintConfig();
    const planted = 'packages/app/src/a-feature-added-later/use-thing.ts';
    try {
      plant(
        root,
        planted,
        "import { hasBrainRuntime } from '@/lib/runtime-profile';\nexport const thing = hasBrainRuntime();\n",
      );
      for (const path of ALLOWLISTED) plant(root, path, readFileSync(join(ROOT, path), 'utf8'));
      expect(filesThisRuleFires(root, [planted, ...ALLOWLISTED])).toEqual([planted]);
      writeFileSync(
        join(root, ALLOWLIST_MODULE),
        'export const RUNTIME_PROFILE_CAPABILITY_ALLOWLIST = {};\n',
      );
      expect(filesThisRuleFires(root, ALLOWLISTED)).toEqual([...ALLOWLISTED].sort());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('the README documents the rule at the anchor its message links to', () => {
    const prose = readFileSync(join(ROOT, README), 'utf8');
    expect(prose).toContain(`### \`${RULE}\``);
    expect(prose).toContain(`rules/${RULE}.mjs`);
    expect(prose).toContain(`tests/${RULE}.uncached.test.mjs`);
    expect(prose).toContain('runtime-profile-capability-allowlist.mjs');
  });
});

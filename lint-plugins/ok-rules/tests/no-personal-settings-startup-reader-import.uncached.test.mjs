import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, test } from 'vitest';
import {
  lintOkRulesFixture,
  readEnabledRuleIds,
  readRegisteredRuleNames,
  readRuleScope,
} from '../../../test-support/read-ok-rules-config.test-helper.ts';
import { TEST_ONLY_SOURCE_SUFFIXES } from '../../../test-support/test-only-source-file.mjs';
import { lintAtProductionPaths } from '../../production-path-lint.test-helper.mjs';
import {
  RULE_NAME,
  STARTUP_READER,
  STARTUP_READER_IMPORTERS,
} from '../personal-settings-reader-forms.mjs';
import { isInScope } from '../scope.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = RULE_NAME;
const CODE = `ok(${RULE})`;
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const README = 'lint-plugins/ok-rules/README.md';
const READER_IMPORT =
  "import { readSettingsAtStart } from '@inkeep/openknowledge-core/server';\nexport const used = readSettingsAtStart;\n";

const FORBIDDEN = [
  'packages/desktop/src/main/personal-settings-probe.ts',
  'packages/cli/src/report-language-probe.ts',
  'packages/cli/src/background-host/endpoint/startup-reader-probe.ts',
  'packages/app/src/settings/personal-settings-probe.tsx',
  'packages/server/src/startup-reader-probe.mjs',
];

const DECLARATIONS = [
  'packages/core/src/background-host/personal-settings.ts',
  'packages/core/src/background-host/index.ts',
  'packages/core/src/server.ts',
];

describe(`${RULE} oxlint rule`, () => {
  test('fires at its ten positive access forms and leaves adjacent names and non-access uses alone', () => {
    const fires = lintOkRulesFixture(FIXTURE).filter((fire) => fire.code === CODE);
    expect(fires.map((fire) => fire.position)).toEqual([
      '6:10',
      '7:10',
      '8:10',
      '9:10',
      '10:10',
      '11:41',
      '12:43',
      '13:89',
      '14:44',
      '15:10',
    ]);
    const lines = readFileSync(join(ROOT, FIXTURE), 'utf8').split('\n');
    const positiveLines = lines.flatMap((line, index) => (/\/\/ p /.test(line) ? [index + 1] : []));
    expect(fires.map((fire) => Number(fire.position.split(':')[0]))).toEqual(positiveLines);
    for (const fire of fires) {
      const [line, column] = fire.position.split(':').map(Number);
      expect(lines[line - 1].slice(column - 1)).toMatch(/^['"]?readSettingsAtStart\b/);
      expect(fire.message).toContain('Use the background process');
      expect(fire.message).toContain(`${README}#${RULE}`);
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
    }
  });

  test('is registered and enabled in the production configuration', async () => {
    expect(await readRegisteredRuleNames(ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(ROOT)).toContain(`ok/${RULE}`);
  });

  test('allows exactly the desktop main process and CLI startup settings consumer, beside the definition and re-exports', () => {
    expect(STARTUP_READER_IMPORTERS).toEqual([
      'packages/desktop/src/main/personal-settings.ts',
      'packages/cli/src/settings-at-start.ts',
    ]);
    expect(readRuleScope(ROOT, RULE)).toEqual([
      'packages/*/src/**/*.ts',
      'packages/*/src/**/*.tsx',
      'packages/*/src/**/*.mts',
      'packages/*/src/**/*.cts',
      'packages/*/src/**/*.js',
      'packages/*/src/**/*.jsx',
      'packages/*/src/**/*.mjs',
      'packages/*/src/**/*.cjs',
      '!packages/core/src/background-host/personal-settings.ts',
      '!packages/core/src/background-host/index.ts',
      '!packages/core/src/server.ts',
      '!packages/desktop/src/main/personal-settings.ts',
      '!packages/cli/src/settings-at-start.ts',
      '!**/*.test.ts',
      '!**/*.test.tsx',
      '!**/*.test.mts',
      '!**/*.test.cts',
      '!**/*.test.js',
      '!**/*.test.jsx',
      '!**/*.test.mjs',
      '!**/*.test.cjs',
      '!**/*.test-helper.ts',
      '!**/*.test-helper.tsx',
      '!**/*.test-helper.mts',
      '!**/*.test-helper.cts',
      '!**/*.test-helper.js',
      '!**/*.test-helper.jsx',
      '!**/*.test-helper.mjs',
      '!**/*.test-helper.cjs',
      '!**/*.type-tests.ts',
      '!**/*.type-tests.tsx',
      '!**/*.e2e.ts',
      FIXTURE,
    ]);
    for (const path of FORBIDDEN) expect(isInScope(RULE, path), path).toBe(true);
    for (const path of [
      ...DECLARATIONS,
      ...STARTUP_READER_IMPORTERS,
      ...TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `packages/desktop/src/main/startup${suffix}`),
      ...['js', 'jsx', 'mjs', 'cjs'].flatMap((kind) => [
        `packages/cli/src/startup.test.${kind}`,
        `packages/cli/src/startup.test-helper.${kind}`,
      ]),
    ])
      expect(isInScope(RULE, path), path).toBe(false);
  });

  test('the production lint invocation refuses neighbouring consumers and background code, and permits only the named consumers and declarations', () => {
    const firing = lintAtProductionPaths(
      Object.fromEntries(FORBIDDEN.map((path) => [path, READER_IMPORT])),
    );
    expect(firing.linted).toBe(FORBIDDEN.length);
    expect(firing.status).toBe(1);
    expect(
      firing.fires.map((fire) => `${fire.code} ${fire.file} ${fire.line}:${fire.column}`),
    ).toEqual([...FORBIDDEN].sort().map((path) => `${CODE} ${path} 1:10`));
    const typeOnly = lintAtProductionPaths({
      [FORBIDDEN[0]]:
        "import type { readSettingsAtStart } from '@inkeep/openknowledge-core/server';\nexport type Reader = typeof readSettingsAtStart;\n",
    });
    expect(typeOnly.fires.map((fire) => fire.code)).toEqual([CODE]);
    const quietPaths = [
      ...DECLARATIONS,
      ...STARTUP_READER_IMPORTERS,
      'packages/desktop/src/main/startup.test.ts',
      'packages/cli/src/startup.test-helper.mjs',
    ];
    const quiet = lintAtProductionPaths({
      ...Object.fromEntries(quietPaths.map((path) => [path, READER_IMPORT])),
      'packages/server/src/startup-neighbour.ts':
        "import { readAccountSettingsCopy } from '@inkeep/openknowledge-core/server';\nexport const used = readAccountSettingsCopy;\n",
    });
    expect(quiet.linted).toBe(quietPaths.length + 1);
    expect(quiet.fires).toEqual([]);
    expect(quiet.status).toBe(0);
  });

  test('the guarded reader remains an exported function in the declared module', () => {
    expect(STARTUP_READER).toEqual({
      module: 'packages/core/src/background-host/personal-settings',
      name: 'readSettingsAtStart',
    });
    const module = `${STARTUP_READER.module}.ts`;
    const source = ts.createSourceFile(
      module,
      readFileSync(join(ROOT, module), 'utf8'),
      ts.ScriptTarget.Latest,
    );
    const exports = source.statements.flatMap((statement) => {
      if (!ts.isFunctionDeclaration(statement) || statement.name === undefined) return [];
      if (!statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword))
        return [];
      return [statement.name.text];
    });
    expect(exports).toContain(STARTUP_READER.name);
  });

  test('the README documents the rule at its diagnostic link', () => {
    const prose = readFileSync(join(ROOT, README), 'utf8');
    expect(prose).toContain(`### \`${RULE}\``);
    expect(prose).toContain(`rules/${RULE}.mjs`);
    expect(prose).toContain(`tests/${RULE}.uncached.test.mjs`);
  });
});

import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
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
import { RULE_NAME, STORE_WRITE_CODE } from '../personal-settings-store-forms.mjs';
import { isInScope } from '../scope.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = RULE_NAME;
const CODE = `ok(${RULE})`;
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const README = 'lint-plugins/ok-rules/README.md';
const FIX = "Use the background process's /v1/local/me/settings family";

const FILE_IMPORT =
  "import { thisComputersSettingsFile } from '@inkeep/openknowledge-core/server';\nexport const used = thisComputersSettingsFile;\n";
const storeImport = (specifier) =>
  `import { createThisComputersSettings } from '${specifier}';\nexport const used = createThisComputersSettings;\n`;
const READER_IMPORT =
  "import { readSettingsAtStart } from '@inkeep/openknowledge-core/server';\nexport const used = readSettingsAtStart;\n";

const SOURCE_EXTENSION = /\.(?:[cm]?[jt]sx?)$/;

function isExported(statement) {
  return (
    ts.canHaveModifiers(statement) &&
    (ts.getModifiers(statement) ?? []).some(
      (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
    )
  );
}

function valueExportsOf(file) {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
  const names = new Set();
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
      const clause = statement.exportClause;
      if (clause === undefined || !ts.isNamedExports(clause)) continue;
      for (const element of clause.elements) if (!element.isTypeOnly) names.add(element.name.text);
      continue;
    }
    if (!isExported(statement)) continue;
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations)
        if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
    } else if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) {
      if (statement.name !== undefined) names.add(statement.name.text);
    }
  }
  return names;
}

describe(`${RULE} oxlint rule`, () => {
  test('fires on the name of each of its positive forms, by its own code, and on no negative', () => {
    const fires = lintOkRulesFixture(FIXTURE).filter((fire) => fire.code === CODE);
    expect(fires.map((fire) => fire.position)).toEqual([
      '18:10',
      '19:10',
      '20:10',
      '21:10',
      '22:10',
      '23:10',
      '24:41',
      '25:43',
      '26:93',
      '27:44',
      '56:10',
      '57:10',
      '58:59',
      '59:61',
      '60:102',
      '61:62',
      '70:10',
      '71:10',
      '72:54',
      '73:56',
      '74:97',
      '75:57',
      '84:10',
      '85:10',
      '86:56',
      '87:58',
      '88:99',
      '89:59',
      '98:10',
      '99:10',
      '100:56',
      '101:58',
      '102:99',
      '103:59',
      '112:10',
    ]);
    const lines = readFileSync(join(ROOT, FIXTURE), 'utf8').split('\n');
    const positiveLines = lines.flatMap((line, index) => (/\/\/ p /.test(line) ? [index + 1] : []));
    expect(fires.map((fire) => Number(fire.position.split(':')[0]))).toEqual(positiveLines);
    for (const fire of fires) {
      const [line, column] = fire.position.split(':').map(Number);
      expect(lines[line - 1].slice(column - 1)).toMatch(
        /^['`]?(?:thisComputersSettingsFile|createThisComputersSettings|createDeviceSettings|savedThemesInFolder|saveSavedTheme|updateSavedTheme|deleteSavedTheme)\b/,
      );
      expect(fire.message).toContain(FIX);
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(`${README}#${RULE}`);
    }
  });

  test('rule is registered and enabled at error in oxlint.config.ts', async () => {
    expect(await readRegisteredRuleNames(ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(ROOT)).toContain(`ok/${RULE}`);
  });

  test('its scope is every package’s production source except the background process and the store definitions and re-exports', () => {
    expect(readRuleScope(ROOT, RULE)).toEqual([
      'packages/*/src/**/*.ts',
      'packages/*/src/**/*.tsx',
      'packages/*/src/**/*.mts',
      'packages/*/src/**/*.cts',
      'packages/*/src/**/*.js',
      'packages/*/src/**/*.jsx',
      'packages/*/src/**/*.mjs',
      'packages/*/src/**/*.cjs',
      '!packages/cli/src/background-host/**',
      '!packages/core/src/background-host/personal-settings.ts',
      '!packages/core/src/background-host/index.ts',
      '!packages/core/src/server.ts',
      '!packages/server/src/saved-themes-write.ts',
      '!packages/server/src/saved-themes-answers.ts',
      '!packages/server/src/index.ts',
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
    for (const path of [
      'packages/desktop/src/main/index.ts',
      'packages/desktop/src/main/a-folder-added-later/module.ts',
      'packages/cli/src/commands/settings.ts',
      'packages/server/src/settings-routes.ts',
      'packages/core/src/background-host/paths.ts',
      'packages/core/src/background-host/control/settings.ts',
      'packages/app/src/settings/SettingsPage.tsx',
      'packages/app/src/build/rejection-loop-guard-script.js',
      'packages/desktop/src/main/settings-bridge.mjs',
    ]) {
      expect(isInScope(RULE, path), path).toBe(true);
    }
    for (const path of [
      'packages/cli/src/background-host/endpoint/me-settings.ts',
      'packages/cli/src/background-host/a-folder-added-later/module.ts',
      'packages/core/src/background-host/personal-settings.ts',
      'packages/core/src/background-host/index.ts',
      'packages/core/src/server.ts',
      'packages/server/src/saved-themes-write.ts',
      'packages/server/src/saved-themes-answers.ts',
      'packages/server/src/index.ts',
      'packages/desktop/tests/settings.ts',
      'packages/cli/scripts/settings.ts',
      ...TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `packages/desktop/src/main/settings${suffix}`),
      ...['js', 'jsx', 'mjs', 'cjs'].flatMap((kind) => [
        `packages/desktop/src/main/settings.test.${kind}`,
        `packages/desktop/src/main/settings.test-helper.${kind}`,
      ]),
    ]) {
      expect(isInScope(RULE, path), path).toBe(false);
    }
  });

  test('the repository’s lint configuration fires on the store’s write code imported outside the background process, and stays quiet inside it, in a test, and on the start-up reader', () => {
    const outsideFile = 'packages/desktop/src/main/personal-settings-probe.ts';
    const outsideStore = 'packages/cli/src/commands/personal-settings-probe.ts';
    const outsideScript = 'packages/desktop/src/main/personal-settings-probe.mjs';
    const insideFile = 'packages/cli/src/background-host/host/personal-settings-probe.ts';
    const insideStore = 'packages/cli/src/background-host/status/personal-settings-probe.ts';
    const testFile = 'packages/desktop/src/main/personal-settings-probe.test.ts';
    const reader = 'packages/desktop/src/main/personal-settings.ts';

    const brainSettingsImport =
      "import { createDeviceBrainSettings } from '../background-host/endpoint/device-brain-settings.ts';\nexport const used = createDeviceBrainSettings;\n";
    const outsideBrainSettings = 'packages/cli/src/commands/brain-settings-probe.ts';
    const firing = lintAtProductionPaths({
      [outsideBrainSettings]: brainSettingsImport,
      [outsideFile]: FILE_IMPORT,
      [outsideStore]: storeImport('../background-host/endpoint/me-settings.ts'),
      [outsideScript]: FILE_IMPORT,
    });
    expect(firing.linted).toBe(firing.planted);
    expect(firing.status).toBe(1);
    expect(
      firing.fires.map((fire) => `${fire.code} ${fire.file} ${fire.line}:${fire.column}`),
    ).toEqual([
      `${CODE} ${outsideBrainSettings} 1:10`,
      `${CODE} ${outsideStore} 1:10`,
      `${CODE} ${outsideScript} 1:10`,
      `${CODE} ${outsideFile} 1:10`,
    ]);

    const quiet = lintAtProductionPaths({
      [insideFile]: FILE_IMPORT,
      [insideStore]: storeImport('../endpoint/me-settings.ts'),
      [testFile]: FILE_IMPORT,
      [reader]: READER_IMPORT,
    });
    expect(quiet.linted).toBe(quiet.planted);
    expect(quiet.fires).toEqual([]);
    expect(quiet.status).toBe(0);
  });

  test.each(['savedThemesInFolder', 'saveSavedTheme', 'updateSavedTheme', 'deleteSavedTheme'])(
    'the production lint configuration refuses %s outside the background process and permits its definitions',
    (name) => {
      const source = `import { ${name} } from '@inkeep/openknowledge-server';\nexport const used = ${name};\n`;
      const outside = 'packages/server/src/theme-writer-probe.ts';
      const firing = lintAtProductionPaths({ [outside]: source });
      expect(firing.linted).toBe(1);
      expect(firing.status).toBe(1);
      expect(
        firing.fires.map((fire) => `${fire.code} ${fire.file} ${fire.line}:${fire.column}`),
      ).toEqual([`${CODE} ${outside} 1:10`]);
      const quiet = lintAtProductionPaths({
        'packages/cli/src/background-host/endpoint/theme-writer-probe.ts': source,
        'packages/server/src/saved-themes-write.ts': source,
        'packages/server/src/saved-themes-answers.ts': source,
        'packages/server/src/index.ts': source,
        'packages/server/src/theme-writer-probe.test.ts': source,
      });
      expect(quiet.linted).toBe(5);
      expect(quiet.fires).toEqual([]);
      expect(quiet.status).toBe(0);
    },
  );

  test('each name the rule guards is still a value export of the module its names table gives', () => {
    expect(STORE_WRITE_CODE.map((entry) => entry.module)).toEqual([
      'packages/core/src/background-host/personal-settings',
      'packages/cli/src/background-host/endpoint/me-settings',
      'packages/cli/src/background-host/endpoint/device-settings',
      'packages/cli/src/background-host/endpoint/device-brain-settings',
      'packages/server/src/saved-themes-write',
      'packages/server/src/saved-themes-answers',
    ]);
    for (const { module, names } of STORE_WRITE_CODE) {
      const directory = join(ROOT, dirname(module));
      const files = readdirSync(directory).filter(
        (name) => name.replace(SOURCE_EXTENSION, '') === basename(module),
      );
      expect(files, module).toHaveLength(1);
      const exported = valueExportsOf(join(directory, files[0]));
      for (const name of names) expect(exported.has(name), `${module} exports ${name}`).toBe(true);
    }
  });

  test('the README documents the rule at the anchor its message links to', () => {
    const prose = readFileSync(join(ROOT, README), 'utf8');
    expect(prose).toContain(`### \`${RULE}\``);
    expect(prose).toContain(`rules/${RULE}.mjs`);
    expect(prose).toContain(`tests/${RULE}.uncached.test.mjs`);
  });
});

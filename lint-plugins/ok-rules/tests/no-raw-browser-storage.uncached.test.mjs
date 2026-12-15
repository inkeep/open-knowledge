import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, test } from 'vitest';
import {
  lintOkRulesFixture,
  readEnabledRuleIds,
  readRegisteredRuleNames,
} from '../../../test-support/read-ok-rules-config.test-helper.ts';
import config, { BROWSER_STORAGE_ACCESSOR_FILES } from '../../../oxlint.config.ts';
import { lintAtProductionPaths } from '../../production-path-lint.test-helper.mjs';
import {
  ACCESSOR,
  COUNT_EVERY_SITE_ENV,
  EXEMPTIONS_FILE,
  NO_REASON_PREFIX,
  RAW_BROWSER_STORAGE,
  UNLISTED_PREFIX,
} from '../browser-storage-forms.mjs';
import { isInScope } from '../scope.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = 'no-raw-browser-storage';
const CODE = `ok(${RULE})`;
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;
const README = 'lint-plugins/ok-rules/README.md';
const UNLISTED = 'unlisted';
const NO_REASON = 'no-reason';

function branchOf(message) {
  if (message.startsWith(UNLISTED_PREFIX)) return UNLISTED;
  if (message.startsWith(NO_REASON_PREFIX)) return NO_REASON;
  return 'unknown';
}

function expectLinted(run) {
  expect(typeof run.status).toBe('number');
  expect(run.linted).toBe(run.planted);
}

function firesOf(run) {
  return run.fires
    .filter((fire) => fire.code === CODE)
    .map((fire) => `${fire.file} ${fire.line}:${fire.column} ${branchOf(fire.message)}`);
}

const APP_SOURCE = 'packages/app/src/';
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

const RAW_READ = "export const read = () => localStorage.getItem('ok-x-v1');\n";

function sitesSource(count) {
  return Array.from(
    { length: count },
    (_, index) => `export const read${index} = () => localStorage.getItem('ok-x-v${index}');\n`,
  ).join('');
}

describe(`${RULE} oxlint rule`, () => {
  test('fires at every planted way of reaching Web Storage, and at every app-wide scope with no reason, on its own branch', () => {
    const fires = lintOkRulesFixture(FIXTURE).filter((fire) => fire.code === CODE);
    expect(fires.map((fire) => `${fire.position} ${branchOf(fire.message)}`)).toEqual([
      `19:3 ${UNLISTED}`,
      `20:3 ${UNLISTED}`,
      `21:17 ${UNLISTED}`,
      `25:3 ${UNLISTED}`,
      `26:3 ${UNLISTED}`,
      `27:3 ${UNLISTED}`,
      `28:3 ${UNLISTED}`,
      `29:3 ${UNLISTED}`,
      `30:3 ${UNLISTED}`,
      `32:10 ${UNLISTED}`,
      `36:11 ${UNLISTED}`,
      `37:11 ${UNLISTED}`,
      `38:21 ${UNLISTED}`,
      `43:16 ${UNLISTED}`,
      `44:19 ${UNLISTED}`,
      `45:54 ${UNLISTED}`,
      `49:3 ${UNLISTED}`,
      `50:3 ${UNLISTED}`,
      `51:3 ${UNLISTED}`,
      `52:3 ${UNLISTED}`,
      `56:3 ${UNLISTED}`,
      `57:3 ${UNLISTED}`,
      `58:3 ${UNLISTED}`,
      `59:3 ${UNLISTED}`,
      `60:16 ${UNLISTED}`,
      `61:17 ${UNLISTED}`,
      `64:10 ${UNLISTED}`,
      `66:30 ${NO_REASON}`,
      `67:28 ${NO_REASON}`,
      `68:28 ${NO_REASON}`,
      `69:31 ${NO_REASON}`,
      `111:1 ${UNLISTED}`,
    ]);
    for (const fire of fires) {
      expect(fire.message).toMatch(/https?:\/\/[^\s]+/);
      expect(fire.message).toContain(`${README}#${RULE}`);
      if (branchOf(fire.message) === UNLISTED) expect(fire.message).toContain(ACCESSOR);
      if (branchOf(fire.message) === NO_REASON) expect(fire.message).toContain('because:');
    }
  });

  test('covers Web Storage alone: its globals, its storage event and the wrappers that take a name', () => {
    expect(RAW_BROWSER_STORAGE.globals).toEqual(['localStorage', 'sessionStorage']);
    expect(RAW_BROWSER_STORAGE.events).toEqual(['storage']);
    expect(RAW_BROWSER_STORAGE.entryPoints.map((entry) => entry.module)).toEqual([
      'packages/app/src/lib/data/persisted-resources',
    ]);
  });

  test('each wrapper the table names is one app source file that exports every name listed for it', () => {
    for (const { module, names } of RAW_BROWSER_STORAGE.entryPoints) {
      expect(module.startsWith(APP_SOURCE), module).toBe(true);
      const directory = join(ROOT, dirname(module));
      const files = readdirSync(directory).filter(
        (name) => name.replace(SOURCE_EXTENSION, '') === basename(module),
      );
      expect(files, module).toHaveLength(1);
      const exported = valueExportsOf(join(directory, files[0]));
      for (const name of names) expect(exported.has(name), `${module} exports ${name}`).toBe(true);
    }
  });

  test('rule is registered in the plugin, enabled at error, and enabled for the fixture lint', async () => {
    expect(await readRegisteredRuleNames(ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(ROOT)).toContain(`ok/${RULE}`);
    const fixtureConfig = JSON.parse(
      readFileSync(join(ROOT, 'lint-plugins/ok-rules/__fixtures__/oxlint.fixtures.json'), 'utf8'),
    );
    expect(fixtureConfig.rules[`ok/${RULE}`]).toBe('error');
  });

  test('reads the production source of the app, and no test-only file and no core or desktop source', () => {
    for (const path of [
      'packages/app/src/lib/a-store-added-later.ts',
      'packages/app/src/components/Panel.tsx',
      'packages/app/src/workers/sync.worker.js',
      FIXTURE,
    ]) {
      expect(isInScope(RULE, path), path).toBe(true);
    }
    for (const path of [
      'packages/app/src/lib/store.test.ts',
      'packages/app/src/components/Panel.browser.test.tsx',
      'packages/app/src/lib/store.test-helper.ts',
      'packages/core/src/names/brands.type-tests.ts',
      'packages/app/tests/stress/sidebar.e2e.ts',
      'packages/app/public/offline-sw.js',
      'packages/core/src/utils/remember.mjs',
      'packages/desktop/src/preload/index.ts',
      'packages/server/src/http/config-api-node.ts',
    ]) {
      expect(isInScope(RULE, path), path).toBe(false);
    }
  });

  test('the accessor file is exempted by name, by an override that turns the rule off, not by a negated glob', () => {
    expect(BROWSER_STORAGE_ACCESSOR_FILES).toEqual([ACCESSOR]);
    const overrides = config.overrides.filter((override) =>
      Object.hasOwn(override.rules ?? {}, `ok/${RULE}`),
    );
    expect(overrides).toEqual([
      { files: BROWSER_STORAGE_ACCESSOR_FILES, rules: { [`ok/${RULE}`]: 'off' } },
    ]);
  });

  test('the exempt list holds positive whole numbers under sorted paths the rule reads', () => {
    const list = JSON.parse(readFileSync(join(ROOT, EXEMPTIONS_FILE), 'utf8'));
    const paths = Object.keys(list);
    expect(paths.length).toBeGreaterThan(0);
    expect(paths).toEqual([...paths].sort());
    for (const [path, count] of Object.entries(list)) {
      expect(Number.isInteger(count) && count > 0, path).toBe(true);
      expect(isInScope(RULE, path), path).toBe(true);
      expect(BROWSER_STORAGE_ACCESSOR_FILES.includes(path), path).toBe(false);
      expect(path.includes('__fixtures__'), path).toBe(false);
    }
  });

  test('under the real lint configuration: a new file fails, beside the accessor too, the accessor passes, core and desktop are not read, a listed file passes the lint at any count, and a missing reason always fails', () => {
    const listed = {
      'packages/app/src/listed-at-its-number.ts': 2,
      'packages/app/src/listed-over-its-number.ts': 2,
      'packages/app/src/listed-under-its-number.ts': 2,
    };
    const fixtures = {
      'packages/app/src/a-feature-added-later/use-thing.ts': RAW_READ,
      [ACCESSOR]: RAW_READ,
      'packages/app/src/lib/browser-storage/next-store.ts': RAW_READ,
      'packages/core/src/utils/remember-core.ts': RAW_READ,
      'packages/desktop/src/main/remember-desktop.ts': RAW_READ,
      'packages/app/src/listed-at-its-number.ts': `${sitesSource(2)}export const scope = { per: 'app' };\n`,
      'packages/app/src/listed-over-its-number.ts': sitesSource(3),
      'packages/app/src/listed-under-its-number.ts': sitesSource(1),
      'packages/app/src/a-feature-added-later/use-thing.test.ts': RAW_READ,
      'packages/server/src/outside-the-rule.ts': RAW_READ,
    };
    const lintInputs = { [EXEMPTIONS_FILE]: `${JSON.stringify(listed, null, 2)}\n` };
    const run = lintAtProductionPaths(fixtures, {
      lintInputs,
      env: { [COUNT_EVERY_SITE_ENV]: '' },
    });
    expectLinted(run);
    expect(run.status).not.toBe(0);
    expect(firesOf(run)).toEqual([
      `packages/app/src/a-feature-added-later/use-thing.ts 1:27 ${UNLISTED}`,
      `packages/app/src/lib/browser-storage/next-store.ts 1:27 ${UNLISTED}`,
      `packages/app/src/listed-at-its-number.ts 3:22 ${NO_REASON}`,
    ]);

    const counted = lintAtProductionPaths(fixtures, {
      lintInputs,
      env: { [COUNT_EVERY_SITE_ENV]: '1' },
    });
    expectLinted(counted);
    const perFile = {};
    for (const fire of counted.fires) {
      if (fire.code !== CODE || branchOf(fire.message) !== UNLISTED) continue;
      perFile[fire.file] = (perFile[fire.file] ?? 0) + 1;
    }
    expect(perFile).toEqual({
      'packages/app/src/a-feature-added-later/use-thing.ts': 1,
      'packages/app/src/lib/browser-storage/next-store.ts': 1,
      'packages/app/src/listed-at-its-number.ts': 2,
      'packages/app/src/listed-over-its-number.ts': 3,
      'packages/app/src/listed-under-its-number.ts': 1,
    });
  });

  test('a malformed exempt list stops the lint instead of exempting anything', () => {
    expect(() =>
      lintAtProductionPaths(
        { 'packages/app/src/a-feature-added-later/use-thing.ts': RAW_READ },
        {
          lintInputs: {
            [EXEMPTIONS_FILE]: '{ "packages/app/src/a-feature-added-later/use-thing.ts": 0 }\n',
          },
          env: { [COUNT_EVERY_SITE_ENV]: '' },
        },
      ),
    ).toThrow(/positive whole number of sites/);
  });

  test('the README documents the rule at the anchor its messages link to', () => {
    const lines = readFileSync(join(ROOT, README), 'utf8').split('\n');
    const start = lines.indexOf(`### \`${RULE}\``);
    expect(start).toBeGreaterThan(-1);
    const end = lines.findIndex((line, index) => index > start && /^#{2,3} /.test(line));
    const section = lines.slice(start + 1, end === -1 ? undefined : end).join('\n');
    expect(section).toContain(`rules/${RULE}.mjs`);
    expect(section).toContain(`tests/${RULE}.uncached.test.mjs`);
    expect(section).toContain('browser-storage-exemptions.json');
    expect(section).toContain(ACCESSOR.replace('packages/app/src/', ''));
  });
});

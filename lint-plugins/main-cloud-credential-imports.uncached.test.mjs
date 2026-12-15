import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, onTestFinished, test } from 'vitest';
import {
  MAIN_CLOUD_AUTH_IMPORTS,
  MAIN_CLOUD_CREDENTIAL_WHOLE_MODULE_MESSAGE,
  ROUTE_ADMIT_CONSUMERS,
} from '../oxlint.config.ts';
import { isTestOnlySourceFile } from '../test-support/test-only-source-file.mjs';
import { MAIN_SOURCE_ROOT } from './main-cloud-credential-imports.reads.mjs';
import { TAG_SURFACE_FILENAME } from './no-comments/tag-scope.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CODE = 'eslint(no-restricted-imports)';
const SYNTAX_CODE = 'eslint-js(no-restricted-syntax)';
const HOME =
  'Per-brain Cloud sign-in, its credential and its principal belong to the background process';
const ALLOWED = "Main imports from this module only the signed-in account's names";
const CLOUD_AUTH = "'@inkeep/openknowledge-core/cloud-auth'";

const REPO_LINT_INPUTS = [
  'oxlint.config.ts',
  'tsconfig.json',
  'no-comments.config.jsonc',
  'PRECEDENTS.md',
  'lint-plugins',
  'test-support/test-only-source-file.mjs',
];

const REFUSED = [
  `import { refreshTokens } from ${CLOUD_AUTH};`,
  `import { notYetExported } from ${CLOUD_AUTH};`,
  `import * as cloudAuth from ${CLOUD_AUTH};`,
  `export { exchangeCode } from ${CLOUD_AUTH};`,
  "import type { CloudCredential } from '@inkeep/openknowledge-daemon/bindings';",
  "import { PrincipalSuccessSchema } from '@inkeep/openknowledge-core';",
  "import { PrincipalSuccessSchema as Principal } from '@inkeep/openknowledge-core/schemas/api';",
  "import { PrincipalSuccessSchema as Discovered } from '@inkeep/openknowledge-core/brain-discovery';",
].join('\n');

const WHOLE_MODULE = [
  `export const loadCloudAuth = () => import(${CLOUD_AUTH});`,
  `export type CloudAuthModule = typeof import(${CLOUD_AUTH});`,
  "export type Credential = import('@inkeep/openknowledge-daemon/bindings').CloudCredential;",
  "export const loadCore = () => import('@inkeep/openknowledge-core');",
].join('\n');

const WHOLE_MODULE_IN_MAIN = 'packages/desktop/src/main/cloud/whole-module.ts';

const MAIN_ROUTE_CONSUMER = ROUTE_ADMIT_CONSUMERS.find((file) =>
  file.startsWith('packages/desktop/src/main/'),
);
const REFUSED_IN_MAIN = ['packages/desktop/src/main/cloud/refused.ts', MAIN_ROUTE_CONSUMER];

const FIXTURES = {
  'packages/desktop/src/main/cloud/refused.ts': `${REFUSED}\n`,
  [MAIN_ROUTE_CONSUMER]: `${REFUSED}\n${WHOLE_MODULE}\n`,
  'packages/desktop/src/main/cloud/allowed.ts': [
    `import { accountTokenOrThrow, type NativeAccountAuth } from ${CLOUD_AUTH};`,
    "import type { FolderBindingManagerDeps } from '@inkeep/openknowledge-daemon/bindings';",
    "import { parseCloudBrainUrl } from '@inkeep/openknowledge-core';",
    `export { describeCloudError } from ${CLOUD_AUTH};`,
    '',
  ].join('\n'),
  'packages/desktop/src/main/cloud/refused.test.ts': `${REFUSED}\n`,
  'packages/desktop/src/preload/outside-main.ts': `${REFUSED}\n`,
  [WHOLE_MODULE_IN_MAIN]: `${WHOLE_MODULE}\n`,
  'packages/desktop/src/main/cloud/whole-module.test.ts': `${WHOLE_MODULE}\n`,
  'packages/desktop/src/preload/whole-module-outside-main.ts': `${WHOLE_MODULE}\n`,
  'packages/desktop/src/main/cloud/whole-module-allowed.ts':
    "export const loadPath = () => import('node:path');\n",
};

function firesOf(output, code) {
  return output.diagnostics
    .filter((diagnostic) => diagnostic.code === code)
    .map((diagnostic) => ({
      site: `${diagnostic.filename} ${diagnostic.labels[0]?.span?.line}`,
      message: `${diagnostic.message} ${diagnostic.help ?? ''}`,
    }))
    .sort((a, b) => a.site.localeCompare(b.site));
}

function lintFixtures() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-main-cloud-credential-lint-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const present = [TAG_SURFACE_FILENAME].filter((input) => existsSync(join(ROOT, input)));
  for (const input of [...REPO_LINT_INPUTS, ...present]) {
    mkdirSync(dirname(join(root, input)), { recursive: true });
    cpSync(join(ROOT, input), join(root, input), { recursive: true });
  }
  symlinkSync(join(ROOT, 'node_modules'), join(root, 'node_modules'), 'dir');
  for (const [file, source] of Object.entries(FIXTURES)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), source);
  }
  const files = Object.keys(FIXTURES);
  const result = spawnSync(
    join(ROOT, 'node_modules/.bin/oxlint'),
    ['-f', 'json', '--max-warnings', '0', ...files],
    { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
  );
  expect(result.error).toBeUndefined();
  const output = JSON.parse(result.stdout);
  expect(output.number_of_files).toBe(files.length);
  return {
    status: result.status,
    fires: firesOf(output, CODE),
    wholeModuleFires: firesOf(output, SYNTAX_CODE),
  };
}

function productionSources(dir) {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return productionSources(rel);
    if (!/\.(ts|tsx|mts)$/.test(entry.name) || isTestOnlySourceFile(rel)) return [];
    return [rel];
  });
}

function cloudAuthNamesIn(source) {
  const statements = source.matchAll(
    /(?:import|export)\s+(?:type\s+)?\{([^}]*)\}\s+from\s+'@inkeep\/openknowledge-core\/cloud-auth'/g,
  );
  return [...statements].flatMap(([, names]) =>
    names
      .split(',')
      .map(
        (name) =>
          name
            .trim()
            .replace(/^type\s+/, '')
            .split(/\s+as\s+/)[0],
      )
      .filter((name) => name.length > 0),
  );
}

describe("desktop main takes only the signed-in account's names from cloud-auth", () => {
  test('a per-brain sign-in or credential import in main fires, at each line, in a route consumer too, and the same imports in a test or outside main, or an allowed import, do not', () => {
    expect(MAIN_ROUTE_CONSUMER).toBeDefined();
    const { status, fires } = lintFixtures();

    expect(typeof status).toBe('number');
    expect(status).not.toBe(0);
    const refusedLines = REFUSED_IN_MAIN.flatMap((file) =>
      REFUSED.split('\n').map((_, index) => `${file} ${index + 1}`),
    );
    expect(fires.map((fire) => fire.site)).toEqual(refusedLines.sort());
    for (const fire of fires) expect(fire.message, fire.site).toContain(HOME);
    for (const file of REFUSED_IN_MAIN) {
      for (const line of [1, 2, 3, 4]) {
        const site = `${file} ${line}`;
        expect(fires.find((fire) => fire.site === site)?.message, site).toContain(ALLOWED);
      }
    }
  });

  test('a dynamic import or an import type of a module the ban checks fires in main, at each line, and the same in a test or outside main, or of another module, does not', () => {
    const { wholeModuleFires } = lintFixtures();

    const wholeModuleLines = WHOLE_MODULE.split('\n');
    const afterRefused = REFUSED.split('\n').length;
    const refusedLines = [
      ...wholeModuleLines.map((_, index) => `${WHOLE_MODULE_IN_MAIN} ${index + 1}`),
      ...wholeModuleLines.map((_, index) => `${MAIN_ROUTE_CONSUMER} ${afterRefused + index + 1}`),
    ];
    expect(wholeModuleFires.map((fire) => fire.site)).toEqual(refusedLines.sort());
    for (const fire of wholeModuleFires) {
      expect(fire.message, fire.site).toContain(MAIN_CLOUD_CREDENTIAL_WHOLE_MODULE_MESSAGE);
      expect(fire.message, fire.site).toContain(HOME);
    }
  });

  test("every name the allow list admits is imported by main's production code today", () => {
    const sources = productionSources(MAIN_SOURCE_ROOT);
    const imported = new Set(
      sources.flatMap((file) => cloudAuthNamesIn(readFileSync(join(ROOT, file), 'utf8'))),
    );
    expect(imported.size).toBeGreaterThan(0);
    expect(
      MAIN_CLOUD_AUTH_IMPORTS.filter((name) => !imported.has(name)),
      'main no longer imports these names from cloud-auth; remove them from MAIN_CLOUD_AUTH_IMPORTS in oxlint.config.ts',
    ).toEqual([]);
    expect(
      [...imported].filter((name) => !MAIN_CLOUD_AUTH_IMPORTS.includes(name)),
      'main imports these names from cloud-auth that MAIN_CLOUD_AUTH_IMPORTS in oxlint.config.ts does not admit',
    ).toEqual([]);
  });
});

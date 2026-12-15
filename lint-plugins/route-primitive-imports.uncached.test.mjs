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
import { ROUTE_ADMIT_CONSUMERS } from '../oxlint.config.ts';
import { TAG_SURFACE_FILENAME } from './no-comments/tag-scope.mjs';

import { PACKAGES_SCAN_ROOT, SOURCE_DIRECTORY } from './route-primitive-imports.reads.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CODE = 'eslint(no-restricted-imports)';
const ROUTE_MESSAGE =
  'Decide whether a file is a page, a stored file or out of scope with routeAndAdmit or fileRouteOfName from @inkeep/openknowledge-core/route-admit';
const LAZY_SNIFF_MESSAGE = 'These sniffers load file-type with an on-demand import()';
const SHARED_CHECK = /from '@inkeep\/openknowledge-core\/route-admit'/;

const REPO_LINT_INPUTS = [
  'oxlint.config.ts',
  'tsconfig.json',
  'no-comments.config.jsonc',
  'PRECEDENTS.md',
  'lint-plugins',
  'test-support/test-only-source-file.mjs',
];

const FIXTURES = {
  'packages/daemon/src/lane.ts':
    "import { ASSET_EXTENSIONS } from '@inkeep/openknowledge-core';\nexport const lane = ASSET_EXTENSIONS;\n",
  'packages/desktop/src/main/cloud/render-scheme.ts':
    "import { CLOUD_ASSET_EXTENSIONS } from '@inkeep/openknowledge-core/asset-type';\nexport const served = CLOUD_ASSET_EXTENSIONS;\n",
  'packages/server/src/bash/crdt-fs.ts':
    "import { isSupportedDocFile } from '../doc-extensions.ts';\nexport const page = isSupportedDocFile;\n",
  'packages/local-brain/src/cloud-scan.ts':
    "import { isSupportedDocFile } from '@inkeep/openknowledge-server';\nexport const page = isSupportedDocFile;\n",
  'packages/app/src/editor/image-upload/cloud-markdown-import.ts':
    "import { isMarkdownDocFile } from '@inkeep/openknowledge-core/asset-constants';\nimport { cloudAssetClassFor } from '@inkeep/openknowledge-core/asset-type';\nexport const all = [isMarkdownDocFile, cloudAssetClassFor];\n",
  'packages/daemon/src/stuck-registry.ts':
    "import { ASSET_EXTENSIONS } from '@inkeep/openknowledge-core';\nexport const unrelated = ASSET_EXTENSIONS;\n",
  'packages/server/src/brain-pages/import.ts':
    "import { cloudAssetClassFor } from '@inkeep/openknowledge-core/asset-type';\nimport { routeAndAdmit } from '@inkeep/openknowledge-core/route-admit';\nimport { splitDocFilename } from '../doc-extensions.ts';\nexport const allowed = [cloudAssetClassFor, routeAndAdmit, splitDocFilename];\n",
};

function lintFixtures() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-route-primitive-lint-')));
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
    fires: output.diagnostics
      .filter((diagnostic) => diagnostic.code === CODE)
      .map((diagnostic) => {
        const span = diagnostic.labels[0]?.span;
        return {
          site: `${diagnostic.filename} ${span?.line}:${span?.column}`,
          message: `${diagnostic.message} ${diagnostic.help ?? ''}`,
        };
      })
      .sort((a, b) => a.site.localeCompare(b.site)),
  };
}

function productionSources(dir) {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : productionSources(rel);
    if (!/\.(ts|tsx|mts)$/.test(entry.name)) return [];
    if (/\.(test|test-helper|type-tests)\.|\.d\.ts$/.test(entry.name)) return [];
    return [rel];
  });
}

describe('consumers of the shared route-and-admit check take routing from it alone', () => {
  test('an extension list or page-extension test imported into a consumer fires, and the same import elsewhere or an allowed one does not', () => {
    const { status, fires } = lintFixtures();

    expect(typeof status).toBe('number');
    expect(status).not.toBe(0);
    const expected = [
      ['packages/app/src/editor/image-upload/cloud-markdown-import.ts 1:10', ROUTE_MESSAGE],
      ['packages/app/src/editor/image-upload/cloud-markdown-import.ts 2:10', LAZY_SNIFF_MESSAGE],
      ['packages/daemon/src/lane.ts 1:10', ROUTE_MESSAGE],
      ['packages/desktop/src/main/cloud/render-scheme.ts 1:10', ROUTE_MESSAGE],
      ['packages/local-brain/src/cloud-scan.ts 1:10', ROUTE_MESSAGE],
      ['packages/server/src/bash/crdt-fs.ts 1:10', ROUTE_MESSAGE],
    ];
    expect(fires.map((fire) => fire.site)).toEqual(expected.map(([site]) => site).sort());
    for (const [site, message] of expected) {
      expect(fires.find((fire) => fire.site === site)?.message, site).toContain(message);
    }
  });

  test('every production file that imports the shared check is in the rule scope, and every scoped file exists', () => {
    const derived = readdirSync(join(ROOT, PACKAGES_SCAN_ROOT), { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          existsSync(join(ROOT, PACKAGES_SCAN_ROOT, entry.name, SOURCE_DIRECTORY)),
      )
      .flatMap((entry) =>
        productionSources(`${PACKAGES_SCAN_ROOT}/${entry.name}/${SOURCE_DIRECTORY}`),
      )
      .filter((file) => SHARED_CHECK.test(readFileSync(join(ROOT, file), 'utf8')));

    expect(derived).toContain('packages/daemon/src/lane.ts');
    expect(derived.length).toBeGreaterThanOrEqual(15);
    expect(derived.filter((file) => !ROUTE_ADMIT_CONSUMERS.includes(file))).toEqual([]);
    expect(ROUTE_ADMIT_CONSUMERS.filter((file) => !existsSync(join(ROOT, file)))).toEqual([]);
  });
});

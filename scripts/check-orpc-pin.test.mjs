import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import YAML from 'yaml';

const OK_ROOT = fileURLToPath(new URL('..', import.meta.url));
const LOCKFILE = YAML.parse(readFileSync(join(OK_ROOT, 'pnpm-lock.yaml'), 'utf8'));
const SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const EXACT_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const UPGRADE =
  'Upgrade every @orpc package together: give each @orpc/* dependency the same exact version, run pnpm install, regenerate the OpenAPI snapshot, and run the public API suites.';

const manifests = Object.keys(LOCKFILE.importers ?? {}).map((importer) => {
  const path = join(OK_ROOT, importer, 'package.json');
  return {
    importer,
    manifest: existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined,
  };
});

function orpcDeclarations() {
  return manifests.flatMap(({ importer, manifest }) =>
    SECTIONS.flatMap((section) =>
      Object.entries(manifest?.[section] ?? {})
        .filter(([name]) => name.startsWith('@orpc/'))
        .map(([name, spec]) => ({ where: `${importer} ${section} ${name}`, spec })),
    ),
  );
}

function resolvedOrpcPackages() {
  const keys = [...Object.keys(LOCKFILE.packages ?? {}), ...Object.keys(LOCKFILE.snapshots ?? {})];
  return [
    ...new Set(keys.filter((key) => key.startsWith('@orpc/')).map((key) => key.split('(')[0])),
  ].sort();
}

describe('the @orpc pin', () => {
  const declarations = orpcDeclarations();
  const versions = [...new Set(declarations.map((declaration) => declaration.spec))];

  test('is declared somewhere, so an empty scan cannot pass', () => {
    expect(declarations.length).toBeGreaterThan(0);
  });

  test('reads the manifest of every importer pnpm installs, nested members included', () => {
    const installed = Object.keys(LOCKFILE.importers ?? {}).sort();
    const scanned = manifests.map(({ importer }) => importer).sort();
    expect(
      scanned,
      'the @orpc scan must read every importer in pnpm-lock.yaml, nested workspace members included.',
    ).toEqual(installed);
    expect(
      manifests.filter(({ manifest }) => manifest === undefined).map(({ importer }) => importer),
      'every importer in pnpm-lock.yaml must have a package.json; run pnpm install after adding, moving or removing a workspace package.',
    ).toEqual([]);
  });

  test('declares every @orpc package as an exact version', () => {
    const ranged = declarations
      .filter((declaration) => !EXACT_SEMVER.test(declaration.spec))
      .map((declaration) => `${declaration.where}: ${declaration.spec}`);
    expect(
      ranged,
      `every @orpc/* dependency must be an exact version, without ^, ~, *, a range or workspace:. oRPC is a prerelease line whose packages are released and tested as one set. ${UPGRADE}`,
    ).toEqual([]);
  });

  test('declares the same version for every @orpc package', () => {
    expect(
      versions,
      `every @orpc/* dependency must name one version, found:\n${declarations
        .map((declaration) => `${declaration.where}: ${declaration.spec}`)
        .join('\n')}\n${UPGRADE}`,
    ).toHaveLength(1);
  });

  test('resolves every @orpc package in the lockfile to that version', () => {
    const resolved = resolvedOrpcPackages();
    const stray = resolved.filter((key) => !key.endsWith(`@${versions[0]}`));
    expect(resolved.length).toBeGreaterThan(0);
    expect(
      stray,
      `pnpm-lock.yaml must resolve every @orpc package, including transitive ones such as @orpc/shared and @orpc/json-schema, to ${versions[0]}. Another version means one package was upgraded alone, or a pnpm-workspace.yaml overrides: entry moved the resolved version while every package.json still names ${versions[0]}. ${UPGRADE}`,
    ).toEqual([]);
  });
});

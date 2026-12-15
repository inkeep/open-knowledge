import { readFileSync } from 'node:fs';
import semver from 'semver';
import { expect, test } from 'vitest';
import { parse } from 'yaml';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const readJson = (path) => JSON.parse(read(path));
const manifest = readJson('../../../slidev-toolchain/plugin/package.json');
const lock = readJson('../../../slidev-toolchain/plugin/package-lock.json');
const workspace = readJson('../../../slidev-toolchain/package.json');
const desktop = readJson('../../package.json');
const workspaceConfig = parse(read('../../../../pnpm-workspace.yaml'));

const REGISTRY = 'https://registry.npmjs.org/';
const lockedPackages = Object.entries(lock.packages)
  .filter(([path]) => path !== '')
  .map(([path, entry]) => ({
    path,
    name: path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length),
    ...entry,
  }));
const named = (name) => lockedPackages.filter((entry) => entry.name === name);

function resolveLocked(name, from = '') {
  for (let dir = from; ; dir = dir.slice(0, Math.max(dir.lastIndexOf('/node_modules/'), 0))) {
    const path = dir === '' ? `node_modules/${name}` : `${dir}/node_modules/${name}`;
    if (lock.packages[path]) return path;
    if (dir === '') return undefined;
  }
}

test('the shipped lock was generated from the shipped manifest', () => {
  expect(lock.packages[''].dependencies).toEqual(manifest.dependencies);
});

test('the plugin installs the same Slidev the workspace compiles with, plus esbuild', () => {
  expect(manifest.dependencies).toEqual({ ...workspace.dependencies, esbuild: '0.28.1' });
});

test('the admission parser pin matches the compiler the plugin installs', () => {
  expect(desktop.devDependencies['@slidev/parser']).toBe(manifest.dependencies['@slidev/cli']);
});

test('the lock resolves every copy of an overridden package inside its override', () => {
  for (const [name, range] of Object.entries(manifest.overrides)) {
    const versions = named(name).map((entry) => entry.version);
    expect(versions.length, name).toBeGreaterThan(0);
    expect(
      versions.filter((version) => !semver.satisfies(version, range)),
      name,
    ).toEqual([]);
  }
});

test('the lock installs exactly the pinned Slidev packages the runner verifies', () => {
  const pins = manifest.dependencies;
  for (const version of Object.values(pins)) expect(version).toMatch(/^\d+\.\d+\.\d+$/);
  const cli = resolveLocked('@slidev/cli');
  const resolvedPaths = {
    '@slidev/cli': cli,
    '@slidev/parser': cli && resolveLocked('@slidev/parser', cli),
    '@slidev/theme-default': resolveLocked('@slidev/theme-default'),
    'floating-vue': resolveLocked('floating-vue'),
  };
  const expected = {
    '@slidev/cli': pins['@slidev/cli'],
    '@slidev/parser': pins['@slidev/cli'],
    '@slidev/theme-default': pins['@slidev/theme-default'],
    'floating-vue': pins['floating-vue'],
  };
  expect(
    Object.fromEntries(
      Object.entries(resolvedPaths).map(([name, path]) => [
        name,
        path && lock.packages[path].version,
      ]),
    ),
  ).toEqual(expected);
});

test('the lock carries no ELK renderer and only the supported Mermaid', () => {
  expect(
    lockedPackages
      .filter(({ name }) => name === 'elkjs' || name === '@mermaid-js/layout-elk')
      .map(({ path }) => path),
  ).toEqual([]);
  const mermaid = named('mermaid');
  expect(mermaid.length).toBeGreaterThan(0);
  expect(
    mermaid
      .filter((entry) => entry.version !== '11.16.1' || entry.dependencies?.elkjs !== undefined)
      .map(({ path, version }) => `${path}@${version}`),
  ).toEqual([]);
});

test('every locked package downloads from the public npm registry with a sha512 integrity', () => {
  expect(lockedPackages.length).toBeGreaterThan(0);
  expect(
    lockedPackages
      .filter(
        ({ resolved, integrity }) =>
          typeof resolved !== 'string' ||
          !resolved.startsWith(REGISTRY) ||
          typeof integrity !== 'string' ||
          !integrity.startsWith('sha512-'),
      )
      .map(({ path }) => path),
  ).toEqual([]);
});

test('no locked package sits below a workspace security floor', () => {
  const floors = Object.entries(workspaceConfig.overrides)
    .filter(([, range]) => typeof range === 'string' && range.startsWith('~'))
    .map(([key, range]) => {
      const at = key.lastIndexOf('@');
      return { key, name: key.slice(0, at), selector: key.slice(at + 1), floor: range };
    });
  expect(floors.length).toBeGreaterThan(0);
  const below = [];
  for (const { key, name, selector, floor } of floors) {
    expect(semver.validRange(selector), key).not.toBeNull();
    for (const entry of named(name))
      if (
        semver.satisfies(entry.version, selector) &&
        semver.lt(entry.version, semver.minVersion(floor))
      )
        below.push(`${entry.path}@${entry.version} < ${floor} (${key})`);
  }
  expect(below).toEqual([]);
});

test('the manifest records the download and installed sizes the app shows', () => {
  const { downloadMB, installedMB } = manifest.openKnowledge ?? {};
  expect(Number.isInteger(downloadMB) && downloadMB > 0).toBe(true);
  expect(Number.isInteger(installedMB) && installedMB > downloadMB).toBe(true);
});

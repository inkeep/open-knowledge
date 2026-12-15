import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { exportReleaseVersion, readReleaseVersion } from './release-version.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function bundle(version?: string): { entry: string; resources: string } {
  const resources = mkdtempSync(join(tmpdir(), 'ok-release-'));
  roots.push(resources);
  mkdirSync(join(resources, 'cli', 'dist'), { recursive: true });
  if (version !== undefined)
    writeFileSync(join(resources, 'cli', 'release.json'), JSON.stringify({ version }));
  return { entry: join(resources, 'cli', 'dist', 'cli.mjs'), resources };
}

test('a release bundle reports the stamped version beside the CLI', () => {
  const { entry, resources } = bundle('0.85.1-cloud.1700');
  expect(readReleaseVersion({}, entry, undefined)).toBe('0.85.1-cloud.1700');
  expect(readReleaseVersion({}, undefined, resources)).toBe('0.85.1-cloud.1700');
});

test('a development build reports no release version', () => {
  const { entry, resources } = bundle();
  expect(readReleaseVersion({}, entry, resources)).toBeUndefined();
});

test('an inherited OK_RELEASE_VERSION wins', () => {
  const { entry } = bundle('0.85.1-cloud.1700');
  expect(readReleaseVersion({ OK_RELEASE_VERSION: '0.86.0' }, entry, undefined)).toBe('0.86.0');
});

test('a development build leaves OK_RELEASE_VERSION unset in the real environment', () => {
  const { entry, resources } = bundle();
  const inherited = process.env.OK_RELEASE_VERSION;
  delete process.env.OK_RELEASE_VERSION;
  try {
    exportReleaseVersion(process.env, entry, resources);
    expect(Object.hasOwn(process.env, 'OK_RELEASE_VERSION')).toBe(false);
  } finally {
    if (inherited !== undefined) process.env.OK_RELEASE_VERSION = inherited;
  }
});

test('a release bundle exports its version, and an inherited one is kept', () => {
  const { entry } = bundle('0.85.1-cloud.1700');
  const stamped: NodeJS.ProcessEnv = {};
  exportReleaseVersion(stamped, entry, undefined);
  expect(stamped.OK_RELEASE_VERSION).toBe('0.85.1-cloud.1700');
  const inherited: NodeJS.ProcessEnv = { OK_RELEASE_VERSION: '0.86.0' };
  exportReleaseVersion(inherited, entry, undefined);
  expect(inherited.OK_RELEASE_VERSION).toBe('0.86.0');
});

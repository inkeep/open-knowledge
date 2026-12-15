import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { resolveInstalledNativeBinding } from '@inkeep/openknowledge-sqlite-storage/db/installed-native-binding.test-helper';
import { currentNativeBindingTarget } from '@inkeep/openknowledge-sqlite-storage/db/native-binding';
import { afterEach, expect, test } from 'vitest';
import { startNodeBrain } from './boot.ts';
import { localTokenResolver } from './token-resolver.ts';

const brainId = '12345678-1234-4234-8234-123456789012';
const principalResolver = localTokenResolver('binding-secret', 'binding-user');
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function scratch(prefix: string) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

async function installedAddon(): Promise<Buffer> {
  return readFile(resolveInstalledNativeBinding());
}

async function stageBindingRoot(
  overrides: Record<string, string> = {},
  addon: Buffer | Promise<Buffer> = installedAddon(),
) {
  const root = await scratch('ok-host-binding-');
  const target = currentNativeBindingTarget();
  const directory = join(root, `${target.platform}-${target.arch}-${target.runtime}-${target.abi}`);
  await mkdir(directory);
  const bytes = await addon;
  await writeFile(join(directory, 'better_sqlite3.node'), bytes);
  await writeFile(
    join(directory, 'manifest.json'),
    JSON.stringify({
      ...target,
      target: process.versions.node,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      ...overrides,
    }),
  );
  return root;
}

test('a brain opens through a verified native binding root', async () => {
  const databasePath = join(await scratch('ok-host-binding-db-'), 'project.sqlite');
  const brain = await startNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath,
    brainId,
    principalResolver,
    nativeBindingRoot: await stageBindingRoot(),
  });
  try {
    expect(brain.brainId).toBe(brainId);
    expect(existsSync(databasePath)).toBe(true);
  } finally {
    await brain.close();
  }
});

test('the database opens with the addon the root names, not the default lookup', async () => {
  const databasePath = join(await scratch('ok-host-binding-db-'), 'project.sqlite');
  await expect(
    startNodeBrain({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      databasePath,
      brainId,
      principalResolver,
      nativeBindingRoot: await stageBindingRoot({}, Buffer.from('not a native addon')),
    }),
  ).rejects.toThrow();
});

test('a binding root built for another runtime is refused before any database is created', async () => {
  const databasePath = join(await scratch('ok-host-binding-db-'), 'nested', 'project.sqlite');
  await expect(
    startNodeBrain({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      databasePath,
      brainId,
      principalResolver,
      nativeBindingRoot: await stageBindingRoot({ version: '0.0.1' }),
    }),
  ).rejects.toThrow('SQLite native binding does not match this runtime');
  expect(existsSync(dirname(databasePath))).toBe(false);
});

test('a binding path and a binding root together are refused', async () => {
  const databasePath = join(await scratch('ok-host-binding-db-'), 'nested', 'project.sqlite');
  await expect(
    startNodeBrain({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      databasePath,
      brainId,
      principalResolver,
      nativeBinding: '/unused/better_sqlite3.node',
      nativeBindingRoot: '/unused',
    }),
  ).rejects.toThrow('Choose one native binding source');
  expect(existsSync(dirname(databasePath))).toBe(false);
});

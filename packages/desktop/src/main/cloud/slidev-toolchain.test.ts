import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';

const resolvePackage = vi.hoisted(() => vi.fn<(specifier: string) => string>());
const toolchainLog = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../desktop-logger.ts', () => ({ getLogger: () => toolchainLog }));
vi.mock('node:module', async (original) => ({
  ...(await original<typeof import('node:module')>()),
  createRequire: () => ({ resolve: resolvePackage }),
}));

import { slidevPluginToolchain } from './slidev-toolchain.ts';

const roots: string[] = [];
afterEach(() => {
  resolvePackage.mockReset();
  toolchainLog.warn.mockReset();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tree(...files: string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'ok-slidev-toolchain-'));
  roots.push(root);
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), '');
  }
  return root;
}

function resolver(
  isPackaged: boolean,
  resourcesPath: string,
  payloadRoot: string,
  suspect: () => Promise<void> = async () => undefined,
) {
  return slidevPluginToolchain({
    isPackaged,
    resourcesPath,
    plugin: { payloadRoot: async () => payloadRoot, suspect },
  });
}

test('a packaged build runs the runner from Resources/slidev-runner against the installed plugin', async () => {
  const resources = tree('slidev-runner/native-preview.mjs');
  const plugin = tree('payload.mjs');
  await expect(resolver(true, resources, plugin).resolve()).resolves.toEqual({
    id: 'plugin',
    payloadRoot: plugin,
    runnerScript: join(resources, 'slidev-runner', 'native-preview.mjs'),
  });
  expect(toolchainLog.warn).not.toHaveBeenCalled();
});

test('a packaged build without the plugin installed resolves no toolchain and logs the absent payload', async () => {
  const resources = tree('slidev-runner/native-preview.mjs');
  const plugin = join(tree(), 'not-installed');
  await expect(resolver(true, resources, plugin).resolve()).resolves.toBeNull();
  expect(toolchainLog.warn).toHaveBeenCalledExactlyOnceWith(
    {
      event: 'cloud.slides.toolchain.unresolved',
      id: 'plugin',
      payloadRoot: plugin,
      runnerScript: join(resources, 'slidev-runner', 'native-preview.mjs'),
      missing: join(plugin, 'payload.mjs'),
    },
    'Slidev toolchain location is missing a file',
  );
});

test('an early compiler exit asks the plugin to check its installed tree, never the workspace', async () => {
  const suspect = vi.fn(async () => undefined);
  const workspace = tree('package.json', 'payload.mjs', 'runner/native-preview.mjs');
  resolvePackage.mockReturnValue(join(workspace, 'package.json'));
  const toolchain = resolver(false, '', join(tree(), 'absent'), suspect);
  const location = await toolchain.resolve();
  if (location === null) throw new Error('expected the workspace toolchain');
  toolchain.suspect(location);
  expect(suspect).not.toHaveBeenCalled();
  toolchain.suspect({ ...location, id: 'plugin' });
  expect(suspect).toHaveBeenCalledOnce();
});

test('a development build prefers the installed plugin, with the workspace runner', async () => {
  const workspace = tree('package.json', 'payload.mjs', 'runner/native-preview.mjs');
  const plugin = tree('payload.mjs');
  resolvePackage.mockReturnValue(join(workspace, 'package.json'));
  await expect(resolver(false, '', plugin).resolve()).resolves.toEqual({
    id: 'plugin',
    payloadRoot: plugin,
    runnerScript: join(workspace, 'runner', 'native-preview.mjs'),
  });
});

test('a development build without the plugin uses the workspace package as both payload and runner', async () => {
  const workspace = tree('package.json', 'payload.mjs', 'runner/native-preview.mjs');
  resolvePackage.mockReturnValue(join(workspace, 'package.json'));
  await expect(resolver(false, '', join(tree(), 'absent')).resolve()).resolves.toEqual({
    id: 'workspace',
    payloadRoot: workspace,
    runnerScript: join(workspace, 'runner', 'native-preview.mjs'),
  });
  expect(resolvePackage).toHaveBeenCalledWith(
    '@inkeep/openknowledge-slidev-toolchain/package.json',
  );
});

test('a development build without the workspace package resolves no toolchain when asked, not at creation', async () => {
  resolvePackage.mockImplementation(() => {
    throw Object.assign(new Error('Cannot find module'), { code: 'MODULE_NOT_FOUND' });
  });
  const toolchain = resolver(false, '', join(tree(), 'absent'));
  expect(resolvePackage).not.toHaveBeenCalled();
  await expect(toolchain.resolve()).resolves.toBeNull();
  expect(toolchainLog.warn).toHaveBeenCalledExactlyOnceWith(
    {
      event: 'cloud.slides.toolchain.unresolved',
      id: 'workspace',
      missing: '@inkeep/openknowledge-slidev-toolchain/package.json',
    },
    'Slidev toolchain workspace package is not installed',
  );
});

test('an unexpected lookup failure is not mistaken for a missing toolchain', async () => {
  resolvePackage.mockImplementation(() => {
    throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
  });
  await expect(resolver(false, '', join(tree(), 'absent')).resolve()).rejects.toMatchObject({
    code: 'EACCES',
  });
});

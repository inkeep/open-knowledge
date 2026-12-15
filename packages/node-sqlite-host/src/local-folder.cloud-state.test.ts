import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentDesktopProduct } from '@inkeep/openknowledge-core';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { initContent, isProjectRoot } from '@inkeep/openknowledge-server';
import { afterEach, expect, test, vi } from 'vitest';
import { startLocalFolderHost } from './local-folder.ts';
import { connectSystemDoc } from './system-doc-signals.test-helper.ts';

const roots: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    roots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })),
  );
});

async function cloudFolder() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-cloud-folder-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const home = join(root, 'home');
  const folder = join(root, 'notes');
  await mkdir(home);
  await mkdir(folder);
  await writeFile(join(folder, 'welcome.md'), '# Welcome\n');
  vi.stubEnv('HOME', home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  vi.stubEnv('USERPROFILE', home);
  expect(currentDesktopProduct().mcpServerName).toBe('openknowledge-cloud');
  const hostOptions = {
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: home,
    agentThreads: { globalDir: join(home, '.openknowledge-cloud') },
  };
  return { home, folder, hostOptions };
}

async function folderEntries(folder: string): Promise<string[]> {
  return (await readdir(folder, { recursive: true })).sort();
}

const PAGES = ['welcome.md'];

test('a Cloud folder brain keeps its own files in the user home and its pages in the folder', async () => {
  const { home, folder, hostOptions } = await cloudFolder();
  const before = await folderEntries(folder);
  expect(isProjectRoot(folder)).toBe(false);

  initContent(folder);
  expect(isProjectRoot(folder)).toBe(true);

  const host = await startLocalFolderHost(hostOptions);
  try {
    await host.opening;
    expect(await folderEntries(folder)).toEqual(before);
    expect(await readFile(join(folder, 'welcome.md'), 'utf8')).toBe('# Welcome\n');
    const folders = await readdir(join(home, '.openknowledge-cloud', 'folders'));
    expect(folders).toHaveLength(1);
    const state = await readdir(join(home, '.openknowledge-cloud', 'folders', folders[0] ?? ''), {
      recursive: true,
    });
    expect(state).toContain(join('.openknowledge', 'local', 'server.lock'));
    expect(state).not.toContain(join('.openknowledge', 'config.yml'));
    expect(state.filter((path) => path.endsWith('.gitignore'))).toEqual([]);
    const signals = await connectSystemDoc(host.url);
    try {
      const created = signals.next('settings');
      const directory = join(folder, '.openknowledge');
      const file = join(directory, 'config.yml');
      await mkdir(directory);
      await writeFile(file, 'validation:\n  links: off\n');
      await created;
      expect(
        await (
          await fetch(`${host.url}/v1/brains/local/settings`, {
            headers: { 'openknowledge-connection-type': 'cli' },
          })
        ).json(),
      ).toMatchObject({
        settings: { 'validation.links': { value: 'off', source: 'chosen' } },
      });
      await rm(file);
      await rm(directory, { recursive: true });
    } finally {
      signals.close();
    }
  } finally {
    await host.close();
  }
  expect(await folderEntries(folder)).toEqual(PAGES);
  expect(isProjectRoot(folder)).toBe(true);

  const reopened = await startLocalFolderHost(hostOptions);
  await reopened.close();
  expect(await readdir(join(home, '.openknowledge-cloud', 'folders'))).toHaveLength(1);
  expect(await folderEntries(folder)).toEqual(PAGES);
});

test('a shared setting saved in a Cloud folder brain travels in the folder', async () => {
  const { folder, hostOptions } = await cloudFolder();
  initContent(folder);
  const host = await startLocalFolderHost(hostOptions);
  try {
    await host.opening;
    const url = `${host.url}/v1/brains/local/settings`;
    const signals = await connectSystemDoc(host.url);
    try {
      const created = signals.next('settings');
      const saved = await fetch(url, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
        body: JSON.stringify({ set: { 'validation.links': 'on' } }),
      });
      expect(saved.status).toBe(200);
      await created;
      const file = join('.openknowledge', 'config.yml');
      expect(await folderEntries(folder)).toEqual(['.openknowledge', file, ...PAGES]);
      expect(await readFile(join(folder, file), 'utf8')).toBe('validation:\n  links: on\n');
      expect(
        await (await fetch(url, { headers: { 'openknowledge-connection-type': 'cli' } })).json(),
      ).toMatchObject({
        settings: { 'validation.links': { value: 'on', source: 'chosen' } },
      });
      const edited = signals.next('settings');
      await writeFile(join(folder, file), 'validation:\n  links: off\n');
      await edited;
      expect(
        await (await fetch(url, { headers: { 'openknowledge-connection-type': 'cli' } })).json(),
      ).toMatchObject({
        settings: { 'validation.links': { value: 'off', source: 'chosen' } },
      });
    } finally {
      signals.close();
    }
  } finally {
    await host.close();
  }
});

test('off Cloud a folder brain still keeps its files in the folder', async () => {
  const { folder, home } = await cloudFolder();
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
  initContent(folder);
  expect(await readdir(folder)).toContain('.openknowledge');
  expect(await readdir(home)).toEqual([]);
});

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, expect, test } from 'vitest';
import { fetchBrainListing, listedNameOf } from './files-listing.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const POLL = { timeout: 20_000, interval: 50 };

const roots: string[] = [];
const hosts: LocalFolderHost[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function bootFolderWith(files: Readonly<Record<string, string>>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-namesake-file-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  for (const [path, body] of Object.entries(files)) await writeFile(join(folder, path), body);
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
  });
  hosts.push(host);
  expect(await host.settleProjection(10_000)).toBe(true);
  return { folder, host };
}

async function tree(host: LocalFolderHost): Promise<string[]> {
  const { items } = await fetchBrainListing(host.url, { recursive: true });
  return items
    .filter((entry) => listedNameOf(entry).endsWith('.csv'))
    .map((entry) => `${entry.kind}:${listedNameOf(entry)}`)
    .sort();
}

async function omnibar(host: LocalFolderHost, query: string): Promise<string[]> {
  const response = await fetch(`${host.url}/v1/brains/local/search`, {
    method: 'QUERY',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ query, intent: 'omnibar' }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const { items } = (await response.json()) as { items: { kind: string; path: string }[] };
  return items.map(({ kind, path }) => `${kind}:${path}`).sort();
}

async function served(host: LocalFolderHost, path: string): Promise<string | number> {
  const response = await fetch(
    `${host.url}/v1/brains/local/assets/download?path=${encodeURIComponent(path)}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  return response.status === 200 ? response.text() : response.status;
}

test('a file beside its same-name page is in the tree and in search, beside the page', async () => {
  const { host } = await bootFolderWith({
    'real.csv.md': '# Notes on the data\n',
    'real.csv': 'local,csv\n',
    'plain.csv': 'plain,csv\n',
  });

  expect(await tree(host)).toEqual(['asset:real.csv', 'document:plain.csv', 'document:real.csv']);
  expect(await served(host, 'real.csv')).toBe('local,csv\n');
  await expect
    .poll(() => omnibar(host, 'real.csv'), POLL)
    .toEqual(expect.arrayContaining(['asset:real.csv', 'document:real.csv.md']));
});

test('a text file becomes a stored file when a page of its name is added, and a text document again when the page goes', async () => {
  const { folder, host } = await bootFolderWith({ 'real.csv': 'local,csv\n' });
  expect(await tree(host)).toEqual(['document:real.csv']);

  await writeFile(join(folder, 'real.csv.md'), '# Notes on the data\n');
  await host.localBrain.files.reconcile();
  expect(await host.settleProjection(10_000)).toBe(true);
  expect(await tree(host)).toEqual(['asset:real.csv', 'document:real.csv']);
  expect(await served(host, 'real.csv')).toBe('local,csv\n');

  await rm(join(folder, 'real.csv.md'));
  await host.localBrain.files.reconcile();
  expect(await host.settleProjection(10_000)).toBe(true);
  expect(await tree(host)).toEqual(['document:real.csv']);
  const content = await fetch(`${host.url}/v1/brains/local/documents/content?path=real.csv`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(await content.json()).toMatchObject({ content: 'local,csv\n' });
});

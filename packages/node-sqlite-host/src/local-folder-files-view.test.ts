import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ListedFile } from '@inkeep/openknowledge-core/schemas/api';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, expect, test } from 'vitest';
import {
  type FilesListingQuery,
  fetchBrainListing,
  listedNameOf,
} from './files-listing.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const SKILL = '.agents/skills/example';
const roots: string[] = [];
const hosts: LocalFolderHost[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function bootFolder(files: Record<string, string>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-files-view-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), content);
  }
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
  });
  hosts.push(host);
  await host.settleProjection(10_000);
  return { host, folder };
}

async function listed(host: LocalFolderHost, query: FilesListingQuery): Promise<ListedFile[]> {
  return (await fetchBrainListing(host.url, query)).items;
}

function entry(item: ListedFile): string {
  return `${item.kind}:${listedNameOf(item)}`;
}

function underDotFolders(items: readonly ListedFile[]): string[] {
  return items
    .map(entry)
    .filter((listing) => listing.split(':')[1]?.startsWith('.') === true)
    .sort();
}

const ROUTE_OF_KIND = {
  document: 'documents',
  asset: 'assets',
  folder: 'folders',
  symlink: 'symlinks',
} as const satisfies Record<ListedFile['kind'], string>;

async function deleteAsListed(host: LocalFolderHost, item: ListedFile): Promise<number> {
  const response = await fetch(
    `${host.url}/v1/brains/local/${ROUTE_OF_KIND[item.kind]}/${encodeURIComponent(item.id)}`,
    { method: 'DELETE', headers: { 'openknowledge-connection-type': 'cli' } },
  );
  await response.body?.cancel();
  return response.status;
}

test('the listing lists a text file as the document the brain holds, so deleting each entry by its listed kind removes it', async () => {
  const files = {
    'page.md': '# Page\n',
    'raw.txt': 'local raw file\n',
    'separate-quartz.csv': 'separate,csv\n',
    'data.json': '{"a":1}\n',
    'logo.png': 'png-ish',
  };
  const { host, folder } = await bootFolder(files);

  const items = (await listed(host, { recursive: false })).filter((item) => item.kind !== 'folder');
  expect(items.map(entry).sort()).toEqual([
    'asset:logo.png',
    'document:data.json',
    'document:page',
    'document:raw.txt',
    'document:separate-quartz.csv',
  ]);
  for (const item of items) expect(await deleteAsListed(host, item), entry(item)).toBe(200);
  for (const path of Object.keys(files)) expect(existsSync(join(folder, path)), path).toBe(false);
});

test('the listing lists the folders, page and files of a skill folder and nothing else under dot folders', async () => {
  const { host } = await bootFolder({
    'page.md': '# Page\n',
    [`${SKILL}/SKILL.md`]: '---\nname: example\ndescription: An example skill\n---\n# Example\n',
    [`${SKILL}/scripts/run.sh`]: '#!/bin/sh\necho hello\n',
    [`${SKILL}/references/guide.md`]: '# Guide\n',
    '.agents/skills/loose.txt': 'not in a skill\n',
    '.claude/settings.json': '{}\n',
  });

  const skillContent = [
    'folder:.agents',
    'folder:.agents/skills',
    `folder:${SKILL}`,
    `folder:${SKILL}/references`,
    `document:${SKILL}/references/guide`,
    `folder:${SKILL}/scripts`,
    `document:${SKILL}/scripts/run.sh`,
    `document:${SKILL}/SKILL`,
  ].sort();
  expect(underDotFolders(await listed(host, { recursive: true }))).toEqual(skillContent);
  expect(
    (await listed(host, { recursive: false, folderPath: `${SKILL}/scripts` })).map(entry),
  ).toEqual([`document:${SKILL}/scripts/run.sh`]);
});

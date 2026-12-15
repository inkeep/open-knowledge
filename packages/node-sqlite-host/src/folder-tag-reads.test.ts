import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const POLL = { timeout: 15_000, interval: 50 };

interface TagEntry {
  name: string;
  count: number;
  isLeaf: boolean;
}

interface TaggedDocuments {
  items: Array<{ path: string; matchingTags: string[] }>;
  truncated: boolean;
}

let root: string;
let host: LocalFolderHost;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-tags-')));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'alpha.md'), '#proj/team #standalone\n');
  await writeFile(join(folder, 'beta.md'), '#proj\n');
  host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
  });
});

afterAll(async () => {
  try {
    await host?.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function v1<T>(path: string): Promise<T> {
  const response = await fetch(`${host.url}/v1/brains/local/${path}`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as T;
}

async function indexedTags(): Promise<TagEntry[]> {
  const { items } = await v1<{ items: TagEntry[] }>('tags');
  return items.toSorted((left, right) => left.name.localeCompare(right.name));
}

test('the tag list counts each tag with its descendants and flags the leaves', async () => {
  await expect.poll(indexedTags, POLL).toEqual([
    { name: 'proj', count: 2, isLeaf: false },
    { name: 'proj/team', count: 1, isLeaf: true },
    { name: 'standalone', count: 1, isLeaf: true },
  ]);
});

test('tagged documents decode an encoded slash in the tag name', async () => {
  await expect.poll(indexedTags, POLL).toHaveLength(3);
  const tagged = await v1<TaggedDocuments>(
    `tags/documents?name=${encodeURIComponent('proj/team')}`,
  );
  expect(tagged.items.map((doc) => [doc.path, doc.matchingTags])).toEqual([
    ['alpha.md', ['proj/team']],
  ]);
});

test('tagged documents are empty for a tag no document carries', async () => {
  await expect.poll(indexedTags, POLL).toHaveLength(3);
  const known = await v1<TaggedDocuments>('tags/documents?name=proj');
  expect(known.items.map((doc) => doc.path)).toEqual(['alpha.md', 'beta.md']);
  const unknown = await v1<TaggedDocuments>('tags/documents?name=nope');
  expect(unknown).toEqual({ items: [], nextCursor: null });
});

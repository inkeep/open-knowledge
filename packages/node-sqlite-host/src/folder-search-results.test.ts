import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SearchResultEntrySchema } from '@inkeep/openknowledge-core';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { testAuthorityRegistryPath } from '../../../test-support/server-authority-registry.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const POLL = { timeout: 30_000, interval: 100 };
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const REEF_FILES = ['reef-1.png', 'reef-2.png', 'reef-3.png', 'reef-4.png', 'reef-5.png'];
const BRIDGE_MARKDOWN = '# Bridge\n\nObserver bridge keeps CRDT views synchronized.\n';

interface SearchRow {
  id: string;
  kind: string;
  path: string;
  snippet: string | null;
}

let root: string;
let host: LocalFolderHost;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-search-results-')));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'folder');
  const files: Record<string, string | Buffer> = {
    '.openknowledge/config.yml': '',
    'architecture/overview.md': '# System Overview\n',
    'api.md': '# API\n',
    'bridge.md': BRIDGE_MARKDOWN,
    'assets/logo.png': PNG,
    'packages/server/src/server-factory.ts': 'export {};\n',
    'diagram.png': PNG,
    '.changeset/release.md': '# Release\n\nChangeset notes.\n',
    '__system__.md': '# Project System\n',
    'project-notes.md': '# Project Notes\n',
    ...Object.fromEntries(REEF_FILES.map((name) => [name, PNG])),
  };
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(folder, path, '..'), { recursive: true });
    await writeFile(join(folder, path), content);
  }
  host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    configHomeDir: join(root, 'home'),
    authorityRegistryPath: testAuthorityRegistryPath,
    skillsHome: join(root, 'home'),
    port: 0,
  });
});

afterAll(async () => {
  try {
    await host?.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function search(body: Record<string, unknown>): Promise<SearchRow[]> {
  const response = await fetch(`${host.url}/v1/brains/local/search`, {
    method: 'QUERY',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify(body),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { items: SearchRow[] }).items;
}

function pathsOfKind(rows: readonly SearchRow[], kind: string): string[] {
  return rows.filter((row) => row.kind === kind).map((row) => row.path);
}

test('the omnibar answers folders and pages whose names match', async () => {
  await expect
    .poll(
      async () =>
        (await search({ query: 'arch', intent: 'omnibar' })).map(
          (row) => `${row.kind}:${row.path}`,
        ),
      POLL,
    )
    .toEqual(['folder:architecture', 'document:architecture/overview.md']);
});

test('relevance ranking lists every matching file while navigation ranking caps them', async () => {
  await expect
    .poll(
      async () =>
        pathsOfKind(
          await search({ query: 'reef', intent: 'full_text', ranking: 'relevance' }),
          'asset',
        ),
      POLL,
    )
    .toEqual(REEF_FILES);

  const navigation = await search({ query: 'reef', intent: 'full_text', ranking: 'navigation' });
  expect(pathsOfKind(navigation, 'asset')).toEqual(REEF_FILES.slice(0, 3));
});

test('a folder holding only files is a folder result, and part of a path finds a deeper folder', async () => {
  await expect
    .poll(
      async () => pathsOfKind(await search({ query: 'assets', intent: 'omnibar' }), 'folder'),
      POLL,
    )
    .toContain('assets');
  await expect
    .poll(
      async () => pathsOfKind(await search({ query: 'server/src', intent: 'omnibar' }), 'folder'),
      POLL,
    )
    .toContain('packages/server/src');
});

test('a file that is not a page is an asset result with no snippet', async () => {
  let hit: SearchRow | undefined;
  await expect
    .poll(async () => {
      hit = (await search({ query: 'diagram.png', intent: 'omnibar' })).find(
        (row) => row.path === 'diagram.png',
      );
      return hit?.kind;
    }, POLL)
    .toBe('asset');
  expect(hit?.snippet).toBeNull();
  expect(hit?.id).toMatch(/^ast_/);
});

test('a full-text match on page content carries a snippet of the matching text', async () => {
  const hit = await vi.waitFor(async () => {
    const [row] = await search({ query: 'crdt', intent: 'full_text' });
    expect(row).toMatchObject({ kind: 'document', snippet: expect.stringContaining('CRDT') });
    return row;
  }, POLL);
  expect(hit).toMatchObject({ path: 'bridge.md' });
  const metadata = await fetch(`${host.url}/v1/brains/local/documents/lookup?path=bridge.md`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(metadata.status, await metadata.clone().text()).toBe(200);
  expect(hit.id).toBe(z.object({ id: z.string() }).parse(await metadata.json()).id);
});

test('a Markdown search hit opens through exec on /brain-mcp', async ({ onTestFinished }) => {
  const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, fetch);
  onTestFinished(() => client.close());

  const hit = await vi.waitFor(async () => {
    const result = await client.callTool({ name: 'search', arguments: { query: 'CRDT' } });
    const rows = z
      .union([
        z.object({ items: z.array(z.unknown()) }).transform(({ items }) => items),
        z.object({ results: z.array(z.unknown()) }).transform(({ results }) => results),
      ])
      .parse(result.structuredContent);
    const page = SearchResultEntrySchema.parse(rows[0]);
    expect(page).toMatchObject({ kind: 'document', title: 'Bridge' });
    return page;
  }, POLL);

  expect(['bridge', 'bridge.md']).toContain(hit.path);
  const read = await client.callTool({ name: 'exec', arguments: { command: `cat ${hit.path}` } });
  expect(read.structuredContent).toMatchObject({ exitCode: 0, stdout: BRIDGE_MARKDOWN });
  expect(hit.path).toBe('bridge.md');
});

test('a page under a dot folder is found by the omnibar', async () => {
  await expect
    .poll(
      async () => pathsOfKind(await search({ query: 'release', intent: 'omnibar' }), 'document'),
      POLL,
    )
    .toContain('.changeset/release.md');
});

test('the system document never becomes a search result, and a file named __system__.md is an ordinary page', async () => {
  let pages: string[] = [];
  await expect
    .poll(async () => {
      pages = pathsOfKind(await search({ query: 'project', intent: 'omnibar' }), 'document');
      return pages;
    }, POLL)
    .toContain('project-notes.md');
  expect(pages).not.toContain('__system__');
  expect(pages).toContain('__system__.md');
});

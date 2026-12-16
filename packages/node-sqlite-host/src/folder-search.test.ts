import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { SearchProjection } from '@inkeep/openknowledge-sqlite-storage/search-projection';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { testAuthorityRegistryPath } from '../../../test-support/server-authority-registry.test-helper.ts';
import * as linkUpkeep from './link-upkeep.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const POLL = { timeout: 20_000, interval: 100 };
const AGENT = 'agent-t8';

let root: string;
let host: LocalFolderHost;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-search-')));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  folder = join(root, 'folder');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await mkdir(join(folder, 'birds'));
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'birds', 'pelican.md'), '# Pelican\n\nA pouch for scooping fish.\n');
  await writeFile(join(folder, 'heron.md'), '# Heron\n\nWades in the shallows.\n');
  host = await startHost();
});

function startHost(): Promise<LocalFolderHost> {
  return startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    configHomeDir: join(root, 'home'),
    authorityRegistryPath: testAuthorityRegistryPath,
    skillsHome: join(root, 'home'),
    port: 0,
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  try {
    await host?.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

let folder: string;

async function search(query: string): Promise<{ ready: boolean; paths?: string[] }> {
  const response = await fetch(`${host.url}/v1/brains/local/search`, {
    method: 'QUERY',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ query }),
  });
  if (response.status === 503) {
    expect(await response.json()).toMatchObject({ code: 'DERIVED_INDEX_BUILDING' });
    return { ready: false };
  }
  expect(response.status, await response.clone().text()).toBe(200);
  const body = (await response.json()) as { items: { path: string }[] };
  return { ready: true, paths: body.items.map((result) => result.path) };
}

test('imported documents and later edits become searchable on the folder host', async () => {
  await expect
    .poll(() => search('scooping'), POLL)
    .toEqual({ ready: true, paths: ['birds/pelican.md'] });
  await expect.poll(async () => (await search('shallows')).paths, POLL).toEqual(['heron.md']);

  const session = await host.runtime.application.sessionManager.getSession('heron.md', AGENT, {
    displayName: 'T8 agent',
    colorSeed: AGENT,
  });
  const source = session.dc.document.getText('source');
  session.dc.document.transact(
    () => source.insert(source.length, '\nNests in a rookery.\n'),
    session.origin,
  );

  await expect.poll(async () => (await search('rookery')).paths, POLL).toContain('heron.md');
});

function withBrainDb<T>(read: (db: DatabaseSync) => T): Promise<T> {
  const brains = join(root, 'state', 'brains');
  return readdir(brains, { recursive: true }).then((paths) => {
    const stored = paths.filter((path) => path.endsWith('project.sqlite'));
    expect(stored).toHaveLength(1);
    const db = new DatabaseSync(join(brains, stored[0] ?? ''));
    try {
      return read(db);
    } finally {
      db.close();
    }
  });
}

test('after a restart, search says it is not ready while indexing owed from before the restart is still queued', async () => {
  await expect.poll(() => search('shallows'), POLL).toEqual({ ready: true, paths: ['heron.md'] });
  await host.close();
  await withBrainDb((db) =>
    db
      .prepare(
        `INSERT INTO search_jobs (doc_id, epoch, through_seq, generation, available_at, attempts)
         SELECT doc_id, epoch, seq, 'owed-before-restart', ?, 1 FROM search_documents`,
      )
      .run(Date.now()),
  );
  const released = Promise.withResolvers<void>();
  const alarm = SearchProjection.prototype.alarm;
  const held = vi.spyOn(SearchProjection.prototype, 'alarm').mockImplementation(async function (
    this: SearchProjection,
  ) {
    await released.promise;
    return alarm.call(this);
  });

  host = await startHost();
  await expect.poll(() => held.mock.calls.length, POLL).toBeGreaterThan(0);

  expect(await search('shallows')).toMatchObject({ ready: false });
  released.resolve();
  await expect.poll(() => search('shallows'), POLL).toEqual({ ready: true, paths: ['heron.md'] });
});

test('after a restart, search turns ready even when its first check for owed indexing fails', async () => {
  await expect.poll(() => search('shallows'), POLL).toEqual({ ready: true, paths: ['heron.md'] });
  await host.close();
  const owes = vi
    .spyOn(SearchProjection.prototype, 'owesIndexing')
    .mockRejectedValueOnce(new Error('database is locked'));

  host = await startHost();
  await expect.poll(() => owes.mock.calls.length, POLL).toBeGreaterThan(0);

  await expect.poll(() => search('shallows'), POLL).toEqual({ ready: true, paths: ['heron.md'] });
  expect(owes.mock.calls.length).toBeGreaterThan(1);
});

async function omnibar(query: string): Promise<{ path: string; title: string }[]> {
  const response = await fetch(`${host.url}/v1/brains/local/search`, {
    method: 'QUERY',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ query, intent: 'omnibar' }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { items: { path: string; title: string }[] }).items;
}

test('the omnibar finds a page imported from disk by its heading', async () => {
  await expect
    .poll(() => omnibar('Heron'), POLL)
    .toContainEqual(expect.objectContaining({ path: 'heron.md', title: 'Heron' }));
});

test('a page stored without a search entry is indexed at the next boot', async () => {
  await expect
    .poll(() => omnibar('Heron'), POLL)
    .toContainEqual(expect.objectContaining({ title: 'Heron' }));
  await host.close();
  const brains = join(root, 'state', 'brains');
  const stored = (await readdir(brains, { recursive: true })).filter((path) =>
    path.endsWith('project.sqlite'),
  );
  expect(stored).toHaveLength(1);
  const db = new DatabaseSync(join(brains, stored[0] ?? ''));
  try {
    db.exec('DELETE FROM search_documents; DELETE FROM search_jobs; DELETE FROM doc_md_heads;');
  } finally {
    db.close();
  }

  host = await startHost();

  await expect
    .poll(() => omnibar('Heron'), POLL)
    .toContainEqual(expect.objectContaining({ path: 'heron.md', title: 'Heron' }));
});

test('the omnibar follows a disk heading edit merged into an agent-edited page', async () => {
  await expect
    .poll(() => omnibar('Heron'), POLL)
    .toContainEqual(expect.objectContaining({ title: 'Heron' }));
  const session = await host.runtime.application.sessionManager.getSession('heron.md', AGENT, {
    displayName: 'T8 agent',
    colorSeed: AGENT,
  });
  const source = session.dc.document.getText('source');
  session.dc.document.transact(
    () => source.insert(source.length, '\nNests in a rookery.\n'),
    session.origin,
  );
  await expect.poll(async () => (await search('rookery')).paths, POLL).toContain('heron.md');

  await writeFile(join(folder, 'heron.md'), '# Grey wader\n\nWades in the shallows.\n');

  await expect
    .poll(() => omnibar('Grey wader'), POLL)
    .toContainEqual(expect.objectContaining({ path: 'heron.md', title: 'Grey wader' }));
});

test('the omnibar follows a heading edited on disk', async () => {
  await expect
    .poll(() => omnibar('Heron'), POLL)
    .toContainEqual(expect.objectContaining({ title: 'Heron' }));

  await writeFile(join(folder, 'heron.md'), '# Grey wader\n\nWades in the shallows.\n');

  await expect
    .poll(() => omnibar('Grey wader'), POLL)
    .toContainEqual(expect.objectContaining({ path: 'heron.md', title: 'Grey wader' }));
});

test('a page that appears on disk after the index drains becomes searchable', async () => {
  await expect.poll(async () => (await search('shallows')).ready, POLL).toBe(true);

  await writeFile(join(folder, 'flamingo.md'), '# Pink wader\n\nFilters brine shrimp.\n');

  await expect.poll(async () => (await search('brine')).paths, POLL).toEqual(['flamingo.md']);
  await expect
    .poll(() => omnibar('Pink wader'), POLL)
    .toContainEqual(expect.objectContaining({ path: 'flamingo.md', title: 'Pink wader' }));
});

test('drains background search and link jobs after a delayed Trash restore', async () => {
  await host.close();
  type IndexWake = {
    handle: ReturnType<typeof setTimeout>;
    fired: boolean;
    started: boolean;
    finished: boolean;
  };
  const activeWake = new AsyncLocalStorage<IndexWake>();
  const setNativeTimeout = globalThis.setTimeout;
  const clearedTimers = vi.spyOn(globalThis, 'clearTimeout');
  const indexTimers: IndexWake[] = [];
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
    const origin = new Error().stack
      ?.replaceAll('\\', '/')
      .split('\n')
      .find(
        (frame) =>
          frame.includes('/packages/') &&
          frame.includes('/src/') &&
          !frame.includes('/folder-search.test.ts:'),
      );
    if (!origin?.includes('/node-sqlite-host/src/folder-search.ts:')) {
      return setNativeTimeout(callback, delay, ...args);
    }
    const wake: IndexWake = {
      fired: false,
      started: false,
      finished: false,
      handle: setNativeTimeout(
        function (this: ReturnType<typeof setTimeout>, ...params) {
          wake.fired = true;
          activeWake.run(wake, () => callback.apply(this, params));
        },
        delay,
        ...args,
      ),
    };
    indexTimers.push(wake);
    return wake.handle;
  });
  const runLinkPass = linkUpkeep.runLinkPass;
  const linkWorkSeeded = Promise.withResolvers<void>();
  let restoring = false;
  vi.spyOn(linkUpkeep, 'runLinkPass').mockImplementation(async (...args) => {
    if (restoring) await linkWorkSeeded.promise;
    const due = await runLinkPass(...args);
    const wake = activeWake.getStore();
    if (wake) wake.finished = true;
    return due;
  });

  host = await startHost();
  const db = host.localBrain.project.db;
  const runQuery = db.query.bind(db);
  vi.spyOn(db, 'query').mockImplementation(<R>(text: string, params?: readonly unknown[]) => {
    const wake = activeWake.getStore();
    if (wake) wake.started = true;
    return runQuery<R>(text, params);
  });
  await expect.poll(() => search('shallows'), POLL).toEqual({ ready: true, paths: ['heron.md'] });
  await db.query('CREATE TEMP TABLE observed_search_jobs (doc_id TEXT, attempts INTEGER)');
  await db.query(`CREATE TEMP TRIGGER observe_search_enqueue AFTER INSERT ON search_jobs
    BEGIN
      INSERT INTO observed_search_jobs VALUES (NEW.doc_id, NEW.attempts);
    END`);

  const api = `${host.url}/v1/brains/local`;
  const headers = { 'content-type': 'application/json' };
  const lookup = await fetch(
    `${api}/documents/lookup?${new URLSearchParams({ path: 'birds/pelican.md' })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  expect(lookup.status, await lookup.clone().text()).toBe(200);
  const { id: pelicanId } = z.object({ id: z.string() }).parse(await lookup.json());
  const finishedWakes = () => indexTimers.filter((wake) => wake.finished).length;
  const finishedBeforeDelete = finishedWakes();
  const deleted = await fetch(`${api}/documents/${encodeURIComponent(pelicanId)}`, {
    method: 'DELETE',
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(deleted.status, await deleted.clone().text()).toBe(200);
  const {
    trashEntry: { id: trashEntryId },
  } = z.object({ trashEntry: z.object({ id: z.string() }) }).parse(await deleted.json());
  await expect
    .poll(() => {
      const pendingWake = indexTimers.some(
        (wake) =>
          !wake.fired && !clearedTimers.mock.calls.some(([handle]) => handle === wake.handle),
      );
      return {
        completedWake: finishedWakes() > finishedBeforeDelete,
        pendingWake,
        runningWake: indexTimers.some((wake) => wake.started && !wake.finished),
      };
    }, POLL)
    .toEqual({ completedWake: true, pendingWake: false, runningWake: false });

  restoring = true;
  try {
    const wakesBeforeRestore = indexTimers.length;
    const restored = await fetch(`${api}/trash/${encodeURIComponent(trashEntryId)}/restore`, {
      method: 'POST',
      headers: { 'openknowledge-connection-type': 'cli', ...headers },
      body: '{}',
    });
    expect(restored.status, await restored.text()).toBe(200);
    expect(indexTimers.length).toBeGreaterThan(wakesBeforeRestore);

    await writeFile(
      join(folder, 'flamingo.md'),
      '# Pink wader\n\nFilters brine shrimp. See [[heron]].\n',
    );
    await host.localBrain.files.reconcile();

    const searchEnqueues = await db.query<{ name: string; attempts: number }>(
      'SELECT name, attempts FROM observed_search_jobs JOIN docs USING (doc_id)',
    );
    expect(searchEnqueues.rows).toContainEqual({ name: 'flamingo.md', attempts: 0 });

    const now = db.now();
    const links = await db.query(
      `INSERT INTO link_resolve_queue (source_id, enqueued_at, available_at)
       SELECT id, ?, ? FROM lg_doc WHERE name = ? RETURNING source_id`,
      [now, now, 'heron.md'],
    );
    expect(links.rowCount).toBe(1);
  } finally {
    linkWorkSeeded.resolve();
  }
  await expect
    .poll(
      async () => ({
        search: (
          await db.query<{ name: string; attempts: number }>(
            'SELECT name, attempts FROM search_jobs JOIN docs USING (doc_id)',
          )
        ).rows,
        links: (await db.query('SELECT attempts FROM link_resolve_queue')).rows,
      }),
      POLL,
    )
    .toEqual({ search: [], links: [] });
});

test('a document an agent creates with content after the index drains becomes searchable', async () => {
  await expect.poll(async () => (await search('shallows')).ready, POLL).toBe(true);

  const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, fetch);
  try {
    const written = await client.callTool({
      name: 'exec',
      arguments: {
        command: "printf '# Little white wader\\n\\nStalks the saltmarsh at dawn.\\n' > egret.md",
      },
    });
    expect(written.isError, JSON.stringify(written)).not.toBe(true);
  } finally {
    await client.close();
  }

  await expect.poll(async () => (await search('saltmarsh')).paths, POLL).toEqual(['egret.md']);
  await expect
    .poll(() => omnibar('Little white wader'), POLL)
    .toContainEqual(expect.objectContaining({ path: 'egret.md', title: 'Little white wader' }));
});

test('the folder host names its search provider in the connection config', async () => {
  const response = await fetch(`${host.url}/v1/brains/local/bootstrap`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(response.status, await response.clone().text()).toBe(200);
  expect(await response.json()).toMatchObject({
    runtimeProfile: 'store-backed',
    searchProvider: 'sqlite-fts5',
  });
});

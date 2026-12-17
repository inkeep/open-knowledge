import { mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { FilePageSchema } from '@inkeep/openknowledge-core/schemas/api';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { SearchProjection } from '@inkeep/openknowledge-sqlite-storage/search-projection';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { testAuthorityRegistryPath } from '../../../test-support/server-authority-registry.test-helper.ts';
import { documentPathOf } from './files-listing.test-helper.ts';
import { holdFirstOpenCheck, nextAdmission } from './first-open-window.test-helper.ts';
import {
  type LocalFolderBrain,
  type LocalFolderHost,
  startLocalFolderBrain,
  startLocalFolderHost,
} from './local-folder.ts';

const POLL = { timeout: 20_000, interval: 100 };

let root: string;
let folder: string;
let brain: LocalFolderBrain | undefined;
let host: LocalFolderHost | undefined;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ok-serve-first-')));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  folder = join(root, 'folder');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'heron.md'), '# Heron\n\nWades in the shallows.\n');
  await writeFile(join(folder, 'pelican.md'), '# Pelican\n\nA pouch for scooping fish.\n');
});

afterEach(async () => {
  vi.restoreAllMocks();
  try {
    await brain?.close();
    await host?.close();
  } finally {
    brain = undefined;
    host = undefined;
    await rm(root, { recursive: true, force: true });
  }
});

async function withBrainDb<T>(read: (db: DatabaseSync) => T): Promise<T> {
  const brains = join(root, 'state', 'brains');
  const stored = (await readdir(brains, { recursive: true })).filter((path) =>
    path.endsWith('project.sqlite'),
  );
  expect(stored).toHaveLength(1);
  const db = new DatabaseSync(join(brains, stored[0] ?? ''));
  try {
    return read(db);
  } finally {
    db.close();
  }
}

const mirroredPages = () =>
  withBrainDb(
    (db) => (db.prepare('SELECT COUNT(*) AS n FROM doc_md_heads').get() as { n: number }).n,
  );

async function search(send: (request: Request) => Promise<Response>, base: string, query: string) {
  const response = await send(
    new Request(`${base}/v1/brains/local/search`, {
      method: 'QUERY',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({ query }),
    }),
  );
  if (response.status === 503) {
    expect(await response.json()).toMatchObject({ code: 'DERIVED_INDEX_BUILDING' });
    return { ready: false };
  }
  const body = (await response.json()) as { items: { path: string }[] };
  return { ready: true, paths: body.items.map((result) => result.path) };
}

test('a first boot brains search and stored heads only once the host is serving', async () => {
  const alarm = vi.spyOn(SearchProjection.prototype, 'alarm');
  const queued = vi.spyOn(SearchProjection, 'queueUnindexedBatch');
  const serving = Promise.withResolvers<void>();
  brain = await startLocalFolderBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: testAuthorityRegistryPath,
    skillsHome: join(root, 'home'),
    serving: serving.promise,
  });
  const running = brain;
  let maintained = false;
  void running.runtime.maintenance.then(() => {
    maintained = true;
  });
  await sleep(1_000);

  expect(alarm).not.toHaveBeenCalled();
  expect(queued).not.toHaveBeenCalled();
  expect(maintained).toBe(false);

  serving.resolve();

  await expect
    .poll(() => search((request) => running.fetch(request), 'http://127.0.0.1', 'shallows'), POLL)
    .toEqual({ ready: true, paths: ['heron.md'] });
  await running.runtime.maintenance;
  expect(alarm).toHaveBeenCalled();
  expect(queued).toHaveBeenCalled();
  await running.close();
  brain = undefined;
  expect(await mirroredPages()).toBe(2);
});

test('a serving host lists its pages and leaves background indexing for its grace period', async () => {
  const alarm = vi.spyOn(SearchProjection.prototype, 'alarm');
  host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: testAuthorityRegistryPath,
    skillsHome: join(root, 'home'),
    port: 0,
    backgroundWorkGraceMs: 60_000,
  });
  let maintained = false;
  void host.runtime.maintenance.then(() => {
    maintained = true;
  });

  const listing = await fetch(
    `${host.url}/v1/brains/local/files?recursive=true&kind=document&limit=5000`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );

  expect(listing.status, await listing.clone().text()).toBe(200);
  const listed = FilePageSchema.parse(await listing.json())
    .items.flatMap((item) => documentPathOf(item) ?? [])
    .sort();
  expect(listed).toEqual(['heron', 'pelican']);
  expect(alarm).not.toHaveBeenCalled();
  expect(maintained).toBe(false);
});

test('a first open lists each page by its own title and size while it checks its import', async () => {
  await writeFile(
    join(folder, 'stork.md'),
    '---\ntitle: White Stork\nicon: bird\n---\n\nNests on rooftops.\n',
  );
  const check = holdFirstOpenCheck();
  host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: testAuthorityRegistryPath,
    skillsHome: join(root, 'home'),
    port: 0,
  });
  const opening = host;
  const sizeOf = async (file: string) => (await stat(join(folder, file))).size;
  try {
    await check.checking;
    const listing = await fetch(`${opening.url}/v1/brains/local/files?recursive=true&limit=5000`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(listing.status, await listing.clone().text()).toBe(200);
    const items = FilePageSchema.parse(await listing.json()).items;

    expect(
      Object.fromEntries(
        items.flatMap((item) =>
          item.kind === 'document'
            ? [[documentPathOf(item), { title: item.title, size: item.size }]]
            : [],
        ),
      ),
    ).toEqual({
      heron: { title: 'Heron', size: await sizeOf('heron.md') },
      pelican: { title: 'Pelican', size: await sizeOf('pelican.md') },
      stork: { title: 'White Stork', size: await sizeOf('stork.md') },
    });
  } finally {
    check.release();
  }
  await opening.opening;
});

async function heronId(send: (request: Request) => Promise<Response>): Promise<string> {
  const lookup = await send(
    new Request('http://127.0.0.1/v1/brains/local/documents/lookup?path=heron.md', {
      headers: { 'openknowledge-connection-type': 'cli', origin: 'http://127.0.0.1' },
    }),
  );
  expect(lookup.status, await lookup.clone().text()).toBe(200);
  const { id } = (await lookup.json()) as { id: string };
  return id;
}

function writeHeron(send: (request: Request) => Promise<Response>, id: string) {
  return send(
    new Request(
      `http://127.0.0.1/v1/brains/local/documents/${encodeURIComponent(id)}/content/write`,
      {
        method: 'POST',
        headers: {
          'openknowledge-connection-type': 'cli',
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
        },
        body: JSON.stringify({ content: '# Heron\n\nRewritten.\n', mode: 'append' }),
      },
    ),
  );
}

test('a first open that fails for a reason other than its import check closes the brain and refuses the writes it held', async () => {
  const check = holdFirstOpenCheck();
  brain = await startLocalFolderBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: testAuthorityRegistryPath,
    skillsHome: join(root, 'home'),
    serving: Promise.resolve(),
  });
  const running = brain;
  await check.checking;
  const send = (request: Request) => running.fetch(request);
  const id = await heronId(send);
  const reached = nextAdmission(running.runtime.writeAdmission);
  const held = writeHeron(send, id);
  await reached;

  check.crash(new Error('The disk holding the project went away'));

  await expect(running.opening).rejects.toThrow('The disk holding the project went away');
  const refused = await held;
  const body = await refused.text();
  expect(refused.status, body).toBe(503);
  expect(JSON.parse(body)).toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: 'The server is shutting down.',
  });
  expect(await stat(join(folder, 'heron.md')).then((file) => file.size)).toBe(
    Buffer.byteLength('# Heron\n\nWades in the shallows.\n'),
  );
});

test('a host restarted in the middle of projecting lists every page by its own title before it projects, and finishes the projection it owed once serving', async () => {
  host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: testAuthorityRegistryPath,
    skillsHome: join(root, 'home'),
    port: 0,
  });
  const first = host;
  await expect
    .poll(() => search(fetch, first.url, 'scooping'), POLL)
    .toEqual({ ready: true, paths: ['pelican.md'] });
  await host.close();
  host = undefined;
  await writeFile(join(folder, 'pelican.md'), '# Brown Pelican\n\nA pouch for scooping fish.\n');
  await withBrainDb((db) => {
    db.exec(`DELETE FROM doc_md_chunks; DELETE FROM doc_md_heads; DELETE FROM search_documents;
      DELETE FROM search_jobs; UPDATE brains SET search_initialized = 1;`);
    db.prepare(
      `INSERT INTO search_jobs (doc_id, epoch, through_seq, generation, available_at, attempts)
       SELECT d.doc_id, d.current_epoch, 0, 'claimed-before-restart', ?, 1 FROM docs d
       WHERE d.deleted_at IS NULL AND EXISTS (SELECT 1 FROM doc_log_state s WHERE s.doc_id = d.doc_id)`,
    ).run(Date.now());
  });
  const alarm = vi.spyOn(SearchProjection.prototype, 'alarm');
  const serving = Promise.withResolvers<void>();
  brain = await startLocalFolderBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: testAuthorityRegistryPath,
    skillsHome: join(root, 'home'),
    serving: serving.promise,
  });
  const restarted = brain;
  const send = (request: Request) => restarted.fetch(request);
  let maintained = false;
  void restarted.runtime.maintenance.then(() => {
    maintained = true;
  });

  const listing = await send(
    new Request('http://127.0.0.1/v1/brains/local/files?recursive=true&limit=5000', {
      headers: { 'openknowledge-connection-type': 'cli' },
    }),
  );
  expect(listing.status, await listing.clone().text()).toBe(200);
  const entries = FilePageSchema.parse(await listing.json()).items;
  expect(
    Object.fromEntries(
      entries.flatMap((entry) => {
        const documentPath = documentPathOf(entry);
        return entry.kind === 'document' && (documentPath === 'heron' || documentPath === 'pelican')
          ? [[documentPath, entry.title]]
          : [];
      }),
    ),
  ).toEqual({ heron: 'Heron', pelican: 'Brown Pelican' });
  expect((await search(send, 'http://127.0.0.1', 'shallows')).ready).toBe(false);
  expect(alarm).not.toHaveBeenCalled();
  expect(maintained).toBe(false);

  serving.resolve();

  await expect
    .poll(() => search(send, 'http://127.0.0.1', 'shallows'), POLL)
    .toEqual({ ready: true, paths: ['heron.md'] });
  await restarted.runtime.maintenance;
  await restarted.close();
  brain = undefined;
  expect(await mirroredPages()).toBe(2);
});

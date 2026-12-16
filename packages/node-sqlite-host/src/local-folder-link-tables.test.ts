import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { runLinkTablesBackfill } from '@inkeep/openknowledge-sqlite-storage/link-tables/backfill';
import { linkTablesReadiness } from '@inkeep/openknowledge-sqlite-storage/link-tables/readiness';
import { linkTablesReader } from '@inkeep/openknowledge-sqlite-storage/link-tables/reads';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { testAuthorityRegistryPath } from '../../../test-support/server-authority-registry.test-helper.ts';
import { type LocalFolderBrain, startLocalFolderBrain } from './local-folder.ts';

let root: string;
let folder: string;
let brain: LocalFolderBrain | undefined;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-link-tables-')));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  folder = join(root, 'folder');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
});

afterEach(async () => {
  try {
    await brain?.close();
  } finally {
    brain = undefined;
    await rm(root, { recursive: true, force: true });
  }
});

async function open(options: { readonly backgroundWork?: 'held' } = {}): Promise<void> {
  brain = await startLocalFolderBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: testAuthorityRegistryPath,
    skillsHome: join(root, 'home'),
    ...(options.backgroundWork === 'held' ? { serving: new Promise<void>(() => {}) } : {}),
  });
}

async function close(): Promise<void> {
  const running = brain;
  brain = undefined;
  await running?.close();
}

function running(): LocalFolderBrain {
  if (brain === undefined) throw new Error('the folder host is not open');
  return brain;
}

async function rows<T>(sql: string): Promise<T[]> {
  return (await running().localBrain.project.db.query<T>(sql)).rows;
}

async function readiness(): Promise<string> {
  const { db } = running().localBrain.project;
  const state = await db.transaction((tx) => linkTablesReadiness(tx, db.now()));
  return state.kind === 'ready' ? 'ready' : state.condition;
}

async function backlinkSources(...targets: string[]): Promise<Record<string, string[]>> {
  const { db, projectId: brainId } = running().localBrain.project;
  return db.transaction((tx) => {
    const reader = linkTablesReader(tx, brainId);
    return Object.fromEntries(
      targets.map((target) => [
        target,
        reader
          .backlinks(target)
          .answer.map((entry) => entry.source)
          .sort(),
      ]),
    );
  });
}

async function backfillSaved(): Promise<boolean> {
  return (await rows("SELECT 1 FROM lg_state WHERE key = 'backfill'")).length === 1;
}

const PAGES = 300;
const MOVED = 300;
const pageName = (index: number): string => `page-${String(index).padStart(4, '0')}`;
const pagePath = (index: number): string => `${pageName(index)}.md`;

test('pages written on disk before the folder host opens drain into ready link tables', async () => {
  await writeFile(join(folder, 'heron.md'), '# Heron\n\nSee [[pelican]] and [[egret]].\n');
  await writeFile(join(folder, 'egret.md'), '# Egret\n\nOften near [[pelican]].\n');
  await writeFile(join(folder, 'pelican.md'), '# Pelican\n\nA pouch for scooping fish.\n');
  await open();

  await expect
    .poll(() => backlinkSources('pelican.md', 'egret.md', 'heron.md'), { timeout: 15_000 })
    .toEqual({
      'pelican.md': ['egret.md', 'heron.md'],
      'egret.md': ['heron.md'],
      'heron.md': [],
    });
  await expect.poll(readiness, { timeout: 15_000 }).toBe('ready');
}, 60_000);

test('a backfill cut short by a restart resumes from its saved cursor and builds the link tables', async () => {
  for (let index = 0; index < PAGES; index++)
    await writeFile(
      join(folder, `${pageName(index)}.md`),
      `# Page ${index}\n\nSee [[hub]] and [[${pageName((index + 1) % PAGES)}]].\n`,
    );
  await writeFile(join(folder, 'hub.md'), '# Hub\n');
  await open();
  await expect
    .poll(async () => (await backlinkSources('hub.md'))['hub.md']?.length, { timeout: 30_000 })
    .toBe(PAGES);
  await expect.poll(readiness, { timeout: 30_000 }).toBe('ready');
  await close();

  await open({ backgroundWork: 'held' });
  const { db } = running().localBrain.project;
  await db.query("UPDATE lg_state SET value = '0' WHERE key = 'built_version'");
  const cutShort = await runLinkTablesBackfill(db, { budgetMs: 0 });
  expect({
    steps: cutShort.steps.map((step) => step.kind),
    settled: cutShort.settled,
    saved: await backfillSaved(),
    readiness: await readiness(),
  }).toEqual({ steps: ['cataloged'], settled: false, saved: true, readiness: 'backfill' });
  await db.query('DELETE FROM lg_edge');
  expect((await backlinkSources('hub.md'))['hub.md']).toEqual([]);
  await close();

  await open();
  await expect.poll(readiness, { timeout: 30_000 }).toBe('ready');
  expect(await backfillSaved()).toBe(false);
  const linked = await backlinkSources('hub.md', pagePath(0), pagePath(PAGES - 1));
  expect({
    hub: linked['hub.md']?.length,
    first: linked[pagePath(0)],
    last: linked[pagePath(PAGES - 1)],
  }).toEqual({ hub: PAGES, first: [pagePath(PAGES - 1)], last: [pagePath(PAGES - 2)] });
}, 120_000);

test('link re-resolution a folder rename leaves split into chunks drains after a restart and points backlinks at the new paths', async () => {
  await mkdir(join(folder, 'birds'));
  for (let index = 0; index < MOVED; index++)
    await writeFile(join(folder, 'birds', `${pageName(index)}.md`), `# Bird ${index}\n`);
  await writeFile(
    join(folder, 'flock.md'),
    `# Flock\n\n${Array.from({ length: MOVED }, (_, index) => `[[${pageName(index)}]]`).join(' ')}\n`,
  );
  await open();
  await expect
    .poll(() => backlinkSources(`birds/${pagePath(0)}`), { timeout: 30_000 })
    .toEqual({ [`birds/${pagePath(0)}`]: ['flock.md'] });
  await expect.poll(readiness, { timeout: 30_000 }).toBe('ready');
  await close();

  await open({ backgroundWork: 'held' });
  const found = await running().fetch(
    new Request('http://127.0.0.1/v1/brains/local/folders/lookup?path=birds', {
      headers: { 'openknowledge-connection-type': 'cli' },
    }),
  );
  expect(found.status).toBe(200);
  const { id } = (await found.json()) as { id: string };
  const renamed = await running().fetch(
    new Request(`http://127.0.0.1/v1/brains/local/folders/${id}/move`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({ path: 'animals/birds' }),
    }),
  );
  expect(renamed.status, await renamed.text()).toBe(200);
  expect({
    pending: (await rows<{ kind: string }>('SELECT kind FROM link_resolve_pending')).map(
      (row) => row.kind,
    ),
    readiness: await readiness(),
  }).toEqual({ pending: ['keys'], readiness: 'resolve-queue' });
  await close();

  await open();
  await expect.poll(readiness, { timeout: 30_000 }).toBe('ready');
  expect(await rows('SELECT 1 FROM link_resolve_pending')).toEqual([]);
  expect(
    await backlinkSources(
      `animals/birds/${pagePath(0)}`,
      `animals/birds/${pagePath(MOVED - 1)}`,
      `birds/${pagePath(0)}`,
    ),
  ).toEqual({
    [`animals/birds/${pagePath(0)}`]: ['flock.md'],
    [`animals/birds/${pagePath(MOVED - 1)}`]: ['flock.md'],
    [`birds/${pagePath(0)}`]: [],
  });
}, 120_000);

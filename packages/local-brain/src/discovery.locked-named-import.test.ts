import { type ChildProcessByStdio, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { inspectLocalStore } from '@inkeep/openknowledge-sqlite-storage/local-store-inspector';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { aliasClaimOwner, recordImportedBrain } from './brain-metadata.ts';
import {
  backfillLocalBrainMetadata,
  type CheckedImport,
  listLocalBrainRecords,
  localBrainCheck,
  localBrainEntry,
  localBrainNameCandidates,
  localBrainsRoot,
} from './discovery.ts';
import { openLocalBrain } from './open.ts';
import { brainDatabasePath } from './state-root.ts';

vi.mock('@inkeep/openknowledge-sqlite-storage/local-store-inspector', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@inkeep/openknowledge-sqlite-storage/local-store-inspector')
    >();
  return { ...actual, inspectLocalStore: vi.fn(actual.inspectLocalStore) };
});

const HOLD_DATABASE = `
import { DatabaseSync } from 'node:sqlite';
const database = new DatabaseSync(process.env.OK_TEST_HELD_DATABASE);
database.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE held_by_the_test (held INTEGER)');
process.stdin.on('end', () => database.close());
process.stdin.resume();
process.stdout.write('held\\n');
`;

type Holder = ChildProcessByStdio<Writable, Readable, null>;

let base: string;
let stateRoot: string;
const holders: { readonly holder: Holder; readonly exited: Promise<unknown> }[] = [];

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'ok-locked-named-import-')));
  stateRoot = join(base, 'state');
  await mkdir(stateRoot);
});

afterEach(async () => {
  for (const { holder, exited } of holders.splice(0)) {
    holder.stdin.end();
    await exited;
  }
  await rm(base, { recursive: true, force: true });
});

async function importedFolder(name: string): Promise<{ projectId: string; folder: string }> {
  const folder = join(base, name);
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'note.md'), `# ${name}\n`);
  const brain = await openLocalBrain({ projectDir: folder, folder, stateRoot });
  brain.close();
  return { projectId: brain.projectId, folder };
}

async function holdDatabase(database: string, signal: AbortSignal) {
  const holder = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--input-type=module', '--eval', HOLD_DATABASE],
    {
      env: {
        OK_TEST_HELD_DATABASE: database,
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
      },
      stdio: ['pipe', 'pipe', 'inherit'],
      signal,
    },
  );
  const exited = new Promise((resolve) => holder.once('close', resolve));
  const closed = once(holder, 'close');
  holders.push({ holder, exited });
  const held = await Promise.race([
    once(holder.stdout, 'data').then(() => 'held' as const),
    closed.then(() => 'exited before holding the database' as const),
  ]);
  expect(held, 'the holder took the database lock').toBe('held');
  return {
    holding: () => holder.exitCode === null && holder.signalCode === null,
    release: async () => {
      holder.stdin.end();
      await closed;
    },
  };
}

const busyRecord = (brainId: string) =>
  listLocalBrainRecords({ stateRoot, whenDatabaseBusy: 'answer-at-once' }).find(
    (record) => record.projectId === brainId,
  );

function nameAsStartupDoes() {
  const checked = localBrainNameCandidates({ stateRoot }).flatMap(
    ({ projectId: brainId }): CheckedImport[] => {
      const check = localBrainCheck(brainId, {
        stateRoot,
        whenDatabaseBusy: 'answer-after-wait',
      });
      return check?.binding === undefined ? [] : [{ entry: check.entry, binding: check.binding }];
    },
  );
  return backfillLocalBrainMetadata({ stateRoot, checked });
}

test.for([
  { path: 'startup naming', name: nameAsStartupDoes },
  { path: 'the unchecked backfill', name: () => backfillLocalBrainMetadata({ stateRoot }) },
])(
  "$path names an unnamed import while an already-named import's database is locked against reads, without reading that database",
  async ({ name }, { signal }) => {
    const named = await importedFolder('wiki');
    await recordImportedBrain({
      projectsRoot: localBrainsRoot(stateRoot),
      projectId: named.projectId,
      contentRoot: named.folder,
    });
    const unnamed = await importedFolder('notes');
    expect(localBrainEntry(named.projectId, { stateRoot })).toMatchObject({
      kind: 'imported',
      alias: 'wiki',
    });
    expect(localBrainEntry(unnamed.projectId, { stateRoot })).toMatchObject({
      reason: 'not-yet-named',
    });
    const lockedDatabase = brainDatabasePath(stateRoot, named.projectId);
    const lock = await holdDatabase(lockedDatabase, signal);
    expect(busyRecord(named.projectId), 'a reader of the named database is busy').toMatchObject({
      reason: 'database-busy',
    });

    vi.mocked(inspectLocalStore).mockClear();
    expect(await name()).toEqual({ named: 1, failed: [] });
    const inspected = vi.mocked(inspectLocalStore).mock.calls.map(([database]) => database);

    expect(inspected, 'naming read the unnamed import database').toContain(
      brainDatabasePath(stateRoot, unnamed.projectId),
    );
    expect(inspected, 'naming never read the locked, already-named database').not.toContain(
      lockedDatabase,
    );
    expect(localBrainEntry(unnamed.projectId, { stateRoot })).toMatchObject({
      kind: 'imported',
      projectId: unnamed.projectId,
      alias: 'notes',
    });
    expect(aliasClaimOwner(localBrainsRoot(stateRoot), 'notes')).toBe(unnamed.projectId);
    expect(lock.holding(), 'the lock was held throughout naming').toBe(true);
    expect(busyRecord(named.projectId), 'the named database is still locked').toMatchObject({
      reason: 'database-busy',
    });

    await lock.release();
    expect(localBrainEntry(named.projectId, { stateRoot })).toMatchObject({
      kind: 'imported',
      projectId: named.projectId,
      alias: 'wiki',
    });
    expect(localBrainNameCandidates({ stateRoot })).toEqual([]);
  },
);

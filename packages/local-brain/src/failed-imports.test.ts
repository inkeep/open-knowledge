import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { FolderLock } from '@inkeep/openknowledge-daemon';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { aliasClaimOwner } from './brain-metadata.ts';
import { localBrainsRoot } from './discovery.ts';
import { failedImportRecordPath } from './failed-imports.ts';
import { identifyRoot } from './inventory.ts';
import { importMappingPath } from './mapping.ts';
import { type OpenLocalBrain, openLocalBrain } from './open.ts';
import { recordedAlias } from './recorded-alias.test-helper.ts';
import { brainDatabasePath } from './state-root.ts';

const removal = vi.hoisted(() => ({
  refused: new Set<string>(),
  afterRemove: undefined as ((path: string) => void) | undefined,
}));

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  return {
    ...actual,
    tracedRm: async (path: string, options?: Parameters<typeof actual.tracedRm>[1]) => {
      if (removal.refused.has(path))
        throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${path}'`), {
          code: 'EBUSY',
        });
      await actual.tracedRm(path, options);
      removal.afterRemove?.(path);
    },
  };
});

let sandbox: string;
let folder: string;
let stateRoot: string;
const opened: OpenLocalBrain[] = [];

beforeEach(async () => {
  sandbox = await realpath(await mkdtemp(join(tmpdir(), 'ok-failed-import-')));
  await writeFile(join(sandbox, LOCAL_HOST_SANDBOX_MARKER), '');
  folder = join(sandbox, 'notes');
  stateRoot = join(sandbox, 'state');
  await mkdir(folder);
  await writeFile(join(folder, 'note.md'), '# Note\n');
});

afterEach(async () => {
  removal.refused.clear();
  removal.afterRemove = undefined;
  vi.restoreAllMocks();
  for (const brain of opened.splice(0)) brain.close();
  await rm(sandbox, { recursive: true, force: true });
});

async function open(checkLater = false): Promise<OpenLocalBrain> {
  const brain = await openLocalBrain({
    projectDir: folder,
    folder,
    stateRoot,
    converge: { projectDir: folder },
    ...(checkLater ? { checkFirstImportLater: true as const } : {}),
  });
  opened.push(brain);
  return brain;
}

function close(brain: OpenLocalBrain): void {
  opened.splice(opened.indexOf(brain), 1);
  brain.close();
}

async function failedFirstOpen(): Promise<string> {
  const brain = await failedFirstOpenStillRunning();
  close(brain);
  return brain.projectId;
}

async function failedFirstOpenStillRunning(): Promise<OpenLocalBrain> {
  const brain = await open(true);
  const database = new DatabaseSync(brainDatabasePath(stateRoot, brain.projectId));
  try {
    database.exec("UPDATE base_content SET base_bytes = CAST('tampered' AS BLOB)");
  } finally {
    database.close();
  }
  await expect(brain.firstImportCheck?.finish()).rejects.toMatchObject({
    name: 'ImportCheckError',
  });
  return brain;
}

async function failedRecord(brainId: string): Promise<string> {
  return failedImportRecordPath(importMappingPath(stateRoot, await identifyRoot(folder)), brainId);
}

const brainDirectory = (brainId: string) => dirname(brainDatabasePath(stateRoot, brainId));

const tamperedCopies = async (brain: OpenLocalBrain) =>
  Number(
    (
      await brain.db.query<{ count: number }>(
        "SELECT count(*) AS count FROM base_content WHERE base_bytes = CAST('tampered' AS BLOB)",
      )
    ).rows[0]?.count,
  );

test('the copy a failed first import check leaves is removed at the next open, which imports the folder again as a new copy under the same brain id', async () => {
  const failed = await failedFirstOpenStillRunning();
  close(failed);
  expect(existsSync(await failedRecord(failed.projectId))).toBe(true);

  const next = await open();
  expect(next.projectId).toBe(failed.projectId);
  expect(next.generation).not.toBe(failed.generation);
  expect(await tamperedCopies(next)).toBe(0);
  expect(existsSync(await failedRecord(failed.projectId))).toBe(false);
  expect(next.earlierBrainDatabases).toBeUndefined();
});

test('a copy left by a failed first import check that cannot be removed yet keeps its record, is not listed as an earlier brain, and is removed at the open after', async () => {
  const failed = await failedFirstOpen();
  removal.refused.add(brainDirectory(failed));

  const next = await open();
  expect(next.projectId).not.toBe(failed);
  expect(existsSync(brainDatabasePath(stateRoot, failed))).toBe(true);
  expect(existsSync(await failedRecord(failed))).toBe(true);
  expect(next.earlierBrainDatabases).toBeUndefined();
  close(next);

  removal.refused.clear();
  const after = await open();
  expect(after.projectId).toBe(next.projectId);
  expect(existsSync(brainDirectory(failed))).toBe(false);
  expect(existsSync(await failedRecord(failed))).toBe(false);
});

test('a second failed check while the first failed copy is still kept leaves both recorded, and both are removed once they can be, under a new brain id', async () => {
  const first = await failedFirstOpen();
  removal.refused.add(brainDirectory(first));
  const second = await failedFirstOpen();
  expect(second).not.toBe(first);
  expect(existsSync(await failedRecord(first))).toBe(true);
  expect(existsSync(await failedRecord(second))).toBe(true);

  removal.refused.clear();
  const next = await open();
  expect([next.projectId === first, next.projectId === second]).toEqual([false, false]);
  for (const brainId of [first, second]) {
    expect(existsSync(brainDirectory(brainId))).toBe(false);
    expect(existsSync(await failedRecord(brainId))).toBe(false);
  }
});

test('opening the folder again while the brain whose check failed is still open is refused before its copy is removed', async () => {
  const failed = await failedFirstOpenStillRunning();

  await expect(open()).rejects.toThrow();
  expect(existsSync(brainDatabasePath(stateRoot, failed.projectId))).toBe(true);
  expect(existsSync(await failedRecord(failed.projectId))).toBe(true);
  expect(await failed.db.query('SELECT count(*) AS count FROM docs')).toMatchObject({
    rows: [{ count: 1 }],
  });

  close(failed);
  const next = await open();
  expect(next.projectId).toBe(failed.projectId);
  expect(next.generation).not.toBe(failed.generation);
  expect(await tamperedCopies(next)).toBe(0);
});

test('a failed copy whose folder is already gone counts as removed, and its record goes', async () => {
  const failed = await failedFirstOpen();
  await rm(brainDirectory(failed), { recursive: true, force: true });

  const next = await open();
  expect(next.projectId).toBe(failed);
  expect(existsSync(await failedRecord(failed))).toBe(false);
});

test('removing a failed copy releases its own brain name and leaves other brains their names', async () => {
  const failed = await failedFirstOpen();
  const brainsRoot = localBrainsRoot(stateRoot);
  const other = randomUUID();
  expect(await recordedAlias(brainsRoot, failed, 'notes')).toBe('notes');
  expect(await recordedAlias(brainsRoot, other, 'other')).toBe('other');

  await open();
  expect(aliasClaimOwner(brainsRoot, 'notes')).toBeUndefined();
  expect(aliasClaimOwner(brainsRoot, 'other')).toBe(other);
});

test.each([
  ['is not valid JSON', (record: string) => writeFile(record, '{')],
  [
    'is a symbolic link',
    async (record: string) => {
      await rename(record, `${record}.target`);
      await symlink(`${record}.target`, record);
    },
  ],
])(
  'a record of a failed check that %s is left in place, removes nothing, never has its copy listed as an earlier project, and the open goes ahead with a new import',
  async (_, damage) => {
    const failed = await failedFirstOpen();
    const record = await failedRecord(failed);
    await damage(record);

    const next = await open();
    expect(next.projectId).not.toBe(failed);
    expect(existsSync(brainDatabasePath(stateRoot, failed))).toBe(true);
    expect(existsSync(record)).toBe(true);
    expect(next.earlierBrainDatabases).toBeUndefined();
    close(next);

    const after = await open();
    expect(after.projectId).toBe(next.projectId);
    expect(after.earlierBrainDatabases).toBeUndefined();
  },
);

test('a copy left by a failed first import check that cannot be removed yet gives up its brain name, so the new brain can take it', async () => {
  const failed = await failedFirstOpen();
  const brainsRoot = localBrainsRoot(stateRoot);
  expect(await recordedAlias(brainsRoot, failed, 'notes')).toBe('notes');
  removal.refused.add(brainDirectory(failed));

  const next = await open();
  expect(existsSync(brainDatabasePath(stateRoot, failed))).toBe(true);
  expect(existsSync(await failedRecord(failed))).toBe(true);
  expect(aliasClaimOwner(brainsRoot, 'notes')).toBeUndefined();
  expect(await recordedAlias(brainsRoot, next.projectId, 'notes')).toBe('notes');
});

function leaseProbe(brainId: string) {
  const lock = FolderLock.acquireBrain({ folder, stateDir: stateRoot, projectId: brainId });
  lock.release();
  return {
    path: lock.lockPath,
    args: [
      '-e',
      `
      const { FileLock } = require('@inkeep/openknowledge-native-config');
      try {
        const lease = new FileLock(process.argv[1]);
        process.stdin.on('end', () => lease.release()).resume();
        process.stdout.write('acquired');
      } catch (error) {
        if (!error.message.includes('FILE_LOCKED')) throw error;
        process.stdout.write('busy');
      }
    `,
      lock.lockPath,
    ],
    options: { cwd: new URL('../', import.meta.url), env: { SystemRoot: process.env.SystemRoot } },
  };
}

test('a brain held by another process keeps its failed copy when the folder opens', async ({
  signal,
}) => {
  const brainId = await failedFirstOpen();
  const record = await failedRecord(brainId);
  const failedMapping = await readFile(record, 'utf8');
  const brainsRoot = localBrainsRoot(stateRoot);
  const directories = (await readdir(brainsRoot)).sort();
  const databasePath = brainDatabasePath(stateRoot, brainId);
  const original = await readFile(databasePath);
  const probe = leaseProbe(brainId);
  const child = spawn(process.execPath, probe.args, {
    ...probe.options,
    signal,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(child, 'close');
  try {
    const ready = await Promise.race([once(child.stdout, 'data'), closed]);
    expect(String(ready[0])).toBe('acquired');
    await expect(open()).rejects.toMatchObject({ code: 'brain-open-elsewhere' });
    expect((await readFile(databasePath)).equals(original)).toBe(true);
    expect(await readFile(record, 'utf8')).toBe(failedMapping);
    expect((await readdir(brainsRoot)).sort()).toEqual(directories);
  } finally {
    child.stdin.end();
    await closed;
  }
});

test('an open refused on a held failed brain removes no other failed copy and lets go of its lock', async ({
  signal,
}) => {
  const first = await failedFirstOpen();
  removal.refused.add(brainDirectory(first));
  const second = await failedFirstOpen();
  removal.refused.clear();
  const firstRecord = await failedRecord(first);
  const secondRecord = await failedRecord(second);
  const listed = await readdir(dirname(firstRecord));
  expect(listed).toEqual(expect.arrayContaining([basename(firstRecord), basename(secondRecord)]));
  const firstListedLast =
    listed.indexOf(basename(firstRecord)) > listed.indexOf(basename(secondRecord));
  const held = firstListedLast ? first : second;
  const free = firstListedLast ? second : first;
  const freeRecord = firstListedLast ? secondRecord : firstRecord;
  const freeProbe = leaseProbe(free);
  const heldProbe = leaseProbe(held);
  const child = spawn(process.execPath, heldProbe.args, {
    ...heldProbe.options,
    signal,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(child, 'close');
  try {
    const ready = await Promise.race([once(child.stdout, 'data'), closed]);
    expect(String(ready[0])).toBe('acquired');
    const taken: string[] = [];
    const acquire = FolderLock.acquireBrain;
    vi.spyOn(FolderLock, 'acquireBrain').mockImplementation((config) => {
      taken.push(config.projectId);
      return acquire.call(FolderLock, config);
    });
    await expect(open()).rejects.toMatchObject({ code: 'brain-open-elsewhere' });
    expect(taken).toEqual([free, held]);
    expect(existsSync(brainDatabasePath(stateRoot, free))).toBe(true);
    expect(existsSync(freeRecord)).toBe(true);
    expect(
      execFileSync(process.execPath, freeProbe.args, {
        ...freeProbe.options,
        input: '',
        encoding: 'utf8',
        timeout: 5000,
      }),
    ).toBe('acquired');
  } finally {
    child.stdin.end();
    await closed;
  }
});

test('the failed brain stays held from removing its copy through opening its replacement', async () => {
  const brainId = await failedFirstOpen();
  const directory = brainDirectory(brainId);
  const probe = leaseProbe(brainId);
  const contend = () =>
    execFileSync(process.execPath, probe.args, {
      ...probe.options,
      input: '',
      encoding: 'utf8',
      timeout: 5000,
    });
  let afterRemoval: string | undefined;
  const releases: string[] = [];
  removal.afterRemove = (path) => {
    if (path === directory) {
      expect(existsSync(directory)).toBe(false);
      afterRemoval = contend();
    }
  };
  const release = FolderLock.prototype.release;
  vi.spyOn(FolderLock.prototype, 'release').mockImplementation(function (this: FolderLock) {
    release.call(this);
    if (this.lockPath === probe.path) releases.push(contend());
  });
  const replacement = await open();
  expect(replacement.projectId).toBe(brainId);
  expect(afterRemoval).toBe('busy');
  expect(releases).not.toContain('acquired');
  expect(contend()).toBe('busy');
  close(replacement);
  expect(releases).toContain('acquired');
});

test('a new brain is held before its directory exists', async () => {
  const observed: { projectId: string; directoryExists: boolean }[] = [];
  const acquire = FolderLock.acquireBrain;
  vi.spyOn(FolderLock, 'acquireBrain').mockImplementation((config) => {
    const lease = acquire.call(FolderLock, config);
    observed.push({
      projectId: config.projectId,
      directoryExists: existsSync(brainDirectory(config.projectId)),
    });
    return lease;
  });
  const brain = await open();
  expect(observed).toContainEqual({ projectId: brain.projectId, directoryExists: false });
  expect(existsSync(brainDirectory(brain.projectId))).toBe(true);
});

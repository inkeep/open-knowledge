import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getLogger } from '@inkeep/openknowledge-server';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { expect, test, vi } from 'vitest';
import { readBrainSummary } from './brain-summary.ts';
import { openLocalBrain } from './open.ts';
import { refreshBrainSummary } from './write-brain-summary.ts';

test('publishes the recorded brain during preparation and after activation', async ({
  onTestFinished,
}) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'ok-brain-summary-')));
  onTestFinished(() => rm(base, { recursive: true, force: true }));
  const folder = join(base, 'handbook');
  await mkdir(folder);
  await writeFile(join(folder, 'intro.md'), '# Handbook\n');

  const brain = await openLocalBrain({
    folder,
    projectDir: folder,
    stateRoot: join(base, 'state'),
    checkFirstImportLater: true,
  });
  onTestFinished(() => brain.close());
  const { db, projectId: brainId, firstImportCheck, stateDirectory } = brain;
  if (!firstImportCheck) throw new Error('Expected a pending import');

  const {
    rows: [{ name }],
  } = await db.query<{ name: string }>('SELECT name FROM brains');
  const {
    rows: [rootIdentity],
  } = await db.query(
    `SELECT root_device AS device, root_inode AS inode,
            root_volume_uuid AS volumeUuid, root_birth_ns AS birthNs
     FROM local_import_manifests`,
  );
  const expected = {
    version: 1,
    brainId: brainId,
    name,
    rootPath: folder,
    rootIdentity,
    lastOpenedAtIso: null,
  };
  const summaryPath = join(stateDirectory, 'summary.json');
  expect(JSON.parse(await readFile(summaryPath, 'utf8'))).toEqual({
    ...expected,
    state: 'preparing',
  });

  await firstImportCheck.finish();
  expect(JSON.parse(await readFile(summaryPath, 'utf8'))).toEqual({
    ...expected,
    state: 'active',
  });
});

test('reads a usable summary and leaves missing or unusable copies alone', async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), 'ok-brain-summary-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const summaryPath = join(directory, 'summary.json');
  expect(readBrainSummary(directory)).toBeNull();
  await expect(readFile(summaryPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

  const summary = {
    version: 1,
    brainId: '6e2c851f-31c1-4e88-9c0e-2eb98d5847df',
    name: 'Handbook',
    rootPath: join(directory, 'handbook'),
    rootIdentity: { device: '1', inode: '2', volumeUuid: null, birthNs: null },
    state: 'active',
    lastOpenedAtIso: '2026-01-02T03:04:05.000Z',
  };
  await writeFile(summaryPath, JSON.stringify(summary));
  expect(readBrainSummary(directory)).toEqual(summary);

  for (const stored of [
    '{"version":1,',
    JSON.stringify({ ...summary, version: 2 }),
    JSON.stringify({ ...summary, state: 'unknown' }),
    JSON.stringify({ ...summary, rootIdentity: { device: '1', inode: '2' } }),
  ]) {
    await writeFile(summaryPath, stored);
    expect(readBrainSummary(directory)).toBeNull();
    await expect(readFile(summaryPath, 'utf8')).resolves.toBe(stored);
  }
});

test('a refresh that cannot publish a committed change leaves no summary behind', async ({
  onTestFinished,
}) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'ok-brain-summary-')));
  onTestFinished(() => rm(base, { recursive: true, force: true }));
  const folder = join(base, 'handbook');
  await mkdir(folder);
  await writeFile(join(folder, 'intro.md'), '# Handbook\n');

  const brain = await openLocalBrain({
    folder,
    projectDir: folder,
    stateRoot: join(base, 'state'),
  });
  const { projectId: brainId, stateDirectory } = brain;
  const databasePath = brain.db.file;
  brain.close();
  expect(readBrainSummary(stateDirectory)).toMatchObject({ brainId: brainId, state: 'active' });

  const writer = openNodeSqliteDb(databasePath, { fileMustExist: true });
  onTestFinished(() => writer.close());
  const refresher = openNodeSqliteDb(databasePath, { fileMustExist: true, busyTimeoutMs: 0 });
  onTestFinished(() => refresher.close());

  const held = await writer.connect();
  onTestFinished(() => held.release());
  await held.query('UPDATE local_projection_bindings SET state = ? WHERE binding_id = ?', [
    'paused',
    brainId,
  ]);
  await held.query('BEGIN IMMEDIATE');

  await refreshBrainSummary(refresher, brainId);
  expect(readBrainSummary(stateDirectory)).toBeNull();
  await expect(readFile(join(stateDirectory, 'summary.json'), 'utf8')).rejects.toMatchObject({
    code: 'ENOENT',
  });

  await held.query('ROLLBACK');
  held.release();
  await refreshBrainSummary(refresher, brainId);
  expect(readBrainSummary(stateDirectory)).toMatchObject({ brainId: brainId, state: 'paused' });
});

test('a refresh whose summary cannot be removed still resolves and records why', async ({
  onTestFinished,
}) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'ok-brain-summary-')));
  onTestFinished(() => rm(base, { recursive: true, force: true }));
  const folder = join(base, 'handbook');
  await mkdir(folder);
  await writeFile(join(folder, 'intro.md'), '# Handbook\n');

  const brain = await openLocalBrain({
    folder,
    projectDir: folder,
    stateRoot: join(base, 'state'),
  });
  const { projectId: brainId, stateDirectory } = brain;
  const databasePath = brain.db.file;
  brain.close();

  const summaryPath = join(stateDirectory, 'summary.json');
  await rm(summaryPath);
  await mkdir(summaryPath);
  const refresher = openNodeSqliteDb(databasePath, { fileMustExist: true });
  onTestFinished(() => refresher.close());
  const warn = vi.spyOn(getLogger('local-brain'), 'warn');
  onTestFinished(() => warn.mockRestore());

  await expect(refreshBrainSummary(refresher, brainId)).resolves.toBeUndefined();
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({
      outcome: 'brain-summary-not-refreshed',
      bindingId: brainId,
      err: expect.objectContaining({ code: 'EISDIR' }),
      removalErr: expect.objectContaining({ code: 'ERR_FS_EISDIR' }),
    }),
    expect.any(String),
  );
});

import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { statKeepsBirthTimesNow } from '@inkeep/openknowledge-daemon';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { applyLocalBrainMigrations as applyLocalProjectMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { UpdateAppender } from '@inkeep/openknowledge-sqlite-storage/persistence/append';
import { expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { LocalProjector } from './projector.ts';

const remade = vi.hoisted(() => {
  const state = {
    path: undefined as string | undefined,
    predecessorFileId: undefined as bigint | undefined,
    reads: 0,
    asPredecessor<Stat>(path: unknown, stat: Stat): Stat {
      if (state.predecessorFileId === undefined || path !== state.path) return stat;
      if (!(stat instanceof Object) || !('ino' in stat)) return stat;
      state.reads += 1;
      Object.assign(stat, {
        ino:
          typeof stat.ino === 'bigint' ? state.predecessorFileId : Number(state.predecessorFileId),
      });
      return stat;
    },
  };
  return state;
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const lstat = (async (...args: Parameters<typeof fs.lstat>) =>
    remade.asPredecessor(args[0], await Reflect.apply(fs.lstat, fs, args))) as typeof fs.lstat;
  const stat = (async (...args: Parameters<typeof fs.stat>) =>
    remade.asPredecessor(args[0], await Reflect.apply(fs.stat, fs, args))) as typeof fs.stat;
  return { ...fs, default: { ...fs, lstat, stat }, lstat, stat };
});

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const lstatSync = ((...args: Parameters<typeof fs.lstatSync>) =>
    remade.asPredecessor(args[0], Reflect.apply(fs.lstatSync, fs, args))) as typeof fs.lstatSync;
  const statSync = ((...args: Parameters<typeof fs.statSync>) =>
    remade.asPredecessor(args[0], Reflect.apply(fs.statSync, fs, args))) as typeof fs.statSync;
  const promises = {
    ...fs.promises,
    lstat: (async (...args: Parameters<typeof fs.promises.lstat>) =>
      remade.asPredecessor(
        args[0],
        await Reflect.apply(fs.promises.lstat, fs.promises, args),
      )) as typeof fs.promises.lstat,
    stat: (async (...args: Parameters<typeof fs.promises.stat>) =>
      remade.asPredecessor(
        args[0],
        await Reflect.apply(fs.promises.stat, fs.promises, args),
      )) as typeof fs.promises.stat,
  };
  return {
    ...fs,
    default: { ...fs, lstatSync, statSync, promises },
    lstatSync,
    statSync,
    promises,
  };
});

vi.mock('@inkeep/openknowledge-daemon', async (importOriginal) => {
  const daemon = await importOriginal<typeof import('@inkeep/openknowledge-daemon')>();
  return {
    ...daemon,
    fsIdentityOf: (info: Parameters<typeof daemon.fsIdentityOf>[0]) =>
      daemon.fsIdentityOf(info, 'linux', true),
  };
});

const UNWRITTEN = 'An edit that has not reached the file yet.\n';

test('on Linux, a folder made again at the path a projector writes to, reporting its predecessor file id and a creation time of its own, is refused before the projector writes, and nothing is written into it', async () => {
  const brain = randomUUID();
  const binding = randomUUID();
  const doc = parseDocId(randomUUID());
  const epoch = randomUUID();
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'ok-projector-remade-root-')));
  const folder = join(parent, 'brain');
  mkdirSync(folder);
  const db = openNodeSqliteDb(':memory:');
  const source = new Y.Doc();
  const appender = new UpdateAppender({ db, fence: { assertFenceTokenSync: () => undefined } });
  onTestFinished(() => {
    remade.predecessorFileId = undefined;
    appender.destroy();
    source.destroy();
    db.close();
    rmSync(parent, { recursive: true, force: true });
  });
  await applyLocalProjectMigrations(db);
  await db.transaction((tx) => {
    tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brain, 'Project']);
    tx.query(
      `INSERT INTO local_projection_bindings
      (binding_id, brain_id, generation, binding_epoch, state, root_path)
      VALUES (?, ?, ?, 1, 'active', ?)`,
      [binding, brain, randomUUID(), folder],
    );
    tx.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
      doc,
      brain,
      'note.md',
      epoch,
    ]);
  });
  const projector = new LocalProjector({ db, bindingId: binding, folder });
  source.getText('source').insert(0, UNWRITTEN);
  await appender.append(
    {
      epoch,
      bytes: Y.encodeStateAsUpdate(source),
      metadata: {
        actor: 'agent-exec',
        session: 'writer',
        onBehalfOf: 'principal',
        workspace: brain,
        doc,
        timestamp: Date.now(),
        summary: 'Edit',
      },
    },
    'fail-fast',
  );

  const predecessor = lstatSync(folder, { bigint: true });
  const movedTo = `${folder}-moved`;
  renameSync(folder, movedTo);
  mkdirSync(folder);
  const remadeFolder = lstatSync(folder, { bigint: true });
  expect(remadeFolder.birthtimeNs).not.toBe(predecessor.birthtimeNs);
  expect(statKeepsBirthTimesNow()).toBe(true);
  remade.path = folder;
  remade.predecessorFileId = predecessor.ino;

  await expect(projector.drain()).rejects.toMatchObject({
    name: 'BrainFolderGoneError',
    folder,
    reason: 'replaced',
  });
  expect(remade.reads).toBeGreaterThan(0);
  expect(readdirSync(folder)).toEqual([]);

  remade.predecessorFileId = undefined;
  rmSync(folder, { recursive: true });
  renameSync(movedTo, folder);
  await projector.drain();
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe(UNWRITTEN);
});

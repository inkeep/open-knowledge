import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CustodyStore } from '@inkeep/openknowledge-daemon';
import { publishFile } from '@inkeep/openknowledge-native-config';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { applyLocalBrainMigrations as applyLocalProjectMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { LocalProjectionJournal } from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import { UpdateAppender } from '@inkeep/openknowledge-sqlite-storage/persistence/append';
import { expect, test } from 'vitest';
import * as Y from 'yjs';
import { LocalProjector, localCustodyKey } from './projector.ts';

function refuseSymlink(path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('Fixture writes refuse symlinks');
  }
}

test('projection preserves an outside save made after accounting alongside the queued canonical version', async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-projector-preservation-')));
  const stateFolder = join(folder, '.openknowledge');
  refuseSymlink(stateFolder);
  mkdirSync(stateFolder);
  const databasePath = join(stateFolder, 'project.sqlite');
  refuseSymlink(databasePath);
  let db = openNodeSqliteDb(databasePath);
  const source = new Y.Doc();
  const appender = new UpdateAppender({ db, fence: { assertFenceTokenSync: () => undefined } });
  const brainId = randomUUID();
  const bindingId = randomUUID();
  const generation = randomUUID();
  const docId = parseDocId(randomUUID());
  const epoch = randomUUID();
  const target = join(folder, 'note.md');
  const base = 'Accounted version A.\n';
  const canonicalVersion = 'Canonical version B.\n';
  const outsideVersion = 'Outside version C.\n';
  const trace: {
    phase: string;
    disk: string;
    staged?: string;
    accounted?: string | null;
    destination?: string;
  }[] = [];
  let outsideSaved = false;
  let stagedPath: string | undefined;

  const append = async (content: string): Promise<void> => {
    const vector = Y.encodeStateVector(source);
    source.transact(() => {
      const text = source.getText('source');
      text.delete(0, text.length);
      text.insert(0, content);
    });
    await appender.append(
      {
        epoch,
        bytes: Y.encodeStateAsUpdate(source, vector),
        metadata: {
          actor: 'agent-exec',
          session: 'projection-writer',
          onBehalfOf: 'principal',
          workspace: brainId,
          doc: docId,
          timestamp: Date.now(),
          summary: 'Edit',
        },
      },
      'fail-fast',
    );
  };

  try {
    await applyLocalProjectMigrations(db);
    await db.transaction((tx) => {
      tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'Project']);
      tx.query(
        `INSERT INTO local_projection_bindings
        (binding_id, brain_id, generation, binding_epoch, state, root_path)
        VALUES (?, ?, ?, 1, 'active', ?)`,
        [bindingId, brainId, generation, folder],
      );
      tx.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
        docId,
        brainId,
        'note.md',
        epoch,
      ]);
    });
    await append(base);
    await new LocalProjector({ db, bindingId, folder }).drain();
    expect(await readFile(target, 'utf8')).toBe(base);
    await append(canonicalVersion);
    const [ticket] = await LocalProjectionJournal.pending(db, bindingId);
    if (!ticket) throw new Error('Missing queued canonical publication');
    expect(await LocalProjectionJournal.readBytes(db, ticket)).toEqual(
      new TextEncoder().encode(canonicalVersion),
    );
    const key = localCustodyKey(ticket);
    const projector = new LocalProjector({
      db,
      bindingId,
      folder,
      fsAdapter: {
        writeFile: async (path, content, options) => {
          refuseSymlink(path);
          await writeFile(path, content, { ...options, flag: 'wx', flush: true });
          stagedPath = path.replace('.publication-draft.tmp.', '.publication-stage.tmp.');
        },
        rename: async (from, to) => {
          refuseSymlink(from);
          refuseSymlink(to);
          if (!outsideSaved && (from === target || to === target)) {
            if (!stagedPath) throw new Error('Missing staged publication');
            refuseSymlink(target);
            const accounted = await db.transaction((tx) =>
              CustodyStore.fromTransaction(tx).readBase(key),
            );
            trace.push({
              phase: 'before-outside-save',
              disk: await readFile(target, 'utf8'),
              staged: await readFile(stagedPath, 'utf8'),
              accounted: accounted ? Buffer.from(accounted.baseBytes).toString('utf8') : null,
            });
            await writeFile(target, outsideVersion, { encoding: 'utf8', flush: true });
            outsideSaved = true;
            trace.push({ phase: 'outside-saved', disk: await readFile(target, 'utf8') });
          }
          publishFile(from, to, true);
          trace.push({
            phase: 'after-rename',
            destination: to,
            disk: await readFile(to, 'utf8'),
          });
        },
        unlink,
      },
    });
    const pass = await projector.drain();
    expect(trace.slice(0, 2)).toEqual([
      {
        phase: 'before-outside-save',
        disk: base,
        staged: canonicalVersion,
        accounted: base,
      },
      { phase: 'outside-saved', disk: outsideVersion },
    ]);
    appender.destroy();
    db.close();
    refuseSymlink(databasePath);
    db = openNodeSqliteDb(databasePath, { fileMustExist: true });
    const status = await LocalProjectionJournal.status(db, bindingId, docId);
    if (!status.revision) throw new Error('Missing canonical revision after reopening');
    const canonical = Buffer.from(
      await LocalProjectionJournal.readBytes(db, status.revision),
    ).toString('utf8');
    const conflicts = await db.transaction((tx) =>
      CustodyStore.fromTransaction(tx).readConflicts(key),
    );
    const disk = await readFile(target, 'utf8');
    const merged =
      canonical.includes(outsideVersion.trimEnd()) &&
      canonical.includes(canonicalVersion.trimEnd()) &&
      disk === canonical;
    const visibleConflict =
      status.state === 'conflict' &&
      conflicts.some((row) => row.ours === outsideVersion && row.theirs === canonicalVersion);
    expect(
      merged || visibleConflict,
      JSON.stringify(
        { folder, trace, pass, status: status.state, disk, canonical, conflicts },
        null,
        2,
      ),
    ).toBe(true);
  } finally {
    appender.destroy();
    source.destroy();
    db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

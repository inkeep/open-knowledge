import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { publishFile, syncFileAndParents } from '@inkeep/openknowledge-native-config';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { CustodyStore, type DocKey } from './custody-store.ts';
import {
  daemonFsAdapter,
  Materializer,
  type OwnedPublicationLink,
  type PublicationFsAdapter,
} from './materializer.ts';
import * as publication from './publication.ts';
import { PublicationFileError, readPublicationFile } from './publication.ts';

function stagingThrough(adapter: PublicationFsAdapter): PublicationFsAdapter {
  const publish = adapter.publish;
  if (publish === undefined) return adapter;
  return {
    ...adapter,
    publish: async (from, to) => {
      if (from.includes('.publication-draft.tmp.')) publishFile(from, to, false);
      else await publish(from, to);
    },
  };
}

const key: DocKey = { workspaceId: 'publication-workspace', docId: 'publication-document' };
const A = 'AAAA\n';
const B = 'BBBB\n';
const C = 'CCCC\n';
const D = 'DDDD\n';
const encoder = new TextEncoder();

function snapshot(source: string): Uint8Array {
  const doc = new Y.Doc();
  try {
    doc.getText('source').insert(0, source);
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

function replicaSource(custody: CustodyStore): string {
  const replica = custody.readReplica(key);
  if (replica === null) throw new Error('Expected durable replica');
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, replica.updateBytes);
    return doc.getText('source').toString();
  } finally {
    doc.destroy();
  }
}

describe('Materializer publication preservation', () => {
  let folder: string;
  let dbPath: string;
  let target: string;
  let custody: CustodyStore;

  const input = (content: string, seq: number, accounted: string | null) => ({
    key,
    relPath: 'note.md',
    absPath: target,
    content,
    replicaUpdate: snapshot(content),
    seq,
    accountedBytes: accounted === null ? null : encoder.encode(accounted),
  });

  function capturedVersions(): string[] {
    const db = new DatabaseSync(dbPath);
    try {
      return db
        .prepare('SELECT bytes FROM recovery_version WHERE workspace_id = ? AND doc_id = ?')
        .all(key.workspaceId, key.docId)
        .map((row) => {
          if (!(row.bytes instanceof Uint8Array)) throw new Error('Expected captured bytes');
          return Buffer.from(row.bytes).toString('utf8');
        });
    } finally {
      db.close();
    }
  }

  beforeEach(async () => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-publication-')));
    dbPath = join(folder, 'custody.sqlite');
    target = join(folder, 'note.md');
    custody = CustodyStore.open(dbPath);
    await new Materializer({ boundFolder: folder, custody }).materialize(input(A, 1, null));
  });

  afterEach(() => {
    custody.close();
    rmSync(folder, { recursive: true, force: true });
  });

  function saveFixture(path: string, content: string): void {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error('Fixture writes refuse symlinks');
    writeFileSync(path, content);
  }

  test.each(['published', 'held', 'admission-refused', 'failed'] as const)(
    'capture recognition ends after publication completes as %s',
    async (outcome) => {
      let active = false;
      let releases = 0;
      let denied = false;
      const observedActive: boolean[] = [];
      const refusal = new Error('Synthetic publication admission refusal');
      const failure = new Error('Synthetic publication failure');
      const publish = daemonFsAdapter.publish;
      if (publish === undefined) throw new Error('Missing production publication seam');
      const materializer = new Materializer({
        boundFolder: folder,
        custody,
        onStaged: () => {
          active = true;
          return () => {
            active = false;
            releases += 1;
          };
        },
        assertAdmitted: () => {
          if (denied) throw refusal;
        },
        fsAdapter: stagingThrough({
          ...daemonFsAdapter,
          async rename(from, to) {
            await daemonFsAdapter.rename(from, to);
            if (from !== target) return;
            observedActive.push(active);
            if (outcome === 'held') saveFixture(target, C);
            if (outcome === 'admission-refused') denied = true;
            if (outcome === 'failed') throw failure;
          },
          async publish(from, to) {
            if (to === target) observedActive.push(active);
            await publish(from, to);
          },
        }),
      });
      const result = await materializer
        .materialize(input(B, 2, A))
        .catch((error: unknown) => error);
      expect(active).toBe(false);
      expect(releases).toBe(1);
      expect(observedActive.length).toBeGreaterThan(0);
      expect(observedActive).not.toContain(false);
      if (outcome === 'admission-refused') {
        expect(result).toBe(refusal);
        expect(observedActive).toHaveLength(2);
        expect(readFileSync(target, 'utf8')).toBe(A);
      } else if (outcome === 'failed') expect(result).toBe(failure);
      else expect(result).toMatchObject({ kind: outcome === 'held' ? 'held' : 'settled' });
    },
  );

  test.each(['before capture', 'occupied destination'] as const)(
    'native restoration preserves admission refusal with %s',
    async (timing) => {
      const refusal = new Error('Synthetic path exclusion');
      let denied = false;
      const fsAdapter: PublicationFsAdapter = {
        ...daemonFsAdapter,
        async writeFile(path, content, options) {
          await daemonFsAdapter.writeFile(path, content, options);
          if (timing === 'before capture') denied = true;
        },
        async rename(from, to) {
          await daemonFsAdapter.rename(from, to);
          if (timing === 'occupied destination' && from === target) {
            saveFixture(target, C);
            denied = true;
          }
        },
      };
      const materializer = new Materializer({
        boundFolder: folder,
        custody,
        fsAdapter,
        assertAdmitted: () => {
          if (denied) throw refusal;
        },
      });
      const outcome = await materializer
        .materialize(input(B, 2, A))
        .catch((error: unknown) => error);
      expect.soft(outcome).toBe(refusal);
      expect(denied).toBe(true);
      expect(readFileSync(target, 'utf8')).toBe(timing === 'before capture' ? A : C);
      const record = custody.readPublication(key);
      expect(record).not.toBeNull();
      expect(custody.readBase(key)?.seq).toBe(1);
      if (timing === 'occupied destination') {
        expect(
          readdirSync(folder)
            .filter((name) => name.includes('.publication-capture.'))
            .map((name) => readFileSync(join(folder, name), 'utf8')),
        ).toEqual([A]);
      }
    },
  );

  test.each(['in place', 'atomically'])(
    'a completed publication retains its receipt after a later save %s',
    async (save) => {
      const publish = daemonFsAdapter.publish;
      if (publish === undefined) throw new Error('Missing production publication seam');
      const fsAdapter = stagingThrough({
        ...daemonFsAdapter,
        publish: async (from: string, to: string) => {
          await publish(from, to);
          expect(readFileSync(target, 'utf8')).toBe(B);
          if (save === 'in place') saveFixture(target, C);
          else {
            const temporary = join(folder, 'outside.tmp.save');
            saveFixture(temporary, C);
            renameSync(temporary, target);
          }
        },
      });
      await new Materializer({ boundFolder: folder, custody, fsAdapter }).materialize(
        input(B, 2, A),
      );
      custody.close();
      custody = CustodyStore.open(dbPath);
      expect(custody.readPublication(key)).toMatchObject({
        phase: 'held',
        publicationSucceeded: true,
        incomingBytes: encoder.encode(B),
        localBytes: encoder.encode(C),
      });
      expect(await new Materializer({ boundFolder: folder, custody }).recover(key)).toMatchObject({
        kind: 'held',
        local: encoder.encode(C),
        incoming: encoder.encode(B),
      });
      expect(readFileSync(target, 'utf8')).toBe(C);
      expect(replicaSource(custody)).toBe(B);
      expect(capturedVersions()).toContain(C);
    },
  );

  test('recovery keeps a deletion made after a completed publication visible', async () => {
    const publish = daemonFsAdapter.publish;
    if (publish === undefined) throw new Error('Missing production publication seam');
    const interruption = new Error('Interrupted after published custody');
    const persist = custody.writePublication.bind(custody);
    custody.writePublication = (docKey, record) => {
      persist(docKey, record);
      if (record.phase === 'published') throw interruption;
    };
    await expect(
      new Materializer({
        boundFolder: folder,
        custody,
        fsAdapter: stagingThrough({
          ...daemonFsAdapter,
          publish: async (from, to) => {
            await publish(from, to);
            expect(readFileSync(target, 'utf8')).toBe(B);
            unlinkSync(target);
          },
        }),
      }).materialize(input(B, 2, A)),
    ).rejects.toBe(interruption);
    custody.close();
    custody = CustodyStore.open(dbPath);
    expect
      .soft(await new Materializer({ boundFolder: folder, custody }).recover(key))
      .toMatchObject({
        kind: 'held',
        local: null,
        incoming: encoder.encode(B),
      });
    expect.soft(existsSync(target) ? readFileSync(target, 'utf8') : null).toBeNull();
    expect(replicaSource(custody)).toBe(B);
    expect(custody.readPublication(key)).not.toBeNull();
  });

  test('a later deletion stays missing when held bytes equal the earlier accounted version', async () => {
    const publish = daemonFsAdapter.publish;
    if (publish === undefined) throw new Error('Missing production publication seam');
    await new Materializer({
      boundFolder: folder,
      custody,
      fsAdapter: stagingThrough({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          await publish(from, to);
          expect(readFileSync(target, 'utf8')).toBe(B);
          saveFixture(target, A);
        },
      }),
    }).materialize(input(B, 2, A));
    expect(readFileSync(target, 'utf8')).toBe(A);
    unlinkSync(target);
    custody.close();
    custody = CustodyStore.open(dbPath);
    expect(await new Materializer({ boundFolder: folder, custody }).recover(key)).toMatchObject({
      kind: 'held',
      local: encoder.encode(A),
      incoming: encoder.encode(B),
    });
    expect(existsSync(target) ? readFileSync(target, 'utf8') : null).toBeNull();
    expect(replicaSource(custody)).toBe(B);
  });

  test('a publication error after a real file effect does not record successful completion', async () => {
    const publish = daemonFsAdapter.publish;
    if (publish === undefined) throw new Error('Missing production publication seam');
    const interruption = new Error('Publication returned an error after its file effect');
    const fsAdapter = stagingThrough({
      ...daemonFsAdapter,
      publish: async (from: string, to: string) => {
        await publish(from, to);
        expect(readFileSync(target, 'utf8')).toBe(B);
        saveFixture(target, C);
        throw interruption;
      },
    });
    const result = await new Materializer({ boundFolder: folder, custody, fsAdapter }).materialize(
      input(B, 2, A),
    );
    expect(result).toMatchObject({
      kind: 'held',
      local: encoder.encode(C),
      incoming: encoder.encode(B),
    });
    expect(custody.readPublication(key)).toMatchObject({ publicationSucceeded: false });
    expect(readFileSync(target, 'utf8')).toBe(C);
    expect(replicaSource(custody)).toBe(B);
    expect(capturedVersions()).toContain(C);
  });

  test('changed staged bytes are refused before publication and the accounted file is restored', async () => {
    let stage: string | undefined;
    const fsAdapter = stagingThrough({
      ...daemonFsAdapter,
      writeFile: async (...args: Parameters<typeof daemonFsAdapter.writeFile>) => {
        await daemonFsAdapter.writeFile(...args);
        stage = args[0].replace('.publication-draft.tmp.', '.publication-stage.tmp.');
      },
      rename: async (from: string, to: string) => {
        await daemonFsAdapter.rename(from, to);
        if (from === target) {
          if (stage === undefined) throw new Error('Missing real staged file');
          saveFixture(stage, C);
        }
      },
    });
    await expect(
      new Materializer({ boundFolder: folder, custody, fsAdapter }).materialize(input(B, 2, A)),
    ).rejects.toThrow('Staged publication differs from its candidate');
    expect(readFileSync(target, 'utf8')).toBe(A);
    expect(replicaSource(custody)).toBe(B);
    expect(custody.readPublication(key)).toMatchObject({ publicationSucceeded: false });
  });

  test.each(['success', 'sequence', 'path', 'bytes', 'identity'])(
    'a persisted publication receipt cannot change its %s',
    async (field) => {
      const publish = daemonFsAdapter.publish;
      if (publish === undefined) throw new Error('Missing production publication seam');
      await new Materializer({
        boundFolder: folder,
        custody,
        fsAdapter: stagingThrough({
          ...daemonFsAdapter,
          publish: async (from, to) => {
            await publish(from, to);
            saveFixture(target, C);
          },
        }),
      }).materialize(input(B, 2, A));
      const record = custody.readPublication(key);
      if (record === null) throw new Error('Missing held publication');
      const changed = {
        ...record,
        ...(field === 'success' ? { publicationSucceeded: false } : {}),
        ...(field === 'sequence' ? { seq: record.seq + 1 } : {}),
        ...(field === 'path' ? { relPath: 'other.md' } : {}),
        ...(field === 'bytes' ? { incomingBytes: encoder.encode(D) } : {}),
        ...(field === 'identity' ? { stagedIdentity: 'different-file' } : {}),
      };
      expect(() => custody.writePublication(key, changed)).toThrow(
        'Publication success receipt changed',
      );
      expect(custody.readPublication(key)).toEqual(record);
    },
  );

  test('a legacy held row with no reason retains the local bytes through recovery', async () => {
    writeFileSync(target, C);
    const raw = new DatabaseSync(dbPath);
    try {
      raw
        .prepare(
          'INSERT INTO pending_op (workspace_id, doc_id, op_id, seq, payload) VALUES (?, ?, ?, ?, ?)',
        )
        .run(
          key.workspaceId,
          key.docId,
          'ok:publication:v1',
          2,
          Buffer.from(
            JSON.stringify({
              version: 2,
              id: 'c0dad00d-0000-0000-0000-000000000001',
              seq: 2,
              relPath: 'note.md',
              accountedBytes: Buffer.from(A).toString('base64'),
              incomingBytes: Buffer.from(B).toString('base64'),
              displacedBytes: null,
              localBytes: Buffer.from(C).toString('base64'),
              stagedIdentity: null,
              displacedIdentity: null,
              sourceRemoval: null,
              phase: 'held',
              holdReason: null,
            }),
          ),
        );
    } finally {
      raw.close();
    }
    const result = await new Materializer({ boundFolder: folder, custody }).recover(key);
    expect(result).toMatchObject({
      kind: 'held',
      reason: 'recovery-required',
      local: encoder.encode(C),
      incoming: encoder.encode(B),
    });
    expect(readFileSync(target, 'utf8')).toBe(C);
    expect(capturedVersions()).toContain(C);
    expect(Buffer.from(custody.readBase(key)?.baseBytes ?? []).toString('utf8')).toBe(A);
  });

  test('recovers the displaced local version after interruption and ordinary pending settlement', async () => {
    const interruption = new Error('Interrupted after the namespace effect');
    let injected = false;
    const fsAdapter = stagingThrough({
      ...daemonFsAdapter,
      rename: async (from: string, to: string) => {
        if (!injected && (from === target || to === target)) {
          injected = true;
          writeFileSync(target, C);
          await daemonFsAdapter.rename(from, to);
          throw interruption;
        }
        await daemonFsAdapter.rename(from, to);
      },
    });
    const interrupted = new Materializer({ boundFolder: folder, custody, fsAdapter });
    await expect(interrupted.materialize(input(B, 2, A))).rejects.toBe(interruption);
    expect(injected).toBe(true);
    expect(Buffer.from(custody.readBase(key)?.baseBytes ?? []).toString('utf8')).toBe(A);
    custody.commitReplicaPhase({
      key,
      seq: 3,
      replicaUpdate: snapshot(B),
      baseBytes: encoder.encode(B),
      pendingOps: [],
    });
    custody.close();
    custody = CustodyStore.open(dbPath);
    const recovered = await new Materializer({ boundFolder: folder, custody }).materialize(
      input(B, 3, A),
    );

    expect.soft(capturedVersions()).toContain(C);
    expect.soft(readFileSync(target, 'utf8')).toBe(C);
    expect.soft(replicaSource(custody)).toBe(B);
    expect.soft(recovered).toMatchObject({
      kind: 'held',
      local: encoder.encode(C),
      incoming: encoder.encode(B),
    });
  });

  test('recovers durable unaccounted bytes when the displaced file is unavailable', async () => {
    const interruption = new Error('Interrupted after captured custody');
    let capturePath: string | null = null;
    const persist = custody.writePublication.bind(custody);
    custody.writePublication = (docKey, record) => {
      persist(docKey, record);
      if (record.phase === 'captured') throw interruption;
    };
    const fsAdapter = stagingThrough({
      ...daemonFsAdapter,
      rename: async (from: string, to: string) => {
        if (from === target) {
          writeFileSync(target, C);
          capturePath = to;
        }
        await daemonFsAdapter.rename(from, to);
      },
    });
    await expect(
      new Materializer({ boundFolder: folder, custody, fsAdapter }).materialize(input(B, 2, A)),
    ).rejects.toBe(interruption);
    expect(custody.readPublication(key)?.displacedBytes).toEqual(encoder.encode(C));
    if (capturePath === null) throw new Error('Expected the real displaced file');
    rmSync(capturePath);
    writeFileSync(target, A);
    custody.close();
    custody = CustodyStore.open(dbPath);

    const recovered = await new Materializer({ boundFolder: folder, custody }).materialize(
      input(B, 3, A),
    );
    expect.soft(capturedVersions()).toContain(C);
    expect.soft(recovered).toMatchObject({
      kind: 'held',
      local: encoder.encode(C),
      incoming: encoder.encode(B),
    });
    expect.soft(replicaSource(custody)).toBe(B);
    expect.soft(custody.readBase(key)?.seq).toBe(1);
  });

  test('recovers a completed own publication without declaring a conflict or settling a new ticket', async () => {
    const interruption = new Error('Interrupted after publishing the candidate');
    const fsAdapter = stagingThrough({
      ...daemonFsAdapter,
      publish: async (from: string, to: string) => {
        publishFile(from, to, false);
        throw interruption;
      },
    });
    await expect(
      new Materializer({ boundFolder: folder, custody, fsAdapter }).materialize(input(B, 2, A)),
    ).rejects.toBe(interruption);
    custody.close();
    custody = CustodyStore.open(dbPath);
    const materializer = new Materializer({ boundFolder: folder, custody });
    const recovered = await materializer.materialize(input(B, 3, A));
    expect(recovered).toMatchObject({ kind: 'recovered', state: 'published' });
    expect(readFileSync(target, 'utf8')).toBe(B);
    expect(replicaSource(custody)).toBe(B);
    expect(Buffer.from(custody.readBase(key)?.baseBytes ?? []).toString('utf8')).toBe(A);
    expect(custody.readConflicts(key)).toEqual([]);
    if (recovered.kind !== 'recovered' || recovered.file === null)
      throw new Error('Expected the recovered own publication');
    expect(custody.commitBase(key, 2, encoder.encode(B), recovered.file)).toBe(true);
    expect(
      await materializer.retirePublication(key, {
        publicationId: recovered.publicationId,
        versions: [recovered.file.bytes],
        destination: recovered.file,
      }),
    ).toBeNull();
    expect(custody.readPublication(key)).toBeNull();
    expect(await materializer.materialize(input(B, 3, B))).toMatchObject({ kind: 'settled' });
    expect(custody.readAcknowledgedFile(key)).toMatchObject({ seq: 3 });
  });

  test('restores accounted bytes from an interrupted displacement before accepting a new attempt', async () => {
    const interruption = new Error('Interrupted after moving accounted bytes');
    const fsAdapter = stagingThrough({
      ...daemonFsAdapter,
      rename: async (from: string, to: string) => {
        await daemonFsAdapter.rename(from, to);
        throw interruption;
      },
    });
    await expect(
      new Materializer({ boundFolder: folder, custody, fsAdapter }).materialize(input(B, 2, A)),
    ).rejects.toBe(interruption);
    custody.close();
    custody = CustodyStore.open(dbPath);
    const materializer = new Materializer({ boundFolder: folder, custody });
    const recovered = await materializer.materialize(input(B, 3, A));
    expect(recovered).toMatchObject({ kind: 'recovered', state: 'restored' });
    expect(readFileSync(target, 'utf8')).toBe(A);
    expect(replicaSource(custody)).toBe(B);
    expect(custody.readBase(key)?.seq).toBe(1);
    if (recovered.kind !== 'recovered') throw new Error('Expected accounted-file recovery');
    expect(
      await materializer.retirePublication(key, {
        publicationId: recovered.publicationId,
        versions: [encoder.encode(A)],
        destination: recovered.file,
      }),
    ).toBeNull();
    expect(await materializer.materialize(input(B, 3, A))).toMatchObject({ kind: 'settled' });
    expect(readFileSync(target, 'utf8')).toBe(B);
  });

  test('restores the displaced file before reporting a failed candidate publication', async () => {
    let publicationError: unknown;
    const fsAdapter = stagingThrough({
      ...daemonFsAdapter,
      publish: async (from: string, to: string) => {
        if (from.includes('.publication-stage.tmp.')) renameSync(from, `${from}.unavailable`);
        try {
          publishFile(from, to, false);
        } catch (error) {
          publicationError = error;
          throw error;
        }
      },
    });
    await expect(
      new Materializer({ boundFolder: folder, custody, fsAdapter }).materialize(input(B, 2, A)),
    ).rejects.toThrow();
    expect(publicationError).toBeInstanceOf(Error);
    expect.soft(existsSync(target) ? readFileSync(target, 'utf8') : null).toBe(A);
    expect.soft(replicaSource(custody)).toBe(B);
    expect.soft(custody.readPublication(key)).toMatchObject({
      phase: 'captured',
      accountedBytes: encoder.encode(A),
      displacedBytes: encoder.encode(A),
    });
    expect.soft(custody.readBase(key)?.seq).toBe(1);
    const materializer = new Materializer({ boundFolder: folder, custody });
    const recovered = await materializer.recover(key);
    if (recovered?.kind !== 'recovered') throw new Error('Expected accounted-file recovery');
    expect(
      await materializer.retirePublication(key, {
        publicationId: recovered.publicationId,
        versions: [encoder.encode(A)],
        destination: recovered.file,
      }),
    ).toBeNull();
    expect(await materializer.materialize(input(B, 3, A))).toMatchObject({ kind: 'settled' });
    expect(readFileSync(target, 'utf8')).toBe(B);
  });

  test.each(['Operation not permitted (os error 1)', 'Operation not supported (os error 45)'])(
    'keeps the file at its path when the folder cannot publish (%s)',
    async (message) => {
      const unsupportedFs = {
        ...daemonFsAdapter,
        publish: async () => {
          throw Object.assign(new Error(message), { code: 'GenericFailure' });
        },
      };
      await expect(
        new Materializer({ boundFolder: folder, custody, fsAdapter: unsupportedFs }).materialize(
          input(B, 2, A),
        ),
      ).rejects.toThrow(message);
      expect.soft(existsSync(target) ? readFileSync(target, 'utf8') : null).toBe(A);
      expect.soft(readdirSync(folder).filter((name) => name.includes('.publication-'))).toEqual([]);
      expect.soft(custody.readBase(key)?.seq).toBe(1);
      const materializer = new Materializer({ boundFolder: folder, custody });
      const recovered = await materializer.recover(key);
      if (recovered?.kind !== 'recovered') throw new Error('Expected accounted-file recovery');
      expect(recovered).toMatchObject({ state: 'untouched' });
      expect(
        await materializer.retirePublication(key, {
          publicationId: recovered.publicationId,
          versions: [encoder.encode(A)],
          destination: recovered.file,
        }),
      ).toBeNull();
      expect(await materializer.materialize(input(B, 3, A))).toMatchObject({ kind: 'settled' });
      expect(readFileSync(target, 'utf8')).toBe(B);
    },
  );

  test('preserves a destination recreated during failed-publication restoration', async () => {
    const fsAdapter = stagingThrough({
      ...daemonFsAdapter,
      publish: async (from: string, to: string) => {
        if (from.includes('.publication-stage.tmp.')) renameSync(from, `${from}.unavailable`);
        else writeFileSync(to, D);
        publishFile(from, to, false);
      },
    });
    const result = await new Materializer({ boundFolder: folder, custody, fsAdapter }).materialize(
      input(B, 2, A),
    );
    expect.soft(readFileSync(target, 'utf8')).toBe(D);
    expect.soft(capturedVersions()).toContain(D);
    expect.soft(replicaSource(custody)).toBe(B);
    expect.soft(custody.readBase(key)?.seq).toBe(1);
    expect.soft(result).toMatchObject({ kind: 'held', reason: 'destination-recreated' });
  });

  test('does not replace a destination recreated before the candidate is published', async () => {
    let injected = false;
    const fsAdapter = stagingThrough({
      ...daemonFsAdapter,
      rename: async (from: string, to: string) => {
        if (!injected && from === target) {
          await daemonFsAdapter.rename(from, to);
          injected = true;
          writeFileSync(target, D);
          return;
        }
        if (!injected && to === target) {
          injected = true;
          writeFileSync(target, D);
        }
        await daemonFsAdapter.rename(from, to);
      },
    });
    const result = await new Materializer({ boundFolder: folder, custody, fsAdapter }).materialize(
      input(B, 2, A),
    );

    expect(injected).toBe(true);
    expect.soft(readFileSync(target, 'utf8')).toBe(D);
    expect.soft(capturedVersions()).toContain(D);
    expect.soft(replicaSource(custody)).toBe(B);
    expect.soft(Buffer.from(custody.readBase(key)?.baseBytes ?? []).toString('utf8')).toBe(A);
    expect.soft(result).toMatchObject({ kind: 'held', local: encoder.encode(D) });
  });

  test('accounts for an open-descriptor edit made before candidate publication finishes', async () => {
    const fd = openSync(target, 'r+');
    let injected = false;
    const writeLocal = () => {
      writeSync(fd, C, 0, 'utf8');
      fsyncSync(fd);
      injected = true;
    };
    const fsAdapter = stagingThrough({
      ...daemonFsAdapter,
      rename: async (from: string, to: string) => {
        if (to === target) writeLocal();
        await daemonFsAdapter.rename(from, to);
      },
      publish: async (from: string, to: string) => {
        writeLocal();
        publishFile(from, to, false);
      },
    });
    try {
      const result = await new Materializer({
        boundFolder: folder,
        custody,
        fsAdapter,
      }).materialize(input(B, 2, A));

      expect(injected).toBe(true);
      expect.soft(capturedVersions()).toContain(C);
      expect.soft(replicaSource(custody)).toBe(B);
      expect.soft(Buffer.from(custody.readBase(key)?.baseBytes ?? []).toString('utf8')).toBe(A);
      expect.soft(result).toMatchObject({
        kind: 'held',
        local: encoder.encode(C),
        incoming: encoder.encode(B),
      });
    } finally {
      closeSync(fd);
    }
  });

  async function heldWithRetainedAndRecreatedFiles() {
    const materializer = new Materializer({
      boundFolder: folder,
      custody,
      fsAdapter: stagingThrough({
        ...daemonFsAdapter,
        rename: async (from, to) => {
          writeFileSync(target, C);
          await daemonFsAdapter.rename(from, to);
          writeFileSync(target, D);
        },
      }),
    });
    const held = await materializer.materialize(input(B, 2, A));
    expect(held).toMatchObject({ kind: 'held', local: encoder.encode(C) });
    if (held.kind !== 'held') throw new Error('Expected retained local publication');
    return { materializer, held };
  }

  test('a held publication retains a recreated destination after a later save', async () => {
    await heldWithRetainedAndRecreatedFiles();
    expect(readFileSync(target, 'utf8')).toBe(D);
    const later = 'EEEE\n';
    writeFileSync(target, later);
    custody.close();
    custody = CustodyStore.open(dbPath);

    expect(readFileSync(target, 'utf8')).toBe(later);
    expect(capturedVersions()).toEqual(expect.arrayContaining([C, D]));
    expect(replicaSource(custody)).toBe(B);
    expect(Buffer.from(custody.readBase(key)?.baseBytes ?? []).toString('utf8')).toBe(A);
    expect(custody.readPublication(key)).toMatchObject({
      phase: 'held',
      localBytes: encoder.encode(C),
    });
  });

  test('a version observed during publication retirement survives a later save', async () => {
    const later = 'EEEE\n';
    let replaced = false;
    const materializer = new Materializer({
      boundFolder: folder,
      custody,
      fsAdapter: stagingThrough({
        ...daemonFsAdapter,
        unlink: async (path) => {
          unlinkSync(path);
          if (!replaced) {
            saveFixture(target, D);
            replaced = true;
          }
        },
        sync: async (path) => {
          expect(readFileSync(target, 'utf8')).toBe(D);
          saveFixture(target, later);
          syncFileAndParents(path);
        },
      }),
    });

    expect(await materializer.materialize(input(B, 2, A))).toMatchObject({ kind: 'settled' });
    expect(replaced).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe(later);
    custody.close();
    custody = CustodyStore.open(dbPath);

    expect(capturedVersions()).toContain(D);
    expect(replicaSource(custody)).toBe(B);
  });

  test('retirement retains a genuine reversion to earlier accounted bytes', async () => {
    const legacy = new DatabaseSync(dbPath);
    try {
      legacy.prepare('DELETE FROM recovery_version').run();
    } finally {
      legacy.close();
    }
    expect(capturedVersions()).toEqual([]);
    expect(readFileSync(target, 'utf8')).toBe(A);
    const later = 'EEEE\n';
    let reverted = false;
    const materializer = new Materializer({
      boundFolder: folder,
      custody,
      fsAdapter: stagingThrough({
        ...daemonFsAdapter,
        unlink: async (path) => {
          unlinkSync(path);
          if (!reverted) {
            saveFixture(target, A);
            reverted = true;
          }
        },
        sync: async (path) => {
          expect(readFileSync(target, 'utf8')).toBe(A);
          saveFixture(target, later);
          syncFileAndParents(path);
        },
      }),
    });

    expect(await materializer.materialize(input(B, 2, A))).toMatchObject({ kind: 'settled' });
    expect(reverted).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe(later);
    custody.close();
    custody = CustodyStore.open(dbPath);

    expect(custody.readPublication(key)).toBeNull();
    expect(Buffer.from(custody.readBase(key)?.baseBytes ?? []).toString('utf8')).toBe(B);
    expect(capturedVersions()).toContain(A);
  });

  test('retirement retains an intervening save equal to the incoming bytes', async () => {
    const later = 'EEEE\n';
    let reverted = false;
    const materializer = new Materializer({
      boundFolder: folder,
      custody,
      fsAdapter: stagingThrough({
        ...daemonFsAdapter,
        unlink: async (path) => {
          unlinkSync(path);
          if (!reverted) {
            const before = await readPublicationFile(target);
            expect(before?.bytes).toEqual(encoder.encode(B));
            saveFixture(target, D);
            expect(readFileSync(target, 'utf8')).toBe(D);
            saveFixture(target, B);
            utimesSync(target, new Date(0), new Date(0));
            const after = await readPublicationFile(target);
            expect(after?.fileIdentity).toBe(before?.fileIdentity);
            expect(after?.mtimeNs).not.toBe(before?.mtimeNs);
            reverted = true;
          }
        },
        sync: async (path) => {
          expect(readFileSync(target, 'utf8')).toBe(B);
          saveFixture(target, later);
          syncFileAndParents(path);
        },
      }),
    });

    expect(await materializer.materialize(input(B, 2, A))).toMatchObject({ kind: 'settled' });
    expect(reverted).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe(later);
    expect(
      await new Materializer({ boundFolder: folder, custody }).materialize(input(later, 3, later)),
    ).toMatchObject({ kind: 'settled' });
    custody.close();
    custody = CustodyStore.open(dbPath);

    expect(custody.readPublication(key)).toBeNull();
    expect(Buffer.from(custody.readBase(key)?.baseBytes ?? []).toString('utf8')).toBe(later);
    expect(replicaSource(custody)).toBe(later);
    expect(capturedVersions()).toContain(B);
  });

  function savingDuringNextTargetRead(
    armed: () => boolean,
    saved = D,
  ): { readonly refused: () => boolean } {
    let refused = false;
    const read = publication.readPublicationFile;
    const spy = vi.spyOn(publication, 'readPublicationFile').mockImplementation((path, assert) => {
      if (refused || path !== target || !armed()) return read(path, assert);
      refused = true;
      saveFixture(target, saved);
      return Promise.reject(
        new PublicationFileError(
          'changed-during-read',
          'Publication file changed while being read',
        ),
      );
    });
    onTestFinished(() => spy.mockRestore());
    return { refused: () => refused };
  }

  function publishingArmedAt(point: 'move' | 'receipt'): {
    readonly materializer: Materializer;
    readonly armed: () => boolean;
  } {
    let armed = false;
    const adapter = stagingThrough(daemonFsAdapter);
    const publish = adapter.publish;
    if (publish === undefined) throw new Error('Missing production publication seam');
    const persist = custody.writePublication.bind(custody);
    custody.writePublication = (docKey, record) => {
      persist(docKey, record);
      if (point === 'receipt' && record.phase === 'published') armed = true;
    };
    return {
      armed: () => armed,
      materializer: new Materializer({
        boundFolder: folder,
        custody,
        fsAdapter: {
          ...adapter,
          publish: async (from, to) => {
            await publish(from, to);
            if (point === 'move' && to === target) armed = true;
          },
        },
      }),
    };
  }

  test.each([
    ['before', 'move'],
    ['after', 'receipt'],
  ] as const)(
    'a save that lands while the published page is read %s the success receipt is held as the user version',
    async (_when, point) => {
      const publishing = publishingArmedAt(point);
      const saving = savingDuringNextTargetRead(publishing.armed);

      expect(await publishing.materializer.materialize(input(B, 2, A))).toMatchObject({
        kind: 'held',
        reason: 'destination-recreated',
        local: encoder.encode(D),
      });
      expect(saving.refused()).toBe(true);
      expect(readFileSync(target, 'utf8')).toBe(D);
      custody.close();
      custody = CustodyStore.open(dbPath);

      expect(custody.readPublication(key)).toMatchObject({
        phase: 'held',
        holdReason: 'destination-recreated',
        publicationSucceeded: true,
      });
      expect(capturedVersions()).toContain(D);
    },
  );

  test('a save that lands while retirement reads the page is captured and the publication completes', async () => {
    let retiring = false;
    const saving = savingDuringNextTargetRead(() => retiring);
    const materializer = new Materializer({
      boundFolder: folder,
      custody,
      fsAdapter: stagingThrough({
        ...daemonFsAdapter,
        unlink: async (path) => {
          unlinkSync(path);
          retiring = true;
        },
      }),
    });

    expect(await materializer.materialize(input(B, 2, A))).toMatchObject({ kind: 'settled' });
    expect(saving.refused()).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe(D);
    custody.close();
    custody = CustodyStore.open(dbPath);

    expect(custody.readPublication(key)).toBeNull();
    expect(Buffer.from(custody.readBase(key)?.baseBytes ?? []).toString('utf8')).toBe(B);
    expect(replicaSource(custody)).toBe(B);
    expect(capturedVersions()).toContain(D);
  });

  function refusingEveryTargetRead(
    armed: () => boolean,
    kind: PublicationFileError['kind'],
  ): { readonly reads: () => number } {
    let reads = 0;
    const read = publication.readPublicationFile;
    const spy = vi.spyOn(publication, 'readPublicationFile').mockImplementation((path, assert) => {
      if (path !== target || !armed()) return read(path, assert);
      reads++;
      if (reads > 10) return Promise.reject(new Error('The page was read again without a bound'));
      return Promise.reject(new PublicationFileError(kind, `Publication file refused: ${kind}`));
    });
    onTestFinished(() => spy.mockRestore());
    return { reads: () => reads };
  }

  test.each([
    ['changed-during-read', 3, 'before', 'move', false],
    ['not-regular-file', 1, 'before', 'move', false],
    ['changed-during-read', 3, 'after', 'receipt', true],
    ['not-regular-file', 1, 'after', 'receipt', true],
  ] as const)(
    'a published page whose reads keep failing as %s fails the landing after %i read(s) %s the success receipt',
    async (kind, expectedReads, _when, point, publicationSucceeded) => {
      const publishing = publishingArmedAt(point);
      const refusing = refusingEveryTargetRead(publishing.armed, kind);

      await expect(publishing.materializer.materialize(input(B, 2, A))).rejects.toMatchObject({
        kind,
      });
      expect(refusing.reads()).toBe(expectedReads);
      expect(readFileSync(target, 'utf8')).toBe(B);
      expect(custody.readPublication(key)).toMatchObject({ publicationSucceeded });
      expect(custody.readBase(key)?.seq).toBe(1);
    },
  );

  test.each([
    ['first', 1],
    ['last', 2],
  ])(
    'a save that lands while retirement of a held publication makes its %s read of the page is held as the user version',
    async (_read, readNumber) => {
      const later = 'EEEE\n';
      const { materializer, held } = await heldWithRetainedAndRecreatedFiles();
      const destination = await readPublicationFile(target);
      let targetReads = 0;
      const saving = savingDuringNextTargetRead(() => ++targetReads === readNumber, later);

      expect(
        await materializer.retirePublication(key, {
          publicationId: held.publicationId,
          versions: [encoder.encode(C), encoder.encode(D)],
          destination,
        }),
      ).toMatchObject({
        kind: 'held',
        reason: 'destination-recreated',
        local: encoder.encode(later),
      });
      expect(saving.refused()).toBe(true);
      expect(readFileSync(target, 'utf8')).toBe(later);
      expect(custody.readPublication(key)).not.toBeNull();
      expect(capturedVersions()).toEqual(expect.arrayContaining([C, D, later]));
    },
  );

  test('a save that lands while recovery reads the published page is held as the user version', async () => {
    const later = 'EEEE\n';
    const interruption = new Error('Interrupted after publishing the candidate');
    await expect(
      new Materializer({
        boundFolder: folder,
        custody,
        fsAdapter: stagingThrough({
          ...daemonFsAdapter,
          publish: async (from: string, to: string) => {
            publishFile(from, to, false);
            throw interruption;
          },
        }),
      }).materialize(input(B, 2, A)),
    ).rejects.toBe(interruption);
    custody.close();
    custody = CustodyStore.open(dbPath);
    let recovering = false;
    const saving = savingDuringNextTargetRead(() => recovering, later);
    recovering = true;

    expect(
      await new Materializer({ boundFolder: folder, custody }).materialize(input(B, 3, A)),
    ).toMatchObject({ kind: 'held', local: encoder.encode(later) });
    expect(saving.refused()).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe(later);
    expect(custody.readPublication(key)).not.toBeNull();
    expect(capturedVersions()).toContain(later);
  });

  test('an unchanged candidate remains recoverable when base settlement is interrupted', async () => {
    const interruption = new Error('Interrupted before base settlement');
    custody.commitBase = () => {
      expect(readFileSync(target, 'utf8')).toBe(B);
      throw interruption;
    };
    await expect(
      new Materializer({ boundFolder: folder, custody }).materialize(input(B, 2, A)),
    ).rejects.toBe(interruption);
    expect(capturedVersions()).not.toContain(B);
    const later = 'EEEE\n';
    saveFixture(target, later);
    custody.close();
    custody = CustodyStore.open(dbPath);

    expect(replicaSource(custody)).toBe(B);
    expect(Buffer.from(custody.readBase(key)?.baseBytes ?? []).toString('utf8')).toBe(A);
    expect(custody.readPublication(key)).toMatchObject({
      publicationSucceeded: true,
      incomingBytes: encoder.encode(B),
    });
    expect(await new Materializer({ boundFolder: folder, custody }).recover(key)).toMatchObject({
      kind: 'held',
      local: encoder.encode(later),
      incoming: encoder.encode(B),
    });
    expect(readFileSync(target, 'utf8')).toBe(later);
    expect(capturedVersions()).toContain(later);
  });

  test('a retained descriptor reversion survives publication and later base advancement', async () => {
    const publish = daemonFsAdapter.publish;
    if (publish === undefined) throw new Error('Missing production publication seam');
    const writer = openSync(target, 'r+');
    let capture: string | null = null;
    let reverted = false;
    const materializer = new Materializer({
      boundFolder: folder,
      custody,
      fsAdapter: stagingThrough({
        ...daemonFsAdapter,
        rename: async (from, to) => {
          await daemonFsAdapter.rename(from, to);
          if (from === target) capture = to;
        },
        publish: async (from, to) => {
          await publish(from, to);
          expect(readFileSync(target, 'utf8')).toBe(B);
          if (capture === null) throw new Error('Expected the retained original file');
          const before = await readPublicationFile(capture);
          expect(before?.bytes).toEqual(encoder.encode(A));
          writeSync(writer, D, 0, 'utf8');
          fsyncSync(writer);
          expect(readFileSync(capture, 'utf8')).toBe(D);
          writeSync(writer, A, 0, 'utf8');
          fsyncSync(writer);
          utimesSync(capture, new Date(0), new Date(0));
          const after = await readPublicationFile(capture);
          expect(after?.fileIdentity).toBe(before?.fileIdentity);
          expect(after?.bytes).toEqual(before?.bytes);
          expect(after?.mtimeNs).not.toBe(before?.mtimeNs);
          expect(after).not.toEqual(before);
          reverted = true;
        },
      }),
    });
    try {
      expect(capturedVersions()).not.toContain(A);
      const result = await materializer.materialize(input(B, 2, A));
      expect(reverted).toBe(true);
      expect(capturedVersions()).toContain(A);
      const later = 'EEEE\n';
      saveFixture(target, later);
      if (result.kind !== 'settled')
        await materializer.retirePublication(key, {
          publicationId: result.publicationId,
          versions: [encoder.encode(A), encoder.encode(later)],
          destination: await readPublicationFile(target),
        });
      await new Materializer({ boundFolder: folder, custody }).materialize(input(later, 3, later));
      custody.close();
      custody = CustodyStore.open(dbPath);

      expect(custody.readPublication(key)).toBeNull();
      expect(Buffer.from(custody.readBase(key)?.baseBytes ?? []).toString('utf8')).toBe(later);
      expect(replicaSource(custody)).toBe(later);
      expect(capturedVersions()).toContain(A);
    } finally {
      closeSync(writer);
    }
  });

  test('explicit retirement retains a descriptor save equal to the former base', async () => {
    const writer = openSync(target, 'r+');
    try {
      const { materializer, held } = await heldWithRetainedAndRecreatedFiles();
      expect(capturedVersions()).not.toContain(A);
      const later = 'EEEE\n';
      saveFixture(target, later);
      const destination = await readPublicationFile(target);
      if (destination === null) throw new Error('Expected the later file');
      custody.commitReplicaPhase({
        key,
        seq: 3,
        replicaUpdate: snapshot(later),
        baseBytes: encoder.encode(later),
      });
      expect(custody.commitBase(key, 3, encoder.encode(later), destination)).toBe(true);
      expect(custody.readPublication(key)?.id).toBe(held.publicationId);
      writeSync(writer, A, 0, 'utf8');
      fsyncSync(writer);
      if (held.retainedPath === null) throw new Error('Expected the retained original file');
      expect(readFileSync(held.retainedPath, 'utf8')).toBe(A);
      const result = await materializer.retirePublication(key, {
        publicationId: held.publicationId,
        versions: [encoder.encode(C), encoder.encode(D), encoder.encode(later)],
        destination,
      });
      expect(capturedVersions()).toContain(A);
      if (result !== null)
        await materializer.retirePublication(key, {
          publicationId: result.publicationId,
          versions: [
            encoder.encode(A),
            encoder.encode(C),
            encoder.encode(D),
            encoder.encode(later),
          ],
          destination: await readPublicationFile(target),
        });
      custody.close();
      custody = CustodyStore.open(dbPath);

      expect(custody.readPublication(key)).toBeNull();
      expect(Buffer.from(custody.readBase(key)?.baseBytes ?? []).toString('utf8')).toBe(later);
      expect(capturedVersions()).toContain(A);
    } finally {
      closeSync(writer);
    }
  });

  test('a held restoration retains an intervening version before a later save', async () => {
    const later = 'EEEE\n';
    let restored = false;
    let superseded = false;
    const materializer = new Materializer({
      boundFolder: folder,
      custody,
      fsAdapter: stagingThrough({
        ...daemonFsAdapter,
        rename: async (from, to) => {
          saveFixture(target, C);
          await daemonFsAdapter.rename(from, to);
        },
        publish: async (from, to) => {
          linkSync(from, to);
          saveFixture(target, D);
          restored = true;
          throw new Error('Interrupted after restoring the retained link');
        },
        unlink: async (path, proof) => {
          unlinkSync(path);
          if (proof?.source === 'capture') {
            saveFixture(target, later);
            superseded = true;
          }
        },
      }),
    });

    expect(await materializer.materialize(input(B, 2, A))).toMatchObject({
      kind: 'held',
      local: encoder.encode(C),
      incoming: encoder.encode(B),
    });
    expect(restored).toBe(true);
    expect(superseded).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe(later);
    custody.close();
    custody = CustodyStore.open(dbPath);

    expect(capturedVersions()).toEqual(expect.arrayContaining([C, D, later]));
    expect(replicaSource(custody)).toBe(B);
  });

  test('retires one publication after both retained and recreated versions have been accounted', async () => {
    const { materializer, held } = await heldWithRetainedAndRecreatedFiles();
    const destination = await readPublicationFile(target);
    expect(capturedVersions()).toEqual(expect.arrayContaining([C, D]));
    expect(
      await materializer.retirePublication(key, {
        publicationId: held.publicationId,
        versions: [encoder.encode(C), encoder.encode(D)],
        destination,
      }),
    ).toBeNull();
    expect(custody.readPublication(key)).toBeNull();
    expect(await readPublicationFile(target)).toEqual(destination);
    expect(replicaSource(custody)).toBe(B);
    if (held.retainedPath === null) throw new Error('Expected a retained file');
    expect(existsSync(held.retainedPath)).toBe(false);
  });

  test('refuses retirement of unaccounted saved bytes even when the capture path is absent', async () => {
    const { materializer, held } = await heldWithRetainedAndRecreatedFiles();
    if (held.retainedPath === null) throw new Error('Expected a retained file');
    rmSync(held.retainedPath);
    const record = custody.readPublication(key);
    if (record === null) throw new Error('Expected the publication record');
    custody.writePublication(key, { ...record, localBytes: encoder.encode(D) });
    expect(
      await materializer.retirePublication(key, {
        publicationId: held.publicationId,
        versions: [encoder.encode(D)],
        destination: await readPublicationFile(target),
      }),
    ).toMatchObject({ kind: 'held', local: encoder.encode(C) });
    expect(custody.readPublication(key)).not.toBeNull();
    expect(readFileSync(target, 'utf8')).toBe(D);
  });

  test('retiring a held publication while a folder stands at its target leaves the folder alone and clears the publication and its own files', async () => {
    const { materializer, held } = await heldWithRetainedAndRecreatedFiles();
    if (held.retainedPath === null) throw new Error('Expected a retained file');
    rmSync(target);
    mkdirSync(target);
    writeFileSync(join(target, 'inner.md'), D);

    expect(
      await materializer.retirePublicationLeavingTarget(key, {
        publicationId: held.publicationId,
        versions: [encoder.encode(C), encoder.encode(D)],
      }),
    ).toBeNull();
    expect({
      publication: custody.readPublication(key),
      retained: existsSync(held.retainedPath),
      folder: readdirSync(target),
      inner: readFileSync(join(target, 'inner.md'), 'utf8'),
    }).toEqual({ publication: null, retained: false, folder: ['inner.md'], inner: D });
  });

  async function heldWithRetainedFileAt(relPath: string) {
    const page = join(folder, relPath);
    mkdirSync(join(page, '..'), { recursive: true });
    writeFileSync(page, A);
    const materializer = new Materializer({
      boundFolder: folder,
      custody,
      fsAdapter: stagingThrough({
        ...daemonFsAdapter,
        rename: async (from, to) => {
          writeFileSync(page, C);
          await daemonFsAdapter.rename(from, to);
          writeFileSync(page, D);
        },
      }),
    });
    const held = await materializer.materialize({ ...input(B, 2, A), relPath, absPath: page });
    if (held.kind !== 'held' || held.retainedPath === null)
      throw new Error('Expected a held publication with a retained file');
    return { materializer, held };
  }

  test("retiring a held publication leaving its target while a file stands where the target's folder was clears the publication and leaves that file and the moved folder alone", async () => {
    const { materializer, held } = await heldWithRetainedFileAt('sub/note.md');
    const moved = join(folder, 'moved-sub');
    renameSync(join(folder, 'sub'), moved);
    writeFileSync(join(folder, 'sub'), 'A plain file.\n');
    const movedBefore = readdirSync(moved).sort();

    expect(
      await materializer.retirePublicationLeavingTarget(key, {
        publicationId: held.publicationId,
        versions: [encoder.encode(C), encoder.encode(D)],
      }),
    ).toBeNull();
    expect({
      publication: custody.readPublication(key),
      file: readFileSync(join(folder, 'sub'), 'utf8'),
      moved: readdirSync(moved).sort(),
    }).toEqual({ publication: null, file: 'A plain file.\n', moved: movedBefore });
  });

  test("retiring a held publication leaving its target while a file stands where a folder above the target's folder was clears the publication and leaves that file and the moved folder alone", async () => {
    const { materializer, held } = await heldWithRetainedFileAt('a/sub/note.md');
    const moved = join(folder, 'moved-a');
    renameSync(join(folder, 'a'), moved);
    writeFileSync(join(folder, 'a'), 'A plain file.\n');
    const movedBefore = readdirSync(join(moved, 'sub')).sort();
    expect(movedBefore.length).toBeGreaterThan(1);

    expect(
      await materializer.retirePublicationLeavingTarget(key, {
        publicationId: held.publicationId,
        versions: [encoder.encode(C), encoder.encode(D)],
      }),
    ).toBeNull();
    expect({
      publication: custody.readPublication(key),
      file: readFileSync(join(folder, 'a'), 'utf8'),
      moved: readdirSync(join(moved, 'sub')).sort(),
    }).toEqual({ publication: null, file: 'A plain file.\n', moved: movedBefore });
  });

  test('retiring a held publication leaving its target after its folder was moved away clears the publication and leaves the moved folder alone', async () => {
    const { materializer, held } = await heldWithRetainedFileAt('sub/note.md');
    const moved = join(folder, 'moved-sub');
    renameSync(join(folder, 'sub'), moved);
    const movedBefore = readdirSync(moved).sort();
    expect(movedBefore.length).toBeGreaterThan(1);

    expect(
      await materializer.retirePublicationLeavingTarget(key, {
        publicationId: held.publicationId,
        versions: [encoder.encode(C), encoder.encode(D)],
      }),
    ).toBeNull();
    expect({
      publication: custody.readPublication(key),
      folder: existsSync(join(folder, 'sub')),
      moved: readdirSync(moved).sort(),
    }).toEqual({ publication: null, folder: false, moved: movedBefore });
  });

  test('refuses to retire a held publication leaving its target while its own retained file holds bytes nothing accounts for', async () => {
    const { materializer, held } = await heldWithRetainedAndRecreatedFiles();
    if (held.retainedPath === null) throw new Error('Expected a retained file');

    expect(
      await materializer.retirePublicationLeavingTarget(key, {
        publicationId: held.publicationId,
        versions: [],
      }),
    ).toEqual({ reason: 'retained-file-changed', bytes: encoder.encode(C) });
    expect({
      publication: custody.readPublication(key)?.id,
      retained: readFileSync(held.retainedPath, 'utf8'),
      target: readFileSync(target, 'utf8'),
    }).toEqual({ publication: held.publicationId, retained: C, target: D });
  });

  test.each([
    ['same bytes on a new inode', D],
    ['an already accounted version', C],
  ])('refuses a new destination observation containing %s', async (_description, content) => {
    const { materializer, held } = await heldWithRetainedAndRecreatedFiles();
    const destination = await readPublicationFile(target);
    renameSync(target, join(folder, 'saved-destination.md'));
    writeFileSync(target, content);
    expect(
      await materializer.retirePublication(key, {
        publicationId: held.publicationId,
        versions: [encoder.encode(C), encoder.encode(D)],
        destination,
      }),
    ).toMatchObject({ kind: 'held', local: encoder.encode(content) });
    expect(custody.readPublication(key)).not.toBeNull();
    expect(readFileSync(target, 'utf8')).toBe(content);
    if (held.retainedPath === null) throw new Error('Expected a retained file');
    expect(readFileSync(held.retainedPath, 'utf8')).toBe(C);
  });

  test('normalizes the owned stage link pair before returning a recovered file observation', async () => {
    const interruption = new Error('Interrupted between link and unlink');
    let stage = '';
    await expect(
      new Materializer({
        boundFolder: folder,
        custody,
        fsAdapter: stagingThrough({
          ...daemonFsAdapter,
          publish: async (from, to) => {
            stage = from;
            linkSync(from, to);
            throw interruption;
          },
        }),
      }).materialize(input(B, 2, A)),
    ).rejects.toBe(interruption);
    expect(lstatSync(target).nlink).toBe(2);
    const unlinked: { path: string; proof: OwnedPublicationLink | undefined }[] = [];
    const synced: string[] = [];
    const recovered = await new Materializer({
      boundFolder: folder,
      custody,
      fsAdapter: stagingThrough({
        ...daemonFsAdapter,
        unlink: async (path, proof) => {
          unlinked.push({ path, proof });
          unlinkSync(path);
        },
        sync: async (path) => {
          syncFileAndParents(path);
          synced.push(path);
        },
      }),
    }).recover(key);
    expect.soft(recovered).toMatchObject({ kind: 'recovered', state: 'published' });
    expect.soft(lstatSync(target).nlink).toBe(1);
    expect.soft(existsSync(stage)).toBe(false);
    expect.soft(unlinked).toEqual([
      {
        path: stage,
        proof: {
          publicationId: custody.readPublication(key)?.id,
          source: 'stage',
          destinationPath: target,
          fileIdentity: custody.readPublication(key)?.stagedIdentity,
        },
      },
    ]);
    expect.soft(synced).toEqual([target]);
    if (recovered?.kind !== 'recovered') throw new Error('Expected own-publication recovery');
    expect(recovered.file).toEqual(await readPublicationFile(target));
    expect(custody.readBase(key)?.seq).toBe(1);
  });

  test('recovery retains a descriptor reversion observed after stage link normalization', async () => {
    const interruption = new Error('Interrupted between link and unlink');
    const writer = openSync(target, 'r+');
    try {
      await expect(
        new Materializer({
          boundFolder: folder,
          custody,
          fsAdapter: stagingThrough({
            ...daemonFsAdapter,
            publish: async (from, to) => {
              linkSync(from, to);
              throw interruption;
            },
          }),
        }).materialize(input(B, 2, A)),
      ).rejects.toBe(interruption);
      writeSync(writer, C, 0, 'utf8');
      fsyncSync(writer);
      expect(capturedVersions()).not.toContain(A);
      let reverted = false;
      const materializer = new Materializer({
        boundFolder: folder,
        custody,
        fsAdapter: stagingThrough({
          ...daemonFsAdapter,
          unlink: async (path, proof) => {
            unlinkSync(path);
            if (proof?.source === 'stage') {
              expect(capturedVersions()).toContain(C);
              writeSync(writer, A, 0, 'utf8');
              fsyncSync(writer);
              reverted = true;
            }
          },
        }),
      });
      const recovered = await materializer.recover(key);
      expect(reverted).toBe(true);
      expect(recovered).toMatchObject({ kind: 'recovered', state: 'published' });
      if (recovered?.kind !== 'recovered' || recovered.state !== 'published')
        throw new Error('Expected own-publication recovery');
      expect(custody.commitBase(key, recovered.seq, recovered.incoming, recovered.file)).toBe(true);
      writeSync(writer, B, 0, 'utf8');
      fsyncSync(writer);
      expect(
        await materializer.retirePublication(key, {
          publicationId: recovered.publicationId,
          versions: [recovered.base, recovered.incoming],
          destination: recovered.file,
        }),
      ).toBeNull();
      custody.close();
      custody = CustodyStore.open(dbPath);

      expect(custody.readPublication(key)).toBeNull();
      expect(Buffer.from(custody.readBase(key)?.baseBytes ?? []).toString('utf8')).toBe(B);
      expect(replicaSource(custody)).toBe(B);
      expect(readFileSync(target, 'utf8')).toBe(B);
      expect(capturedVersions()).toEqual(expect.arrayContaining([C, A]));
    } finally {
      closeSync(writer);
    }
  });

  test('recovery retains a recreated former base before its returned observation is overtaken', async () => {
    const interruption = new Error('Interrupted between link and unlink');
    let capture: string | null = null;
    await expect(
      new Materializer({
        boundFolder: folder,
        custody,
        fsAdapter: stagingThrough({
          ...daemonFsAdapter,
          rename: async (from, to) => {
            await daemonFsAdapter.rename(from, to);
            capture = to;
          },
          publish: async (from, to) => {
            linkSync(from, to);
            throw interruption;
          },
        }),
      }).materialize(input(B, 2, A)),
    ).rejects.toBe(interruption);
    if (capture === null) throw new Error('Expected the retained original file');
    const outside = join(folder, 'outside-save.md');
    renameSync(capture, outside);
    saveFixture(outside, C);
    saveFixture(target, A);
    expect(capturedVersions()).not.toContain(A);
    const materializer = new Materializer({ boundFolder: folder, custody });
    const recovered = await materializer.recover(key);
    expect(recovered).toMatchObject({
      kind: 'recovered',
      state: 'untouched',
      file: { bytes: encoder.encode(A) },
    });
    if (recovered?.kind !== 'recovered') throw new Error('Expected accounted-file recovery');
    saveFixture(target, B);
    expect(
      await materializer.retirePublication(key, {
        publicationId: recovered.publicationId,
        versions: [recovered.base, recovered.incoming],
        destination: recovered.file,
      }),
    ).toMatchObject({ kind: 'held', local: encoder.encode(B) });
    const destination = await readPublicationFile(target);
    if (destination === null) throw new Error('Expected the later saved file');
    expect(custody.commitBase(key, recovered.seq, recovered.incoming, destination)).toBe(true);
    expect(
      await materializer.retirePublication(key, {
        publicationId: recovered.publicationId,
        versions: [recovered.base, recovered.incoming],
        destination,
      }),
    ).toBeNull();
    custody.close();
    custody = CustodyStore.open(dbPath);

    expect(custody.readPublication(key)).toBeNull();
    expect(Buffer.from(custody.readBase(key)?.baseBytes ?? []).toString('utf8')).toBe(B);
    expect(replicaSource(custody)).toBe(B);
    expect(readFileSync(target, 'utf8')).toBe(B);
    expect(capturedVersions()).toContain(A);
  });

  test('recovers the owned capture link pair after an interrupted restoration', async () => {
    const interruption = new Error('Interrupted publication restoration');
    await expect(
      new Materializer({
        boundFolder: folder,
        custody,
        fsAdapter: stagingThrough({
          ...daemonFsAdapter,
          rename: async (from, to) => {
            await daemonFsAdapter.rename(from, to);
            throw interruption;
          },
        }),
      }).materialize(input(B, 2, A)),
    ).rejects.toBe(interruption);
    await expect(
      new Materializer({
        boundFolder: folder,
        custody,
        fsAdapter: stagingThrough({
          ...daemonFsAdapter,
          publish: async (from, to) => {
            linkSync(from, to);
            throw interruption;
          },
          unlink: async () => {
            throw interruption;
          },
        }),
      }).recover(key),
    ).rejects.toBe(interruption);
    const pending = custody.readPublication(key);
    if (pending === null) throw new Error('Expected the interrupted publication to stay recorded');
    expect(pending.displacedIdentity).toBe((await readPublicationFile(target))?.fileIdentity);
    expect(lstatSync(target).nlink).toBe(2);
    custody.close();
    custody = CustodyStore.open(dbPath);
    const recovered = await new Materializer({ boundFolder: folder, custody }).recover(key);
    expect.soft(recovered).toMatchObject({ kind: 'recovered', file: { bytes: encoder.encode(A) } });
    expect.soft(lstatSync(target).nlink).toBe(1);
    expect
      .soft(existsSync(publication.publicationArtifactPath(target, pending, 'capture')))
      .toBe(false);
    if (recovered?.kind !== 'recovered') throw new Error('Expected accounted-file recovery');
    expect(recovered.file).toEqual(await readPublicationFile(target));
    expect(replicaSource(custody)).toBe(B);
  });

  test('recovery retains a version read before an owned link is removed', async () => {
    const interruption = new Error('Interrupted publication restoration');
    await expect(
      new Materializer({
        boundFolder: folder,
        custody,
        fsAdapter: stagingThrough({
          ...daemonFsAdapter,
          rename: async (from, to) => {
            await daemonFsAdapter.rename(from, to);
            throw interruption;
          },
        }),
      }).materialize(input(B, 2, A)),
    ).rejects.toBe(interruption);
    await expect(
      new Materializer({
        boundFolder: folder,
        custody,
        fsAdapter: stagingThrough({
          ...daemonFsAdapter,
          publish: async (from, to) => {
            linkSync(from, to);
            throw interruption;
          },
          unlink: async () => {
            throw interruption;
          },
        }),
      }).recover(key),
    ).rejects.toBe(interruption);
    expect(custody.readPublication(key)).toMatchObject({ phase: 'captured' });
    expect(lstatSync(target).nlink).toBe(2);
    saveFixture(target, D);
    const later = 'EEEE\n';
    let replaced = false;

    const recovered = await new Materializer({
      boundFolder: folder,
      custody,
      fsAdapter: stagingThrough({
        ...daemonFsAdapter,
        unlink: async (path, proof) => {
          expect(readFileSync(path, 'utf8')).toBe(D);
          unlinkSync(path);
          if (proof?.source === 'capture') {
            saveFixture(target, later);
            replaced = true;
          }
        },
      }),
    }).recover(key);
    expect(replaced).toBe(true);
    expect(recovered).toMatchObject({ kind: 'held', local: encoder.encode(later) });
    expect(readFileSync(target, 'utf8')).toBe(later);
    custody.close();
    custody = CustodyStore.open(dbPath);

    expect(capturedVersions()).toEqual(expect.arrayContaining([D, later]));
    expect(replicaSource(custody)).toBe(B);
  });

  test('holds changed bytes in an owned pair instead of treating identity alone as own output', async () => {
    const interruption = new Error('Interrupted between link and unlink');
    let stage = '';
    await expect(
      new Materializer({
        boundFolder: folder,
        custody,
        fsAdapter: stagingThrough({
          ...daemonFsAdapter,
          publish: async (from, to) => {
            stage = from;
            linkSync(from, to);
            throw interruption;
          },
        }),
      }).materialize(input(B, 2, A)),
    ).rejects.toBe(interruption);
    writeFileSync(target, D);
    const recovered = await new Materializer({ boundFolder: folder, custody }).recover(key);
    expect(recovered).toMatchObject({ kind: 'held', local: encoder.encode(D) });
    expect(capturedVersions()).toContain(D);
    expect(readFileSync(target, 'utf8')).toBe(D);
    expect(lstatSync(target).nlink).toBe(1);
    expect(existsSync(stage)).toBe(false);
    expect(replicaSource(custody)).toBe(B);
  });

  test('does not normalize an owned stage when a third link also aliases the destination', async () => {
    const interruption = new Error('Interrupted between link and unlink');
    let stage = '';
    await expect(
      new Materializer({
        boundFolder: folder,
        custody,
        fsAdapter: stagingThrough({
          ...daemonFsAdapter,
          publish: async (from, to) => {
            stage = from;
            linkSync(from, to);
            throw interruption;
          },
        }),
      }).materialize(input(B, 2, A)),
    ).rejects.toBe(interruption);
    const alias = join(folder, 'unrelated.md');
    linkSync(target, alias);
    await new Materializer({ boundFolder: folder, custody }).recover(key);
    expect(lstatSync(target).nlink).toBe(3);
    expect(readFileSync(stage, 'utf8')).toBe(B);
    expect(readFileSync(alias, 'utf8')).toBe(B);
    expect(custody.readPublication(key)).not.toBeNull();
  });

  test('clears ordinary publication only after its callback completes the persisted original source duty', async () => {
    const oldFile = await readPublicationFile(target);
    const destination = join(folder, 'renamed.md');
    const commit = custody.commitBase.bind(custody);
    custody.commitBase = (docKey, seq, bytes, observed) => {
      const pending = custody.readPublication(docKey);
      if (pending?.sourceRemoval === null || pending?.sourceRemoval === undefined)
        throw new Error('Expected the persisted original source duty');
      expect(pending.sourceRemoval).toEqual({
        relPath: 'note.md',
        expected: oldFile,
        completed: false,
      });
      rmSync(target);
      custody.writePublication(docKey, {
        ...pending,
        sourceRemoval: { ...pending.sourceRemoval, completed: true },
      });
      return commit(docKey, seq, bytes, observed);
    };
    const result = await new Materializer({ boundFolder: folder, custody }).materialize({
      ...input(B, 2, null),
      relPath: 'renamed.md',
      absPath: destination,
      sourceRemoval: { relPath: 'note.md', expected: oldFile },
    });
    expect(result).toMatchObject({ kind: 'settled' });
    expect(existsSync(target)).toBe(false);
    expect(readFileSync(destination, 'utf8')).toBe(B);
    expect(custody.readPublication(key)).toBeNull();
  });

  test.each(['edit', 'rename'] as const)(
    'an own %s settles when moving the candidate into place gives the page a new file identity',
    async (operation) => {
      const destination = operation === 'edit' ? target : join(folder, 'renamed.md');
      const oldFile = await readPublicationFile(target);
      const identities: { readonly moved: string; readonly landed: string }[] = [];
      const publish = daemonFsAdapter.publish;
      if (publish === undefined) throw new Error('Missing production publication seam');
      const fsAdapter = stagingThrough({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          await publish(from, to);
          if (to !== destination) return;
          const moved = await readPublicationFile(to);
          const renumbered = `${to}.renumbered`;
          writeFileSync(renumbered, readFileSync(to));
          renameSync(renumbered, to);
          const landed = await readPublicationFile(to);
          if (moved === null || landed === null) throw new Error('Expected the published page');
          identities.push({ moved: moved.fileIdentity, landed: landed.fileIdentity });
        },
      });
      if (operation === 'rename') {
        const commit = custody.commitBase.bind(custody);
        custody.commitBase = (docKey, seq, bytes, observed) => {
          const pending = custody.readPublication(docKey);
          if (pending?.sourceRemoval === null || pending?.sourceRemoval === undefined)
            throw new Error('Expected the persisted original source duty');
          rmSync(target);
          custody.writePublication(docKey, {
            ...pending,
            sourceRemoval: { ...pending.sourceRemoval, completed: true },
          });
          return commit(docKey, seq, bytes, observed);
        };
      }

      const result = await new Materializer({
        boundFolder: folder,
        custody,
        fsAdapter,
      }).materialize(
        operation === 'edit'
          ? input(B, 2, A)
          : {
              ...input(B, 2, null),
              relPath: 'renamed.md',
              absPath: destination,
              sourceRemoval: { relPath: 'note.md', expected: oldFile },
            },
      );

      expect(identities).toHaveLength(1);
      expect(identities[0]?.landed).not.toBe(identities[0]?.moved);
      expect(result).toMatchObject({ kind: 'settled' });
      expect(readFileSync(destination, 'utf8')).toBe(B);
      expect(existsSync(target)).toBe(operation === 'edit');
      expect(custody.readPublication(key)).toBeNull();
      expect(custody.readBase(key)?.seq).toBe(2);
      expect(Buffer.from(custody.readBase(key)?.baseBytes ?? []).toString('utf8')).toBe(B);
      expect(custody.readConflicts(key)).toEqual([]);
      expect(readdirSync(folder).filter((name) => name.includes('.publication-'))).toEqual([]);
    },
  );

  test('a page replaced after the success receipt is written is held as the user version', async () => {
    const persist = custody.writePublication.bind(custody);
    let replaced = false;
    custody.writePublication = (docKey, record) => {
      persist(docKey, record);
      if (replaced || record.phase !== 'published') return;
      replaced = true;
      const temporary = join(folder, 'outside.tmp.save');
      saveFixture(temporary, D);
      renameSync(temporary, target);
    };

    expect(
      await new Materializer({ boundFolder: folder, custody }).materialize(input(B, 2, A)),
    ).toMatchObject({ kind: 'held', reason: 'destination-recreated', local: encoder.encode(D) });
    expect(replaced).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe(D);
    expect(custody.readPublication(key)).toMatchObject({
      phase: 'held',
      holdReason: 'destination-recreated',
      publicationSucceeded: true,
    });
    expect(custody.readBase(key)?.seq).toBe(1);
    expect(capturedVersions()).toContain(D);
  });
});

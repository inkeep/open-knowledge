import { mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { unknownRecoveryEvidence } from '@inkeep/openknowledge-sqlite-storage/local-projection/recovery-state';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { CustodyStore } from './custody-store.ts';
import { daemonFsAdapter, Materializer } from './materializer.ts';

const key = { workspaceId: 'project', docId: 'document' };
const encoder = new TextEncoder();
const base = '# Original base\n';
const incoming = '# Published incoming\n';
let folder: string;
let path: string;
let target: string;
let custody: CustodyStore;

function input(content: string, seq: number, accounted: string | null) {
  const doc = new Y.Doc();
  try {
    doc.getText('source').insert(0, content);
    return {
      key,
      relPath: 'note.md',
      absPath: target,
      content,
      seq,
      replicaUpdate: Y.encodeStateAsUpdate(doc),
      accountedBytes: accounted === null ? null : encoder.encode(accounted),
    };
  } finally {
    doc.destroy();
  }
}

function start(operationId: string) {
  return custody.startOriginalOperation({
    ...key,
    accountId: 'account',
    bindingId: 'binding',
    operationId,
    incidentId: operationId,
    origin: operationId,
    evidence: unknownRecoveryEvidence(),
    startedAtMs: 1_000,
    deadlineAtMs: 901_000,
    maxAttempts: 6,
  }).receipt;
}

beforeEach(async () => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-original-publication-')));
  path = join(folder, 'custody.db');
  target = join(folder, 'note.md');
  custody = CustodyStore.open(path);
  const settled = await new Materializer({ boundFolder: folder, custody }).materialize(
    input(base, 1, null),
  );
  if (settled.kind !== 'settled') throw new Error('Initial fixture did not publish');
  custody.commitMapping(key, 1, {
    relPath: 'note.md',
    contentHash: null,
    fileIdentity: settled.file.fileIdentity,
  });
});

afterEach(() => {
  custody.close();
  rmSync(folder, { recursive: true, force: true });
});

test('a retired publication retains its original owner across reopen without settling a newer save', async () => {
  const original = start('published-original');
  const publish = daemonFsAdapter.publish;
  if (publish === undefined) throw new Error('Missing production publication seam');
  const materializer = new Materializer({
    boundFolder: folder,
    custody,
    fsAdapter: {
      ...daemonFsAdapter,
      publish: async (from, to) => {
        await publish(from, to);
        if (to === target) unlinkSync(target);
      },
    },
  });
  const held = await materializer.materialize(input(incoming, 2, base));
  if (held.kind !== 'held') throw new Error('Expected a published file removed by its owner');
  expect(custody.accountPublicationAbsence(key, held.publicationId)).toBe(true);
  expect(
    await materializer.retirePublication(key, {
      publicationId: held.publicationId,
      versions: [held.base, held.incoming, null],
      destination: null,
    }),
  ).toBeNull();
  custody.close();
  custody = CustodyStore.open(path);
  const retainedOwner = custody.originalOperationForPublication(key, held.publicationId);
  expect(retainedOwner).toEqual(original);
  if (retainedOwner === null) throw new Error('Published operation ownership was lost');
  custody.completeOriginalOperation(retainedOwner.operationId, 'succeeded', 2_000);
  const descendant = start('publication-recreated');
  expect(custody.originalOperationForPublication(key, held.publicationId)).toBeNull();
  expect(custody.readRecoveryOperation(descendant.operationId)?.completedAtMs).toBeNull();
  expect(() => start('unadmitted-second-save')).toThrow('cannot admit a new start');
  expect(custody.readRecoveryEpisodeById(original.incidentId)).toMatchObject({
    attempts: 1,
    lifecycle: 'completed',
  });
  expect(custody.readRecoveryEpisode(key)).toMatchObject({ attempts: 1, lifecycle: 'running' });
  expect(custody.hasPublicationAbsence(key)).toBe(true);
  const observer = new DatabaseSync(path, { readOnly: true });
  try {
    expect(
      observer
        .prepare('SELECT reason FROM recovery_version WHERE bytes = ?')
        .all(encoder.encode(incoming)),
    ).toEqual([]);
  } finally {
    observer.close();
  }
});

test('a failed publication ownership capture rolls back its receipt before any filesystem publication', async () => {
  const original = start('capture-fails');
  const fault = new DatabaseSync(path);
  try {
    fault.exec(
      "CREATE TRIGGER refuse_publication_capture BEFORE INSERT ON recovery_version WHEN NEW.reason LIKE 'original-publication:%' BEGIN SELECT RAISE(ABORT, 'capture unavailable'); END",
    );
    const materializer = new Materializer({ boundFolder: folder, custody });
    await expect(materializer.materialize(input(incoming, 2, base))).rejects.toThrow(
      'capture unavailable',
    );
    expect(custody.readPublication(key)).toBeNull();
    expect(readFileSync(target, 'utf8')).toBe(base);
    expect(custody.readRecoveryOperation(original.operationId)).toEqual(original);
    expect(custody.readRecoveryEpisode(key)?.attempts).toBe(1);
  } finally {
    fault.close();
  }
});

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { contentHash } from './content-hash.ts';
import { CustodyStore } from './custody-store.ts';
import { type DeleteServerClient, DeleteSync, resolveDeleteVsEdit } from './delete-sync.ts';
import { type DocReadFs, nodeDocReadFs } from './doc-target.ts';
import { FolderSyncSnapshotBusyError } from './failure-classes.ts';
import type { ConditionalDeleteOutcome } from './folder-sync/document-operations.ts';
import type { ItemRef } from './folder-sync/manifest.ts';
import { createDaemonLogger } from './logger.ts';
import { NoticeRecorder } from './notices.ts';
import { Trash } from './trash.ts';

const encoder = new TextEncoder();

interface CloudPage {
  readonly itemId: string;
  readonly version: number;
  readonly text: string;
}

const STALE_REFUSAL_FUSE = 20;

function conditionalCloud(initial: Record<string, CloudPage>) {
  const pages = new Map(Object.entries(initial));
  const deletedItems: string[] = [];
  const snapshotsOf: string[] = [];
  let busySnapshots = 0;
  let onExecute: (() => void) | null = null;
  let refuseEvery = false;
  let refusedSends = 0;
  const client: DeleteServerClient = {
    conditionalDelete: async (
      relPath,
      accept,
      _permit,
      target,
    ): Promise<ConditionalDeleteOutcome> => {
      if (busySnapshots > 0) {
        busySnapshots -= 1;
        throw new FolderSyncSnapshotBusyError(relPath);
      }
      const decided = pages.get(relPath);
      if (decided === undefined) return { kind: 'absent' };
      snapshotsOf.push(decided.itemId);
      const item: ItemRef = { kind: 'document', itemId: decided.itemId };
      if (target !== undefined && decided.itemId !== target.itemId)
        return { kind: 'stale', reason: 'identity_changed', item: target, cloudText: decided.text };
      if (!accept(decided.text)) return { kind: 'kept', cloudText: decided.text };
      if (refuseEvery) {
        refusedSends += 1;
        if (refusedSends > STALE_REFUSAL_FUSE)
          throw new Error(`the delete was sent ${refusedSends} times against one refusal`);
        return { kind: 'stale', reason: 'stale_version', item, cloudText: decided.text };
      }
      const execute = onExecute;
      onExecute = null;
      execute?.();
      const current = pages.get(relPath);
      if (current?.itemId === decided.itemId && current.version === decided.version) {
        pages.delete(relPath);
        deletedItems.push(decided.itemId);
        return { kind: 'deleted' };
      }
      return {
        kind: 'stale',
        reason: 'stale_version',
        item,
        cloudText: current === undefined ? null : current.text,
      };
    },
  };
  return {
    client,
    pages,
    deletedItems,
    snapshotsOf,
    duringNextExecute(change: () => void) {
      onExecute = change;
    },
    answerBusy(count: number) {
      busySnapshots = count;
    },
    refuseEveryDeleteAsStale() {
      refuseEvery = true;
    },
    refusedSends: () => refusedSends,
  };
}

describe('resolveDeleteVsEdit', () => {
  test('an unchanged other side propagates the delete', () => {
    expect(resolveDeleteVsEdit('body', 'body')).toEqual({ kind: 'propagate' });
  });

  test('any divergence on the other side keeps the edit', () => {
    expect(resolveDeleteVsEdit('body', 'body!')).toEqual({ kind: 'keep' });
  });
});

describe('DeleteSync', () => {
  let folder: string;
  let dbDir: string;
  let stateDir: string;
  let trashDir: string;
  let custody: CustodyStore;

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-delete-')));
    dbDir = mkdtempSync(join(tmpdir(), 'ok-daemon-delete-db-'));
    stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-delete-state-')));
    trashDir = join(stateDir, 'trash');
    custody = CustodyStore.open(join(dbDir, 'custody.db'));
  });

  afterEach(() => {
    custody.close();
    for (const dir of [folder, dbDir, stateDir]) rmSync(dir, { recursive: true, force: true });
  });

  function makeSync(server: DeleteServerClient, docReadFs?: DocReadFs): DeleteSync {
    return new DeleteSync({
      workspaceId: 'ws-1',
      boundFolder: folder,
      custody,
      server,
      trash: new Trash({ boundFolder: folder, trashDir }),
      notices: new NoticeRecorder(custody, createDaemonLogger('unit', { level: 'silent' })),
      ...(docReadFs === undefined ? {} : { docReadFs }),
    });
  }

  function growingAfterStat(statSize: number): { fs: DocReadFs; bytesRead: () => number } {
    let bytesRead = 0;
    const fs: DocReadFs = {
      ...nodeDocReadFs,
      open: async (path, flags) => {
        const handle = await nodeDocReadFs.open(path, flags);
        return new Proxy(handle, {
          get(target, property) {
            if (property === 'stat') {
              return async (...args: Parameters<FileHandle['stat']>) =>
                Object.assign(await target.stat(...args), { size: statSize });
            }
            if (property === 'readFile') {
              return async (...args: Parameters<FileHandle['readFile']>) => {
                const read = await target.readFile(...args);
                bytesRead += Buffer.byteLength(read);
                return read;
              };
            }
            if (property === 'read') {
              return async (...args: Parameters<FileHandle['read']>) => {
                const read = await (
                  target.read as (...a: unknown[]) => ReturnType<FileHandle['read']>
                )(...args);
                bytesRead += read.bytesRead;
                return read;
              };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      },
    };
    return { fs, bytesRead: () => bytesRead };
  }

  function seed(docId: string, relPath: string, content: string, seq = 1): void {
    custody.commit({
      key: { workspaceId: 'ws-1', docId },
      seq,
      replicaUpdate: encoder.encode(`replica:${content}`),
      baseBytes: encoder.encode(content),
      mapping: { relPath, contentHash: contentHash(content), size: content.length, mtimeMs: 1 },
    });
  }

  test('a local delete propagates when the server side is unchanged since base', async () => {
    seed('note', 'note.md', 'body');
    const cloud = conditionalCloud({
      'note.md': { itemId: 'item-note', version: 1, text: 'body' },
    });
    const outcome = await makeSync(cloud.client).resolveLocalDelete(
      { docId: 'note', relPath: 'note.md' },
      2,
    );

    expect(outcome).toEqual({ kind: 'propagated' });
    expect(cloud.deletedItems).toEqual(['item-note']);
    expect(custody.findMappingByPath('ws-1', 'note.md')).toBeNull();
    expect(custody.findTombstoneByHash('ws-1', contentHash('body'))?.docId).toBe('note');
  });

  test.each(['local', 'remote'])(
    'an automatic %s delete keeps an unresolved captured version',
    async (direction) => {
      const key = { workspaceId: 'ws-1', docId: 'note' };
      seed('note', 'note.md', 'body');
      if (direction === 'remote') writeFileSync(join(folder, 'note.md'), 'body');
      custody.recordConflict(
        key,
        { reason: 'block-conflict', base: 'body', ours: 'captured save', theirs: 'body' },
        2,
      );
      const before = custody.readConflicts(key);
      const cloud = conditionalCloud({
        'note.md': { itemId: 'item-note', version: 1, text: 'body' },
      });
      const sync = makeSync(cloud.client);
      const outcome =
        direction === 'local'
          ? await sync.resolveLocalDelete({ docId: 'note', relPath: 'note.md' }, 3)
          : await sync.applyRemoteDelete({ key, relPath: 'note.md', seq: 3 });
      expect(outcome.kind).toBe('skipped');
      expect(cloud.deletedItems).toEqual([]);
      expect(custody.readConflicts(key)).toEqual(before);
      expect(custody.readMapping(key)).not.toBeNull();
      if (direction === 'remote')
        expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('body');
    },
  );

  test('a local delete of a file starting with a byte order mark propagates when the server side is unchanged', async () => {
    const body = '\uFEFF# Note\r\n\r\nbody\r\n';
    seed('note', 'note.md', body);
    const cloud = conditionalCloud({ 'note.md': { itemId: 'item-note', version: 1, text: body } });
    const outcome = await makeSync(cloud.client).resolveLocalDelete(
      { docId: 'note', relPath: 'note.md' },
      2,
    );

    expect(outcome).toEqual({ kind: 'propagated' });
    expect(cloud.deletedItems).toEqual(['item-note']);
    expect(custody.findTombstoneByHash('ws-1', contentHash(body))?.docId).toBe('note');
  });

  test('an automatic local delete does not remove the cloud before noticing publication custody', async () => {
    const key = { workspaceId: 'ws-1', docId: 'note' };
    seed('note', 'note.md', 'body');
    const publication = {
      version: 2 as const,
      id: randomUUID(),
      seq: 2,
      relPath: 'note.md',
      accountedBytes: encoder.encode('body'),
      incomingBytes: encoder.encode('peer version'),
      displacedBytes: null,
      localBytes: null,
      stagedIdentity: null,
      publicationSucceeded: false,
      acknowledgedDestination: null,
      displacedIdentity: null,
      sourceRemoval: null,
      phase: 'prepared' as const,
      holdReason: null,
    };
    custody.writePublication(key, publication);
    const cloud = conditionalCloud({
      'note.md': { itemId: 'item-note', version: 1, text: 'body' },
    });
    await expect(
      makeSync(cloud.client).resolveLocalDelete({ docId: 'note', relPath: 'note.md' }, 3),
    ).resolves.toMatchObject({ kind: 'skipped' });
    expect(cloud.deletedItems).toEqual([]);
    expect(custody.readPublication(key)).toEqual(publication);
    expect(custody.readMapping(key)).not.toBeNull();
  });

  test('a local delete loses to a racing server edit: the doc survives and a notice is recorded', async () => {
    seed('note', 'note.md', 'body');
    const cloud = conditionalCloud({
      'note.md': { itemId: 'item-note', version: 2, text: 'body plus a server edit' },
    });
    const outcome = await makeSync(cloud.client).resolveLocalDelete(
      { docId: 'note', relPath: 'note.md' },
      2,
    );

    expect(outcome.kind).toBe('kept');
    expect(cloud.deletedItems).toEqual([]);
    expect(custody.findMappingByPath('ws-1', 'note.md')?.docId).toBe('note');
    const notices = custody.readNotices('ws-1');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      actor: 'file-system',
      doc: 'note.md',
      reason: 'delete-lost-to-edit',
    });
  });

  test('a local delete is skipped by the identity fence when the path rebound to another doc', async () => {
    seed('note', 'note.md', 'body');
    custody.commitMapping({ workspaceId: 'ws-1', docId: 'other' }, 5, {
      relPath: 'note.md',
      contentHash: 'x',
    });
    const cloud = conditionalCloud({
      'note.md': { itemId: 'item-note', version: 1, text: 'body' },
    });
    const outcome = await makeSync(cloud.client).resolveLocalDelete(
      { docId: 'note', relPath: 'note.md' },
      6,
    );

    expect(outcome).toEqual({ kind: 'skipped', reason: 'identity-fence' });
    expect(cloud.deletedItems).toEqual([]);
  });

  test('a local delete is sent again once when the cloud page took a new version with the same text while it was sent', async () => {
    const text = '# Touched\n\nSaved again with the same text.\n';
    seed('touched', 'touched.md', text);
    const cloud = conditionalCloud({ 'touched.md': { itemId: 'item-touched', version: 1, text } });
    cloud.duringNextExecute(() => {
      cloud.pages.set('touched.md', { itemId: 'item-touched', version: 2, text });
    });

    const outcome = await makeSync(cloud.client).resolveLocalDelete(
      { docId: 'touched', relPath: 'touched.md' },
      2,
    );

    expect(outcome).toEqual({ kind: 'propagated' });
    expect(cloud.deletedItems).toEqual(['item-touched']);
  });

  test('a local delete the cloud refuses as stale on every send while its text stays unchanged ends after one fresh read, keeping the page on both sides for a later retry', async () => {
    const key = { workspaceId: 'ws-1', docId: 'note' };
    seed('note', 'note.md', 'body');
    const cloud = conditionalCloud({
      'note.md': { itemId: 'item-note', version: 1, text: 'body' },
    });
    cloud.refuseEveryDeleteAsStale();

    const settled = await makeSync(cloud.client)
      .resolveLocalDelete({ docId: 'note', relPath: 'note.md' }, 2)
      .then(
        (outcome) => ({ kind: 'resolved', outcome }),
        (error: unknown) => ({ kind: 'rejected', error }),
      );

    expect(cloud.refusedSends()).toBe(2);
    expect(settled.kind).toBe('rejected');
    expect(cloud.pages.get('note.md')?.itemId).toBe('item-note');
    expect(cloud.deletedItems).toEqual([]);
    expect(custody.readMapping(key)?.relPath).toBe('note.md');
    expect(custody.findTombstoneByHash('ws-1', contentHash('body'))).toBeNull();
    expect(custody.readNotices('ws-1')).toEqual([]);
  });

  test('a replayed local delete leaves alone a same-text page a collaborator put at the path after the first attempt was refused and its retry found the cloud busy', async () => {
    const text = '# Swapped\n\nMoved away and copied back with the same text.\n';
    seed('swapped', 'swapped.md', text);
    const cloud = conditionalCloud({ 'swapped.md': { itemId: 'item-original', version: 1, text } });
    cloud.duringNextExecute(() => {
      cloud.pages.set('swapped.md', { itemId: 'item-original', version: 2, text });
      cloud.answerBusy(1);
    });
    const sync = makeSync(cloud.client);

    await expect(
      sync.resolveLocalDelete({ docId: 'swapped', relPath: 'swapped.md' }, 2),
    ).rejects.toBeInstanceOf(FolderSyncSnapshotBusyError);
    expect(cloud.snapshotsOf).toEqual(['item-original']);
    expect(cloud.deletedItems).toEqual([]);

    const original = cloud.pages.get('swapped.md');
    if (original === undefined) throw new Error('setup: the original page left the cloud');
    cloud.pages.set('moved.md', original);
    cloud.pages.set('swapped.md', { itemId: 'item-copy', version: 1, text });

    const replay = await sync.resolveLocalDelete({ docId: 'swapped', relPath: 'swapped.md' }, 3);

    expect(cloud.snapshotsOf).toEqual(['item-original', 'item-copy']);
    expect({
      replay: replay.kind === 'propagated' ? 'propagated' : 'not propagated',
      deletedItems: cloud.deletedItems,
      atPath: cloud.pages.get('swapped.md')?.itemId,
    }).toEqual({ replay: 'not propagated', deletedItems: [], atPath: 'item-copy' });
  });

  test('a page re-created under the same doc after its replayed delete went through is deleted by its own later local delete', async () => {
    const text = '# Notes\n\nDeleted after a busy retry.\n';
    seed('notes', 'notes.md', text);
    const cloud = conditionalCloud({ 'notes.md': { itemId: 'item-first', version: 1, text } });
    cloud.duringNextExecute(() => {
      cloud.pages.set('notes.md', { itemId: 'item-first', version: 2, text });
      cloud.answerBusy(1);
    });
    const sync = makeSync(cloud.client);

    await expect(
      sync.resolveLocalDelete({ docId: 'notes', relPath: 'notes.md' }, 2),
    ).rejects.toBeInstanceOf(FolderSyncSnapshotBusyError);
    const replay = await sync.resolveLocalDelete({ docId: 'notes', relPath: 'notes.md' }, 3);
    expect(replay.kind).toBe('propagated');
    expect(cloud.deletedItems).toEqual(['item-first']);

    const recreated = '# Notes\n\nWritten again from scratch.\n';
    seed('notes', 'notes.md', recreated);
    cloud.pages.set('notes.md', { itemId: 'item-second', version: 1, text: recreated });

    const later = await sync.resolveLocalDelete({ docId: 'notes', relPath: 'notes.md' }, 2);

    expect(later.kind).toBe('propagated');
    expect(cloud.deletedItems).toEqual(['item-first', 'item-second']);
  });

  test('a page that came back with a new base after its delete found the cloud busy is deleted by a later local delete against the page it is now bound to', async () => {
    const text = '# Draft\n\nDeleted, then brought back and changed.\n';
    seed('draft', 'draft.md', text);
    const cloud = conditionalCloud({ 'draft.md': { itemId: 'item-first', version: 1, text } });
    cloud.duringNextExecute(() => {
      cloud.pages.set('draft.md', { itemId: 'item-first', version: 2, text });
      cloud.answerBusy(1);
    });
    const sync = makeSync(cloud.client);

    await expect(
      sync.resolveLocalDelete({ docId: 'draft', relPath: 'draft.md' }, 2),
    ).rejects.toBeInstanceOf(FolderSyncSnapshotBusyError);
    expect(cloud.deletedItems).toEqual([]);

    const first = cloud.pages.get('draft.md');
    if (first === undefined) throw new Error('setup: the first page left the cloud');
    cloud.pages.set('elsewhere.md', first);
    const restored = '# Draft\n\nBrought back with new text.\n';
    cloud.pages.set('draft.md', { itemId: 'item-second', version: 1, text: restored });
    seed('draft', 'draft.md', restored, 3);

    const later = await sync.resolveLocalDelete({ docId: 'draft', relPath: 'draft.md' }, 4);

    expect(later.kind).toBe('propagated');
    expect(cloud.deletedItems).toEqual(['item-second']);
    expect(cloud.pages.get('elsewhere.md')?.itemId).toBe('item-first');
  });

  test('a remote delete reads no more of a file that grew after its size was taken than the stored base and one byte', async () => {
    seed('note', 'note.md', 'body');
    writeFileSync(join(folder, 'note.md'), `body${'a'.repeat(1024 * 1024)}`);
    const growing = growingAfterStat('body'.length);

    const outcome = await makeSync(conditionalCloud({}).client, growing.fs).applyRemoteDelete({
      key: { workspaceId: 'ws-1', docId: 'note' },
      relPath: 'note.md',
      seq: 3,
    });

    expect(outcome).toEqual({ kind: 'kept', reason: 'delete-lost-to-edit' });
    expect(growing.bytesRead()).toBeLessThanOrEqual('body'.length + 1);
    expect(existsSync(join(folder, 'note.md'))).toBe(true);
  });

  function swappingBeforeOpen(swap: () => void): DocReadFs {
    let swapped = false;
    return {
      ...nodeDocReadFs,
      open: async (path, flags) => {
        if (!swapped) {
          swapped = true;
          swap();
        }
        return nodeDocReadFs.open(path, flags);
      },
    };
  }

  test.skipIf(process.platform === 'win32')(
    'a remote delete whose file became a FIFO after it was checked is refused without blocking and leaves it in place',
    async () => {
      seed('note', 'note.md', 'body');
      writeFileSync(join(folder, 'note.md'), 'body');
      execFileSync('mkfifo', [join(folder, 'pipe')]);
      const fs = swappingBeforeOpen(() =>
        renameSync(join(folder, 'pipe'), join(folder, 'note.md')),
      );

      try {
        const outcome = await Promise.race([
          makeSync(conditionalCloud({}).client, fs)
            .applyRemoteDelete({
              key: { workspaceId: 'ws-1', docId: 'note' },
              relPath: 'note.md',
              seq: 3,
            })
            .catch((error: unknown) => error),
          new Promise<'blocked'>((settle) => setTimeout(() => settle('blocked'), 1_500)),
        ]);
        expect(outcome).toMatchObject({ kind: 'not-regular-file' });
        expect(statSync(join(folder, 'note.md')).isFIFO()).toBe(true);
        expect(custody.findMappingByPath('ws-1', 'note.md')).not.toBeNull();
      } finally {
        try {
          closeSync(openSync(join(folder, 'note.md'), constants.O_RDWR | constants.O_NONBLOCK));
        } catch {}
      }
    },
    5_000,
  );

  test.skipIf(process.platform === 'win32')(
    'a remote delete whose file became a link after it was checked is refused and follows no link',
    async () => {
      const outside = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-delete-outside-')));
      onTestFinished(() => rmSync(outside, { recursive: true, force: true }));
      writeFileSync(join(outside, 'kept.md'), 'body');
      seed('note', 'note.md', 'body');
      writeFileSync(join(folder, 'note.md'), 'body');
      const fs = swappingBeforeOpen(() => {
        rmSync(join(folder, 'note.md'));
        symlinkSync(join(outside, 'kept.md'), join(folder, 'note.md'));
      });

      const outcome = await makeSync(conditionalCloud({}).client, fs)
        .applyRemoteDelete({
          key: { workspaceId: 'ws-1', docId: 'note' },
          relPath: 'note.md',
          seq: 3,
        })
        .catch((error: unknown) => error);

      expect(outcome).toMatchObject({ kind: 'not-regular-file' });
      expect(readlinkSync(join(folder, 'note.md'))).toBe(join(outside, 'kept.md'));
      expect(readFileSync(join(outside, 'kept.md'), 'utf8')).toBe('body');
      expect(custody.findMappingByPath('ws-1', 'note.md')).not.toBeNull();
    },
  );

  test('a remote delete with an unchanged local side trashes the file rather than unlinking it', async () => {
    seed('note', 'note.md', 'body');
    writeFileSync(join(folder, 'note.md'), 'body');

    const outcome = await makeSync(conditionalCloud({}).client).applyRemoteDelete({
      key: { workspaceId: 'ws-1', docId: 'note' },
      relPath: 'note.md',
      seq: 3,
    });

    expect(outcome.kind).toBe('propagated');
    if (outcome.kind !== 'propagated') throw new Error('expected propagated');
    expect(existsSync(join(folder, 'note.md'))).toBe(false);
    const { trashedPath } = outcome;
    expect(trashedPath).not.toBeNull();
    if (trashedPath === null) throw new Error('expected a recovered path');
    expect(readFileSync(trashedPath, 'utf8')).toBe('body');
    expect(trashedPath.startsWith(trashDir)).toBe(true);
    expect(custody.findMappingByPath('ws-1', 'note.md')).toBeNull();
  });

  test('a remote delete of an unedited file starting with a byte order mark trashes it', async () => {
    const body = '\uFEFFname,qty\r\napples,1\r\n';
    seed('stock', 'stock.md', body);
    writeFileSync(join(folder, 'stock.md'), body);

    const outcome = await makeSync(conditionalCloud({}).client).applyRemoteDelete({
      key: { workspaceId: 'ws-1', docId: 'stock' },
      relPath: 'stock.md',
      seq: 3,
    });

    expect(outcome.kind).toBe('propagated');
    expect(existsSync(join(folder, 'stock.md'))).toBe(false);
    expect(custody.findMappingByPath('ws-1', 'stock.md')).toBeNull();
  });

  test('a remote delete preserves a document with unfinished publication custody', async () => {
    const key = { workspaceId: 'ws-1', docId: 'note' };
    seed('note', 'note.md', 'body');
    writeFileSync(join(folder, 'note.md'), 'body');
    const publication = {
      version: 2 as const,
      id: randomUUID(),
      seq: 2,
      relPath: 'note.md',
      accountedBytes: encoder.encode('body'),
      incomingBytes: encoder.encode('peer version'),
      displacedBytes: null,
      localBytes: null,
      stagedIdentity: null,
      publicationSucceeded: false,
      acknowledgedDestination: null,
      displacedIdentity: null,
      sourceRemoval: null,
      phase: 'prepared' as const,
      holdReason: null,
    };
    custody.writePublication(key, publication);

    const outcome = await makeSync(conditionalCloud({}).client).applyRemoteDelete({
      key,
      relPath: 'note.md',
      seq: 3,
    });

    expect(outcome.kind).toBe('skipped');
    expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('body');
    expect(custody.readPublication(key)).toEqual(publication);
    expect(custody.readBase(key)?.seq).toBe(1);
    expect(custody.findMappingByPath('ws-1', 'note.md')?.docId).toBe('note');
    expect(existsSync(trashDir)).toBe(false);
  });

  test('a remote delete loses to a local edit: the file stays and a notice is recorded', async () => {
    seed('note', 'note.md', 'body');
    writeFileSync(join(folder, 'note.md'), 'body edited locally');

    const outcome = await makeSync(conditionalCloud({}).client).applyRemoteDelete({
      key: { workspaceId: 'ws-1', docId: 'note' },
      relPath: 'note.md',
      seq: 3,
    });

    expect(outcome.kind).toBe('kept');
    expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('body edited locally');
    expect(custody.findMappingByPath('ws-1', 'note.md')?.docId).toBe('note');
    const notices = custody.readNotices('ws-1');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      actor: 'openknowledge-service',
      doc: 'note.md',
      reason: 'delete-lost-to-edit',
    });
  });

  test('a remote delete whose path leaves the folder is refused, with no tombstone', async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-delete-outside-')));
    writeFileSync(join(outside, 'precious.md'), 'USER FILE OUTSIDE THE FOLDER');
    symlinkSync(outside, join(folder, 'vault'));
    seed('vault/precious', 'vault/precious.md', 'USER FILE OUTSIDE THE FOLDER');

    const outcome = await makeSync(conditionalCloud({}).client).applyRemoteDelete({
      key: { workspaceId: 'ws-1', docId: 'vault/precious' },
      relPath: 'vault/precious.md',
      seq: 3,
    });

    try {
      expect(outcome).toEqual({ kind: 'skipped', reason: 'write-target-refused' });
      expect(readFileSync(join(outside, 'precious.md'), 'utf8')).toBe(
        'USER FILE OUTSIDE THE FOLDER',
      );
      expect(existsSync(trashDir)).toBe(false);
      expect(custody.findMappingByPath('ws-1', 'vault/precious.md')?.docId).toBe('vault/precious');
      const notices = custody.readNotices('ws-1');
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({
        actor: 'openknowledge-service',
        doc: 'vault/precious.md',
        reason: 'write-target-refused',
      });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('a remote delete of an unresolvable path is refused rather than throwing', async () => {
    mkdirSync(join(folder, 'sub'), { recursive: true });
    const loop = join(folder, 'sub', 'loop.md');
    symlinkSync(loop, loop);
    seed('sub/loop', 'sub/loop.md', 'body');

    const outcome = await makeSync(conditionalCloud({}).client).applyRemoteDelete({
      key: { workspaceId: 'ws-1', docId: 'sub/loop' },
      relPath: 'sub/loop.md',
      seq: 3,
    });

    expect(outcome).toEqual({ kind: 'skipped', reason: 'write-target-refused' });
    expect(existsSync(trashDir)).toBe(false);
  });

  test('a remote delete is skipped by the identity fence when the path no longer carries the docId', async () => {
    seed('note', 'note.md', 'body');
    writeFileSync(join(folder, 'note.md'), 'body');
    custody.commitMapping({ workspaceId: 'ws-1', docId: 'note' }, 5, {
      relPath: 'renamed.md',
      contentHash: contentHash('body'),
    });

    const outcome = await makeSync(conditionalCloud({}).client).applyRemoteDelete({
      key: { workspaceId: 'ws-1', docId: 'note' },
      relPath: 'note.md',
      seq: 6,
    });

    expect(outcome).toEqual({ kind: 'skipped', reason: 'identity-fence' });
    expect(existsSync(join(folder, 'note.md'))).toBe(true);
  });

  test('a remote delete whose file is already gone settles custody and recovers nothing', async () => {
    seed('note', 'note.md', 'body');

    const outcome = await makeSync(conditionalCloud({}).client).applyRemoteDelete({
      key: { workspaceId: 'ws-1', docId: 'note' },
      relPath: 'note.md',
      seq: 3,
    });

    expect(outcome).toEqual({ kind: 'propagated', trashedPath: null });
    expect(custody.findMappingByPath('ws-1', 'note.md')).toBeNull();
  });
});

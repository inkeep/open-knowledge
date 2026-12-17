import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { carriedHoldDetail } from '@inkeep/openknowledge-core/desktop-bridge';
import { statMtimeMs } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { probeCaseInsensitiveTmp } from './case-insensitive-tmp.test-helper.ts';
import { contentHash } from './content-hash.ts';
import { fixtureSql, writeCustody } from './custody-fixtures.test-helper.ts';
import { CustodyStore } from './custody-store.ts';
import { changeAfterBirth } from './file-birth.test-helper.ts';
import { fileIdOf } from './file-id.ts';
import { FolderLock, FolderLockedError } from './folder-lock.ts';
import { readLocalOnlyFiles } from './local-only-files.ts';
import {
  IMPORT_STAMP_FILE,
  type ImportedAssetSeed,
  type ImportedDocumentSeed,
  parseImportStamp,
  readImportStamp,
  seedImportedBinding,
} from './seed-imported-binding.ts';

const WORKSPACE = 'ws-imported';
const ATTEMPT = 'attempt-1';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function replicaOf(text: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getText('source').insert(0, text);
  const update = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return update;
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const CASE_INSENSITIVE_TMP = probeCaseInsensitiveTmp();

describe('seedImportedBinding', () => {
  let folder: string;
  let stateDir: string;

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-seed-folder-')));
    stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-seed-state-')));
  });

  afterEach(() => {
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  function writeLocal(relPath: string, body: string | Uint8Array): void {
    mkdirSync(dirname(join(folder, relPath)), { recursive: true });
    writeFileSync(join(folder, relPath), body);
  }

  function snapshotDoc(relPath: string, body: string): ImportedDocumentSeed {
    return {
      relPath,
      documentPath: relPath,
      replicaUpdate: replicaOf(body),
      baseBytes: encoder.encode(body),
    };
  }

  function withCustody<T>(read: (custody: CustodyStore) => T): T {
    const custody = CustodyStore.open(join(stateDir, 'custody.db'));
    try {
      return read(custody);
    } finally {
      custody.close();
    }
  }

  async function seed(
    documents: readonly ImportedDocumentSeed[],
    assets: readonly ImportedAssetSeed[] = [],
  ) {
    return seedImportedBinding({
      stateDir,
      workspaceId: WORKSPACE,
      folder,
      attemptId: ATTEMPT,
      documents,
      assets,
      now: () => Date.UTC(2026, 9, 1, 12),
    });
  }

  test('an unchanged document gets its replica, its snapshot as base and a mapping that matches disk', async () => {
    const body = '# Notes\n\nfrom the snapshot\n';
    writeLocal('team/notes.md', body);
    await changeAfterBirth(join(folder, 'team/notes.md'));
    const stat = statSync(join(folder, 'team/notes.md'));
    const { birthtimeNs, ino } = statSync(join(folder, 'team/notes.md'), { bigint: true });
    const doc = snapshotDoc('team/notes.md', body);

    const result = await seed([doc]);

    expect(result.documents).toEqual({
      seeded: ['team/notes.md'],
      changedSinceSnapshot: [],
      skipped: [],
      held: [],
    });
    withCustody((custody) => {
      const key = { workspaceId: WORKSPACE, docId: 'team/notes.md' };
      expect(custody.readReplica(key)?.updateBytes).toEqual(doc.replicaUpdate);
      expect(decoder.decode(custody.readBase(key)?.baseBytes)).toBe(body);
      expect(custody.readMapping(key)).toEqual({
        relPath: 'team/notes.md',
        inode: `${ino}`,
        fileBirth: String(birthtimeNs),
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        contentHash: contentHash(body),
      });
      expect(custody.findMappingByPath(WORKSPACE, 'team/notes.md')?.docId).toBe('team/notes.md');
    });
  });

  test('a document edited after the snapshot keeps the snapshot as its base and hash, and drops the stale size and time', async () => {
    const snapshot = '# Plan\n\nsnapshot\n';
    writeLocal('plan.mdx', '# Plan\n\nedited while converting\n');
    await changeAfterBirth(join(folder, 'plan.mdx'));
    const { birthtimeNs, ino } = statSync(join(folder, 'plan.mdx'), { bigint: true });

    const result = await seed([snapshotDoc('plan.mdx', snapshot)]);

    expect(result.documents.changedSinceSnapshot).toEqual(['plan.mdx']);
    withCustody((custody) => {
      const key = { workspaceId: WORKSPACE, docId: 'plan.mdx' };
      expect(decoder.decode(custody.readBase(key)?.baseBytes)).toBe(snapshot);
      expect(custody.readMapping(key)).toEqual({
        relPath: 'plan.mdx',
        inode: `${ino}`,
        fileBirth: String(birthtimeNs),
        size: null,
        mtimeMs: null,
        contentHash: contentHash(snapshot),
      });
    });
  });

  test('a document whose file is gone is skipped and reported, with nothing written for it', async () => {
    writeLocal('kept.md', 'kept\n');

    const result = await seed([snapshotDoc('kept.md', 'kept\n'), snapshotDoc('gone.md', 'gone\n')]);

    expect(result.documents.seeded).toEqual(['kept.md']);
    expect(result.documents.skipped).toEqual([{ relPath: 'gone.md', reason: 'absent' }]);
    expect(result.stamp.documents).toBe(1);
    withCustody((custody) => {
      const key = { workspaceId: WORKSPACE, docId: 'gone.md' };
      expect(custody.readBase(key)).toBeNull();
      expect(custody.readReplica(key)).toBeNull();
      expect(custody.readMapping(key)).toBeNull();
    });
  });

  test('documents the daemon could not map one to one are skipped with a reason', async () => {
    writeLocal('a.md', 'a\n');
    writeLocal('a.mdx', 'a mdx\n');
    writeLocal('notes.bin', 'plain\n');
    writeLocal('config.yaml', 'a: 1\n');
    writeLocal('b.md', 'b\n');
    writeLocal('outside-target.md', 'outside\n');
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'ok-seed-elsewhere-')));
    writeFileSync(join(elsewhere, 'secret.md'), 'secret\n');
    symlinkSync(join(elsewhere, 'secret.md'), join(folder, 'link.md'));
    try {
      const result = await seed([
        snapshotDoc('a.md', 'a\n'),
        snapshotDoc('a.mdx', 'a mdx\n'),
        { ...snapshotDoc('notes.bin', 'plain\n'), documentPath: 'notes' },
        snapshotDoc('config.yaml', 'a: 1\n'),
        { ...snapshotDoc('b.md', 'b\n'), documentPath: 'B' },
        snapshotDoc('link.md', 'secret\n'),
      ]);
      expect(result.documents.seeded).toEqual(['a.md', 'a.mdx', 'config.yaml']);
      expect(result.documents.skipped).toEqual([
        { relPath: 'notes.bin', reason: 'not-a-document' },
        { relPath: 'b.md', reason: 'name-mismatch' },
        { relPath: 'link.md', reason: 'refused' },
      ]);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  test.skipIf(!CASE_INSENSITIVE_TMP)(
    'a document whose disk spelling differs only in case is skipped rather than mapped under the wrong name',
    async () => {
      writeLocal('Readme.md', 'readme\n');
      const result = await seed([snapshotDoc('README.md', 'readme\n')]);
      expect(result.documents.skipped).toEqual([
        { relPath: 'README.md', reason: 'spelling-mismatch' },
      ]);
    },
  );

  test('an unchanged asset settles with its disk stat; an edited one settles with a stat no file has', async () => {
    const logo = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
    const photoSnapshot = new Uint8Array([255, 216, 255, 1]);
    const photoEdited = new Uint8Array([255, 216, 255, 2, 2]);
    writeLocal('img/logo.png', logo);
    writeLocal('photo.jpg', photoEdited);
    const logoStat = statSync(join(folder, 'img/logo.png'), { bigint: true });
    const photoStat = statSync(join(folder, 'photo.jpg'), { bigint: true });
    const logoId = 'opaque-logo-id';
    const photoId = '22222222-2222-4222-8222-222222222222';

    const result = await seed(
      [],
      [
        { relPath: 'img/logo.png', assetId: logoId, sha256: sha256(logo), byteLength: logo.length },
        {
          relPath: 'photo.jpg',
          assetId: photoId,
          sha256: sha256(photoSnapshot),
          byteLength: photoSnapshot.length,
        },
      ],
    );

    expect(result.assets).toEqual({
      seeded: ['img/logo.png', 'photo.jpg'],
      changedSinceSnapshot: ['photo.jpg'],
      skipped: [],
      held: [],
    });
    expect(result.stamp.assets).toBe(2);
    withCustody((custody) => {
      expect(custody.assets.byAssetId(WORKSPACE, logoId as never)).toMatchObject({
        relPath: 'img/logo.png',
        sha256: sha256(logo),
        byteLength: logo.length,
        hints: {
          ino: fileIdOf(logoStat),
          size: Number(logoStat.size),
          mtimeMs: statMtimeMs(logoStat),
        },
      });
      expect(custody.assets.byAssetId(WORKSPACE, photoId as never)).toMatchObject({
        relPath: 'photo.jpg',
        sha256: sha256(photoSnapshot),
        hints: { ino: fileIdOf(photoStat), size: photoSnapshot.length, mtimeMs: -1 },
      });
    });
  });

  test.skipIf(process.platform === 'win32')(
    'only an unchanged stored file that is executable on disk owes the cloud one upload to carry its bit',
    async () => {
      const tool = new Uint8Array([0xcf, 0xfa, 0xed, 0xfe, 1]);
      const logo = new Uint8Array([137, 80, 78, 71, 1]);
      const runSnapshot = new Uint8Array([0xcf, 0xfa, 0xed, 0xfe, 2]);
      const runEdited = new Uint8Array([0xcf, 0xfa, 0xed, 0xfe, 3, 3]);
      writeLocal('bin/tool', tool);
      writeLocal('img/logo.png', logo);
      writeLocal('bin/run', runEdited);
      chmodSync(join(folder, 'bin/tool'), 0o755);
      chmodSync(join(folder, 'bin/run'), 0o755);
      const toolStat = statSync(join(folder, 'bin/tool'), { bigint: true });
      const toolId = '33333333-3333-4333-8333-333333333333';

      await seed(
        [],
        [
          { relPath: 'bin/tool', assetId: toolId, sha256: sha256(tool), byteLength: tool.length },
          {
            relPath: 'img/logo.png',
            assetId: 'opaque-logo-id',
            sha256: sha256(logo),
            byteLength: logo.length,
          },
          {
            relPath: 'bin/run',
            assetId: 'opaque-run-id',
            sha256: sha256(runSnapshot),
            byteLength: runSnapshot.length,
          },
        ],
      );

      withCustody((custody) => {
        expect(custody.assets.uploads(WORKSPACE)).toMatchObject([
          {
            relPath: 'bin/tool',
            cloudName: 'bin/tool',
            intent: { kind: 'replace', assetId: toolId, ifMatch: `"sha256-${sha256(tool)}"` },
            sha256: sha256(tool),
            hints: {
              ino: fileIdOf(toolStat),
              size: Number(toolStat.size),
              mtimeMs: statMtimeMs(toolStat),
            },
            server: null,
          },
        ]);
      });
    },
  );

  test('assets that cannot be settled are skipped with a reason', async () => {
    writeLocal('a.png', new Uint8Array([1]));
    writeLocal('doc.md', 'doc\n');
    const sha = sha256(new Uint8Array([1]));

    const result = await seed(
      [snapshotDoc('doc.md', 'doc\n')],
      [
        { relPath: 'a.png', sha256: sha, byteLength: 1 },
        { relPath: 'a.png', assetId: '..', sha256: sha, byteLength: 1 },
        {
          relPath: 'missing.png',
          assetId: '33333333-3333-4333-8333-333333333333',
          sha256: sha,
          byteLength: 1,
        },
        {
          relPath: 'doc.md',
          assetId: '44444444-4444-4444-8444-444444444444',
          sha256: sha,
          byteLength: 1,
        },
        {
          relPath: '../escape.png',
          assetId: '55555555-5555-4555-8555-555555555555',
          sha256: sha,
          byteLength: 1,
        },
      ],
    );

    expect(result.assets.seeded).toEqual([]);
    expect(result.assets.skipped).toEqual([
      { relPath: 'a.png', reason: 'missing-asset-id' },
      { relPath: 'a.png', reason: 'invalid-asset' },
      { relPath: 'missing.png', reason: 'absent' },
      { relPath: 'doc.md', reason: 'document-path' },
      { relPath: '../escape.png', reason: 'refused' },
    ]);
  });

  test('a held page is held when its file is there or was deleted on disk, a page held for another reason with no file is not, and a reseed keeps one hold and one conflict record each', async () => {
    writeLocal('changed.md', 'the file on disk\n');
    const documents = [
      { ...snapshotDoc('changed.md', 'the page\n'), hold: 'file-changed' as const },
      {
        ...snapshotDoc('deleted.md', 'the deleted page\n'),
        hold: 'disk-change-not-applied' as const,
        deletedOnDisk: true,
      },
      { ...snapshotDoc('missing.md', 'the missing page\n'), hold: 'file-unavailable' as const },
    ];

    const first = await seed(documents);
    writeLocal('changed.md', 'saved again before the seed was retried\n');
    const second = await seed(documents);

    for (const result of [first, second]) {
      expect(result.documents.held).toEqual(['changed.md', 'deleted.md']);
      expect(result.documents.seeded).toEqual(['changed.md']);
      expect(result.documents.skipped).toEqual([
        { relPath: 'deleted.md', reason: 'absent' },
        { relPath: 'missing.md', reason: 'absent' },
      ]);
    }
    withCustody((custody) => {
      const changed = { workspaceId: WORKSPACE, docId: 'changed.md' };
      const deleted = { workspaceId: WORKSPACE, docId: 'deleted.md' };
      const missing = { workspaceId: WORKSPACE, docId: 'missing.md' };
      expect(custody.readDocStatus(changed)).toMatchObject({
        relPath: 'changed.md',
        reason: 'conflict',
        owner: 'user',
        shape: 'both-modified',
        detail: carriedHoldDetail('file-changed'),
      });
      expect(custody.readDocStatus(deleted)).toMatchObject({
        relPath: 'deleted.md',
        reason: 'conflict',
        owner: 'user',
        shape: 'delete-modify',
        detail: carriedHoldDetail('disk-change-not-applied'),
      });
      expect(custody.readDocStatus(missing)).toBeNull();
      expect(custody.readConflicts(changed)).toMatchObject([
        { base: '', ours: 'saved again before the seed was retried\n', theirs: 'the page\n' },
      ]);
      expect(custody.readConflicts(deleted)).toMatchObject([
        { base: '', ours: '', theirs: 'the deleted page\n' },
      ]);
      expect(custody.readConflicts(missing)).toEqual([]);
    });
  });

  test('a page carried as a disk change not applied whose file was there when the move read it and is gone at the seed gets no hold shaped as a deletion', async () => {
    const result = await seed([
      {
        ...snapshotDoc('moved-away.md', 'the page\n'),
        hold: 'disk-change-not-applied' as const,
      },
    ]);

    expect(result.documents.held).toEqual([]);
    expect(result.documents.skipped).toEqual([{ relPath: 'moved-away.md', reason: 'absent' }]);
    withCustody((custody) => {
      const key = { workspaceId: WORKSPACE, docId: 'moved-away.md' };
      expect(custody.readDocStatus(key)).toBeNull();
      expect(custody.readConflicts(key)).toEqual([]);
    });
  });

  test('a reseed after a held file went away leaves in custody exactly the holds and mappings it reports, with nothing left from the first seed for that page', async () => {
    writeLocal('kept.md', 'the kept file\n');
    writeLocal('gone.md', 'the file that goes away\n');
    const documents = [
      { ...snapshotDoc('kept.md', 'the kept page\n'), hold: 'file-changed' as const },
      { ...snapshotDoc('gone.md', 'the gone page\n'), hold: 'file-changed' as const },
    ];

    const first = await seed(documents);
    expect(first.documents.held).toEqual(['kept.md', 'gone.md']);
    rmSync(join(folder, 'gone.md'));
    const second = await seed(documents);

    expect(second.documents.held).toEqual(['kept.md']);
    expect(second.documents.seeded).toEqual(['kept.md']);
    withCustody((custody) => {
      expect(custody.allDocStatus(WORKSPACE).map((row) => row.relPath)).toEqual(
        second.documents.held,
      );
      expect(custody.allMappings(WORKSPACE).map((mapping) => mapping.relPath)).toEqual(
        second.documents.seeded,
      );
      const gone = { workspaceId: WORKSPACE, docId: 'gone.md' };
      expect(custody.readConflicts(gone)).toEqual([]);
      expect(custody.readReplica(gone)).toBeNull();
      expect(custody.readBase(gone)).toBeNull();
    });
  });

  test('a stranded file is held as changed here with no page in the cloud, unless nothing is there or a page owns its path, and a reseed keeps one hold and one conflict record', async () => {
    writeLocal('old-name.md', 'the file left at the old name\n');
    writeLocal('page.md', 'the page\n');
    writeLocal('picture.png', 'not a page\n');
    const stranded = [
      { relPath: 'old-name.md', hold: 'file-changed' as const },
      { relPath: 'vanished.md', hold: 'file-changed' as const },
      { relPath: 'page.md', hold: 'file-changed' as const },
      { relPath: 'picture.png', hold: 'file-changed' as const },
    ];
    const reseed = () =>
      seedImportedBinding({
        stateDir,
        workspaceId: WORKSPACE,
        folder,
        attemptId: ATTEMPT,
        documents: [snapshotDoc('page.md', 'the page\n')],
        assets: [],
        stranded,
        now: () => Date.UTC(2026, 9, 1, 12),
      });

    const first = await reseed();
    writeLocal('old-name.md', 'saved again before the seed was retried\n');
    const second = await reseed();

    for (const result of [first, second]) {
      expect(result.stranded).toEqual(['old-name.md']);
      expect(result.documents.seeded).toEqual(['page.md']);
    }
    withCustody((custody) => {
      const strandedKey = { workspaceId: WORKSPACE, docId: 'old-name.md' };
      expect(custody.readDocStatus(strandedKey)).toMatchObject({
        relPath: 'old-name.md',
        reason: 'conflict',
        owner: 'user',
        shape: 'modify-delete',
        detail: carriedHoldDetail('file-changed'),
      });
      expect(custody.readConflicts(strandedKey)).toMatchObject([
        { base: '', ours: 'saved again before the seed was retried\n', theirs: '' },
      ]);
      expect(custody.readMapping(strandedKey)).toBeNull();
      expect(custody.readDocStatus({ workspaceId: WORKSPACE, docId: 'vanished.md' })).toBeNull();
      expect(custody.readDocStatus({ workspaceId: WORKSPACE, docId: 'page.md' })).toBeNull();
      expect(custody.readDocStatus({ workspaceId: WORKSPACE, docId: 'picture.png' })).toBeNull();
    });
  });

  test('the stamp is written last and reads back; a reseed for the same attempt replaces it and starts from the custody a first seed sees', async () => {
    writeLocal('a.md', 'a\n');

    const first = await seed([snapshotDoc('a.md', 'a\n')]);

    expect(first.stamp).toEqual({
      version: 1,
      attemptId: ATTEMPT,
      workspaceId: WORKSPACE,
      folder,
      seededAt: '2026-10-01T12:00:00.000Z',
      documents: 1,
      assets: 0,
    });
    expect(readImportStamp(stateDir)).toEqual(first.stamp);

    writeLocal('a.md', 'a edited\n');
    const second = await seed([snapshotDoc('a.md', 'a\n')]);
    expect(second.documents.changedSinceSnapshot).toEqual(['a.md']);
    expect(readImportStamp(stateDir)).toEqual(second.stamp);
    withCustody((custody) => {
      expect(custody.readReplica({ workspaceId: WORKSPACE, docId: 'a.md' })?.seq).toBe(1);
    });
  });

  test.for([
    {
      left: 'an empty custody file',
      write: (path: string) => writeFileSync(path, ''),
    },
    {
      left: 'custody whose schema stopped before the folder safety table',
      write: (path: string) => writeCustody(path, fixtureSql('custody-v15')),
    },
  ])(
    'a reseed after an earlier seed died creating its custody ($left) discards it and seeds afresh',
    async ({ write }) => {
      writeLocal('a.md', 'a\n');
      write(join(stateDir, 'custody.db'));

      const result = await seed([snapshotDoc('a.md', 'a\n')]);

      expect(result.documents.seeded).toEqual(['a.md']);
      expect(readImportStamp(stateDir)).toEqual(result.stamp);
      withCustody((custody) => {
        expect(custody.readMapping({ workspaceId: WORKSPACE, docId: 'a.md' })?.relPath).toBe(
          'a.md',
        );
      });
    },
  );

  test('a seed that fails part way leaves no stamp behind, even one from an earlier seed', async () => {
    writeLocal('a.md', 'a\n');
    await seed([snapshotDoc('a.md', 'a\n')]);
    expect(readImportStamp(stateDir)).not.toBeNull();

    await expect(
      seed([{ ...snapshotDoc('a.md', 'a\n'), baseBytes: 'not bytes' as unknown as Uint8Array }]),
    ).rejects.toThrow(TypeError);

    expect(existsSync(join(stateDir, IMPORT_STAMP_FILE))).toBe(false);
    expect(readImportStamp(stateDir)).toBeNull();
  });

  test('a folder a daemon is already syncing with this state is refused untouched', async () => {
    writeLocal('a.md', 'a\n');
    const running = FolderLock.acquire({ folder, stateDir });
    try {
      await expect(seed([snapshotDoc('a.md', 'a\n')])).rejects.toBeInstanceOf(FolderLockedError);
    } finally {
      running.release();
    }
    expect(readImportStamp(stateDir)).toBeNull();
  });

  test('a reseed refused because a daemon holds the folder leaves the custody it found in place', async () => {
    writeLocal('a.md', 'a\n');
    await seed([snapshotDoc('a.md', 'a\n')]);
    const running = FolderLock.acquire({ folder, stateDir });
    try {
      await expect(seed([snapshotDoc('a.md', 'a\n')])).rejects.toBeInstanceOf(FolderLockedError);
    } finally {
      running.release();
    }
    withCustody((custody) => {
      expect(custody.readMapping({ workspaceId: WORKSPACE, docId: 'a.md' })?.relPath).toBe('a.md');
    });
  });

  test('a file kept local does not keep a moved file whose name differs only in case', async () => {
    const small = encoder.encode('small picture');
    writeLocal('photo.png', small);

    await seedImportedBinding({
      stateDir,
      workspaceId: WORKSPACE,
      folder,
      attemptId: ATTEMPT,
      documents: [],
      assets: [{ relPath: 'photo.png', sha256: sha256(small), byteLength: small.length }],
      localOnly: ['Photo.png', 'big.zip'],
    });

    const localOnly = readLocalOnlyFiles(stateDir);
    expect(localOnly.keeps('Photo.png')).toBe(true);
    expect(localOnly.keeps('photo.png')).toBe(false);
    expect(localOnly.keeps('PHOTO.png')).toBe(true);
    expect(localOnly.keeps('big.zip')).toBe(true);
  });

  test('a moved file whose name differs from a file kept local only in Unicode form stays local with it', async () => {
    const composed = 'caf\u00e9.png';
    const decomposed = 'cafe\u0301.png';
    const small = encoder.encode('small picture');
    writeLocal(composed, small);

    await seedImportedBinding({
      stateDir,
      workspaceId: WORKSPACE,
      folder,
      attemptId: ATTEMPT,
      documents: [],
      assets: [{ relPath: composed, sha256: sha256(small), byteLength: small.length }],
      localOnly: [decomposed],
    });

    const localOnly = readLocalOnlyFiles(stateDir);
    expect(localOnly.keeps(decomposed)).toBe(true);
    expect(localOnly.keeps(composed)).toBe(true);
  });

  test('a moved accented file stays exempt in any Unicode form while its kept case twin stays local', async () => {
    const keptComposed = 'Caf\u00e9.png';
    const keptDecomposed = 'Cafe\u0301.png';
    const movedComposed = 'caf\u00e9.png';
    const movedDecomposed = 'cafe\u0301.png';
    const small = encoder.encode('small picture');
    writeLocal(movedDecomposed, small);

    await seedImportedBinding({
      stateDir,
      workspaceId: WORKSPACE,
      folder,
      attemptId: ATTEMPT,
      documents: [],
      assets: [{ relPath: movedDecomposed, sha256: sha256(small), byteLength: small.length }],
      localOnly: [keptComposed],
    });

    const localOnly = readLocalOnlyFiles(stateDir);
    expect(localOnly.keeps(keptComposed)).toBe(true);
    expect(localOnly.keeps(keptDecomposed)).toBe(true);
    expect(localOnly.keeps(movedComposed)).toBe(false);
    expect(localOnly.keeps(movedDecomposed)).toBe(false);
  });

  test('a file kept local does not keep a moved page whose name differs only in case', async () => {
    writeLocal('notes.md', 'notes\n');

    await seedImportedBinding({
      stateDir,
      workspaceId: WORKSPACE,
      folder,
      attemptId: ATTEMPT,
      documents: [snapshotDoc('notes.md', 'notes\n')],
      assets: [],
      localOnly: ['Notes.md'],
    });

    const localOnly = readLocalOnlyFiles(stateDir);
    expect(localOnly.keeps('Notes.md')).toBe(true);
    expect(localOnly.keeps('notes.md')).toBe(false);
  });

  test('a state directory inside the folder is refused', async () => {
    await expect(
      seedImportedBinding({
        stateDir: join(folder, '.state'),
        workspaceId: WORKSPACE,
        folder,
        attemptId: ATTEMPT,
        documents: [],
        assets: [],
      }),
    ).rejects.toThrow(/must live outside/);
    expect(existsSync(join(folder, '.state'))).toBe(false);
  });

  test('an empty attempt or workspace is refused before anything is written', async () => {
    await expect(
      seedImportedBinding({
        stateDir,
        workspaceId: WORKSPACE,
        folder,
        attemptId: ' ',
        documents: [],
        assets: [],
      }),
    ).rejects.toThrow(TypeError);
    expect(existsSync(join(stateDir, 'custody.db'))).toBe(false);
  });
});

describe('readImportStamp', () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'ok-seed-stamp-'));
  });

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  const valid = {
    version: 1,
    attemptId: 'a',
    workspaceId: 'w',
    folder: '/f',
    seededAt: '2026-10-01T00:00:00.000Z',
    documents: 2,
    assets: 0,
  };

  test('no stamp file reads as no stamp', () => {
    expect(readImportStamp(stateDir)).toBeNull();
  });

  test('unparseable or wrongly shaped stamps read as no stamp', () => {
    writeFileSync(join(stateDir, IMPORT_STAMP_FILE), '{not json');
    expect(readImportStamp(stateDir)).toBeNull();
    expect(parseImportStamp({ ...valid, version: 2 })).toBeNull();
    expect(parseImportStamp({ ...valid, attemptId: '' })).toBeNull();
    expect(parseImportStamp({ ...valid, documents: -1 })).toBeNull();
    expect(parseImportStamp(null)).toBeNull();
  });

  test('a well formed stamp reads back field for field, ignoring extra fields', () => {
    writeFileSync(join(stateDir, IMPORT_STAMP_FILE), JSON.stringify({ ...valid, extra: true }));
    expect(readImportStamp(stateDir)).toEqual(valid);
    expect(JSON.parse(readFileSync(join(stateDir, IMPORT_STAMP_FILE), 'utf-8')).extra).toBe(true);
  });
});

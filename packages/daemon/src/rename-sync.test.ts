import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { contentHash } from './content-hash.ts';
import { CustodyStore, type DocKey } from './custody-store.ts';
import { DocumentAdmissionRefused } from './failure-classes.ts';
import { WriteEscapeError } from './folder-escape.ts';
import { Materializer } from './materializer.ts';
import {
  custodyLookup,
  mappingVacated,
  type RenameFsAdapter,
  RenameSync,
  serverDocName,
} from './rename-sync.ts';

const KEY: DocKey = { workspaceId: 'ws-1', docId: 'doc-1' };
const bytes = (...values: number[]): Uint8Array => new Uint8Array(values);

function recordingServer() {
  const calls: Array<{ from: string; to: string }> = [];
  return {
    calls,
    client: {
      renamePath: async (from: string, to: string) => {
        calls.push({ from, to });
        return { renamed: [{ fromDocName: from, toDocName: to }] };
      },
    },
  };
}

describe('serverDocName', () => {
  test('strips the .md and .mdx extensions the server strips, and leaves nested paths intact', () => {
    expect(serverDocName('foo.md')).toBe('foo');
    expect(serverDocName('readme.mdx')).toBe('readme');
    expect(serverDocName('nested/child.md')).toBe('nested/child');
    expect(serverDocName('no-extension')).toBe('no-extension');
  });
});

describe('RenameSync', () => {
  let folder: string;
  let dbDir: string;
  let custody: CustodyStore;

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-rename-')));
    dbDir = mkdtempSync(join(tmpdir(), 'ok-daemon-rename-db-'));
    custody = CustodyStore.open(join(dbDir, 'custody.db'));
  });

  afterEach(() => {
    custody.close();
    rmSync(folder, { recursive: true, force: true });
    rmSync(dbDir, { recursive: true, force: true });
  });

  function seed(relPath: string, seq: number): void {
    writeFileSync(join(folder, relPath), 'seed body\n', 'utf-8');
    const inode = Number(statSync(join(folder, relPath)).ino);
    custody.commit({
      key: KEY,
      seq,
      replicaUpdate: bytes(seq),
      baseBytes: bytes(seq),
      mapping: { relPath, inode, contentHash: contentHash('seed body\n') },
    });
  }

  test('custodyLookup exposes current mappings to the detector, never a tombstone', () => {
    seed('foo.md', 1);
    custody.recordTombstone(KEY, { relPath: 'trashed.md', contentHash: 'hT' }, 1);
    const lookup = custodyLookup(custody, 'ws-1');

    expect(lookup.byPath('foo.md')?.docId).toBe('doc-1');
    expect(lookup.byPath('missing.md')).toBeNull();
    const inode = Number(statSync(join(folder, 'foo.md')).ino);
    expect(lookup.byInode(inode).map((identity) => identity.relPath)).toEqual(['foo.md']);
    expect(lookup.byContentHash(contentHash('seed body\n')).map((i) => i.docId)).toEqual(['doc-1']);
    expect(lookup.byContentHash('hT')).toEqual([]);
    expect(lookup.byPath('trashed.md')).toBeNull();
  });

  test('a mapping is a rename source only once its document landed and its path is confirmed gone', async () => {
    const undetermined: string[] = [];
    const check = () =>
      mappingVacated(custody, 'ws-1', folder, (source) => undetermined.push(source.relPath));
    seed('landed.md', 1);
    const landed = custodyLookup(custody, 'ws-1').byPath('landed.md');
    custody.commitMapping({ workspaceId: 'ws-1', docId: 'never-landed' }, 1, {
      relPath: 'never-landed.md',
    });
    const neverLanded = custodyLookup(custody, 'ws-1').byPath('never-landed.md');
    if (landed === null || neverLanded === null) throw new Error('seeded mappings are missing');

    expect(await check()(landed)).toBe(false);
    rmSync(join(folder, 'landed.md'));
    expect(await check()(landed)).toBe(true);
    expect(await check()(neverLanded)).toBe(false);
    expect(undetermined).toEqual([]);
  });

  test('a path present under another Unicode spelling is not vacated', async () => {
    const nfc = 'caf\u00e9.md';
    const nfd = 'cafe\u0301.md';
    seed(nfc, 1);
    rmSync(join(folder, nfc));
    writeFileSync(join(folder, nfd), 'seed body\n', 'utf-8');
    const source = custodyLookup(custody, 'ws-1').byPath(nfc);
    if (source === null) throw new Error('seeded mapping is missing');

    expect(await mappingVacated(custody, 'ws-1', folder, () => {})(source)).toBe(false);
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a path whose directory cannot be read is neither vacated nor silent, and one check reports it once',
    async () => {
      mkdirSync(join(folder, 'locked'));
      seed('locked/note.md', 1);
      rmSync(join(folder, 'locked/note.md'));
      const source = custodyLookup(custody, 'ws-1').byPath('locked/note.md');
      if (source === null) throw new Error('seeded mapping is missing');
      const undetermined: Array<{ relPath: string; code: unknown }> = [];
      chmodSync(join(folder, 'locked'), 0o000);
      try {
        const vacated = mappingVacated(custody, 'ws-1', folder, (identity, cause) =>
          undetermined.push({
            relPath: identity.relPath,
            code: (cause as NodeJS.ErrnoException).code,
          }),
        );

        expect(await vacated(source)).toBe(false);
        expect(await vacated(source)).toBe(false);
        expect(undetermined).toEqual([{ relPath: 'locked/note.md', code: 'EACCES' }]);
      } finally {
        chmodSync(join(folder, 'locked'), 0o755);
      }
    },
  );

  test('propagateDiskRename moves the doc on the server and advances the mapping under the same docId', async () => {
    seed('foo.md', 1);
    writeFileSync(join(folder, 'renamed.md'), 'seed body\n', 'utf-8');
    const server = recordingServer();
    const sync = new RenameSync({
      workspaceId: 'ws-1',
      boundFolder: folder,
      custody,
      server: server.client,
    });

    await sync.propagateDiskRename(
      {
        docId: 'doc-1',
        fromPath: 'foo.md',
        toPath: 'renamed.md',
        contentHash: contentHash('seed body\n'),
      },
      2,
    );

    expect(server.calls).toEqual([{ from: 'foo', to: 'renamed' }]);
    expect(custody.findMappingByPath('ws-1', 'renamed.md')?.docId).toBe('doc-1');
    expect(custody.findMappingByPath('ws-1', 'foo.md')).toBeNull();
  });

  test.each(['local', 'server'])(
    'an unresolved publication keeps its path and custody during a %s rename',
    async (direction) => {
      seed('foo.md', 1);
      writeFileSync(join(folder, 'foo.md'), 'outside version\n');
      const held = await new Materializer({ boundFolder: folder, custody }).materialize({
        key: KEY,
        seq: 2,
        relPath: 'foo.md',
        absPath: join(folder, 'foo.md'),
        content: 'seed body\n',
        replicaUpdate: bytes(2),
        accountedBytes: new TextEncoder().encode('seed body\n'),
      });
      expect(held.kind).toBe('held');
      const publication = custody.readPublication(KEY);
      const mapping = custody.readMapping(KEY);
      const replica = custody.readReplica(KEY);
      const base = custody.readBase(KEY);
      const server = recordingServer();
      const sync = new RenameSync({
        workspaceId: 'ws-1',
        boundFolder: folder,
        custody,
        server: server.client,
      });
      if (direction === 'local') {
        writeFileSync(join(folder, 'renamed.md'), 'outside version\n');
        await expect(
          sync.propagateDiskRename(
            {
              docId: KEY.docId,
              fromPath: 'foo.md',
              toPath: 'renamed.md',
              contentHash: contentHash('outside version\n'),
            },
            3,
          ),
        ).rejects.toThrow('unresolved publication');
      } else {
        expect(
          await sync.applyServerRename({
            key: KEY,
            fromRelPath: 'foo.md',
            toRelPath: 'renamed.md',
            fromAbsPath: join(folder, 'foo.md'),
            toAbsPath: join(folder, 'renamed.md'),
            content: 'seed body\n',
            replicaUpdate: bytes(3),
            generation: 3,
          }),
        ).toBe('held');
        expect(existsSync(join(folder, 'renamed.md'))).toBe(false);
      }
      expect(server.calls).toEqual([]);
      expect(readFileSync(join(folder, 'foo.md'), 'utf8')).toBe('outside version\n');
      expect(custody.readPublication(KEY)).toEqual(publication);
      expect(custody.readMapping(KEY)).toEqual(mapping);
      expect(custody.readReplica(KEY)).toEqual(replica);
      expect(custody.readBase(KEY)).toEqual(base);
    },
  );

  test.each(['foo.md', 'new/nested/renamed.md'])(
    'a refused server rename at %s creates no directories or custody writes',
    async (refusedPath) => {
      seed('foo.md', 1);
      const before = {
        mapping: custody.readMapping(KEY),
        replica: custody.readReplica(KEY),
        base: custody.readBase(KEY),
      };
      const sync = new RenameSync({
        workspaceId: 'ws-1',
        boundFolder: folder,
        custody,
        server: recordingServer().client,
        assertAdmitted: (path) => {
          if (path === refusedPath) throw new DocumentAdmissionRefused();
        },
      });
      await expect(
        sync.applyServerRename({
          key: KEY,
          fromRelPath: 'foo.md',
          toRelPath: 'new/nested/renamed.md',
          fromAbsPath: join(folder, 'foo.md'),
          toAbsPath: join(folder, 'new/nested/renamed.md'),
          content: 'seed body\n',
          replicaUpdate: bytes(2),
          generation: 2,
        }),
      ).rejects.toBeInstanceOf(DocumentAdmissionRefused);
      expect(existsSync(join(folder, 'new'))).toBe(false);
      expect(readFileSync(join(folder, 'foo.md'), 'utf8')).toBe('seed body\n');
      expect(custody.readMapping(KEY)).toEqual(before.mapping);
      expect(custody.readReplica(KEY)).toEqual(before.replica);
      expect(custody.readBase(KEY)).toEqual(before.base);
    },
  );

  test('applies a fresh server rename by moving the file and advancing the mapping', async () => {
    seed('foo.md', 1);
    const content = 'seed body\n';
    const server = recordingServer();
    const sync = new RenameSync({
      workspaceId: 'ws-1',
      boundFolder: folder,
      custody,
      server: server.client,
    });

    const outcome = await sync.applyServerRename({
      key: KEY,
      fromRelPath: 'foo.md',
      toRelPath: 'moved/here.md',
      fromAbsPath: join(folder, 'foo.md'),
      toAbsPath: join(folder, 'moved/here.md'),
      content,
      replicaUpdate: bytes(2),
      generation: 2,
    });

    expect(outcome).toBe('applied');
    expect(existsSync(join(folder, 'foo.md'))).toBe(false);
    expect(readFileSync(join(folder, 'moved/here.md'), 'utf-8')).toBe(content);
    expect(custody.findMappingByPath('ws-1', 'moved/here.md')?.docId).toBe('doc-1');
    expect(custody.findMappingByPath('ws-1', 'foo.md')).toBeNull();
    expect(custody.readBase(KEY)?.seq).toBe(2);
    expect(custody.checkCustody(KEY).baseAhead).toBe(false);
  });

  test('drops a stale server rename at or below durable custody without moving anything', async () => {
    seed('foo.md', 5);
    const server = recordingServer();
    const sync = new RenameSync({
      workspaceId: 'ws-1',
      boundFolder: folder,
      custody,
      server: server.client,
    });

    const outcome = await sync.applyServerRename({
      key: KEY,
      fromRelPath: 'foo.md',
      toRelPath: 'stale.md',
      fromAbsPath: join(folder, 'foo.md'),
      toAbsPath: join(folder, 'stale.md'),
      content: 'anything\n',
      replicaUpdate: bytes(9),
      generation: 5,
    });

    expect(outcome).toBe('stale');
    expect(existsSync(join(folder, 'foo.md'))).toBe(true);
    expect(existsSync(join(folder, 'stale.md'))).toBe(false);
    expect(custody.findMappingByPath('ws-1', 'foo.md')?.docId).toBe('doc-1');
  });

  test('reports a server rename whose new path holds another file as occupied, moving and recording nothing', async () => {
    seed('foo.md', 1);
    writeFileSync(join(folder, 'taken.md'), 'not uploaded yet\n', 'utf-8');
    const sync = new RenameSync({
      workspaceId: 'ws-1',
      boundFolder: folder,
      custody,
      server: recordingServer().client,
    });

    const outcome = await sync.applyServerRename({
      key: KEY,
      fromRelPath: 'foo.md',
      toRelPath: 'taken.md',
      fromAbsPath: join(folder, 'foo.md'),
      toAbsPath: join(folder, 'taken.md'),
      content: 'seed body\n',
      replicaUpdate: bytes(2),
      generation: 2,
    });

    expect(outcome).toBe('occupied');
    expect(readFileSync(join(folder, 'foo.md'), 'utf-8')).toBe('seed body\n');
    expect(readFileSync(join(folder, 'taken.md'), 'utf-8')).toBe('not uploaded yet\n');
    expect(custody.findMappingByPath('ws-1', 'foo.md')?.docId).toBe('doc-1');
    expect(custody.readReplica(KEY)?.seq).toBe(1);
  });

  test('a server rename whose source is gone fails as before and leaves the file at the new path in place', async () => {
    seed('foo.md', 1);
    rmSync(join(folder, 'foo.md'));
    writeFileSync(join(folder, 'taken.md'), 'renamed here locally\n', 'utf-8');
    const sync = new RenameSync({
      workspaceId: 'ws-1',
      boundFolder: folder,
      custody,
      server: recordingServer().client,
    });

    await expect(
      sync.applyServerRename({
        key: KEY,
        fromRelPath: 'foo.md',
        toRelPath: 'taken.md',
        fromAbsPath: join(folder, 'foo.md'),
        toAbsPath: join(folder, 'taken.md'),
        content: 'seed body\n',
        replicaUpdate: bytes(2),
        generation: 2,
      }),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(readFileSync(join(folder, 'taken.md'), 'utf-8')).toBe('renamed here locally\n');
  });

  test('a server rename whose new path is another name for the source file is applied', async () => {
    seed('foo.md', 1);
    linkSync(join(folder, 'foo.md'), join(folder, 'same.md'));
    const sync = new RenameSync({
      workspaceId: 'ws-1',
      boundFolder: folder,
      custody,
      server: recordingServer().client,
    });

    const outcome = await sync.applyServerRename({
      key: KEY,
      fromRelPath: 'foo.md',
      toRelPath: 'same.md',
      fromAbsPath: join(folder, 'foo.md'),
      toAbsPath: join(folder, 'same.md'),
      content: 'seed body\n',
      replicaUpdate: bytes(2),
      generation: 2,
    });

    expect(outcome).toBe('applied');
    expect(custody.findMappingByPath('ws-1', 'same.md')?.docId).toBe('doc-1');
  });

  test('advances the mapping before the on-disk move, and base only after', async () => {
    seed('foo.md', 1);
    const content = 'seed body\n';
    let atMove: { mappingRelPath?: string; baseSeq: number | null } | undefined;
    const spy: RenameFsAdapter = {
      rename: async (from, to) => {
        atMove = {
          mappingRelPath: custody.readMapping(KEY)?.relPath,
          baseSeq: custody.readBase(KEY)?.seq ?? null,
        };
        const { rename: realRename } = await import('node:fs/promises');
        await realRename(from, to);
      },
    };
    const server = recordingServer();
    const sync = new RenameSync({
      workspaceId: 'ws-1',
      boundFolder: folder,
      custody,
      server: server.client,
      fsAdapter: spy,
    });

    await sync.applyServerRename({
      key: KEY,
      fromRelPath: 'foo.md',
      toRelPath: 'renamed.md',
      fromAbsPath: join(folder, 'foo.md'),
      toAbsPath: join(folder, 'renamed.md'),
      content,
      replicaUpdate: bytes(2),
      generation: 2,
    });

    expect(atMove?.mappingRelPath).toBe('renamed.md');
    expect(atMove?.baseSeq).toBe(1);
    expect(custody.readBase(KEY)?.seq).toBe(2);
  });
});

describe('RenameSync containment invariant', () => {
  let root: string;
  let folder: string;
  let outside: string;
  let dbDir: string;
  let custody: CustodyStore;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-rename-sym-')));
    folder = join(root, 'content');
    outside = join(root, 'outside');
    mkdirSync(folder, { recursive: true });
    mkdirSync(outside, { recursive: true });
    dbDir = mkdtempSync(join(tmpdir(), 'ok-daemon-rename-sym-db-'));
    custody = CustodyStore.open(join(dbDir, 'custody.db'));
  });

  afterEach(() => {
    custody.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(dbDir, { recursive: true, force: true });
  });

  const applyWith = (
    fromAbsPath: string,
    toAbsPath: string,
  ): Promise<'applied' | 'stale' | 'held'> =>
    new RenameSync({
      workspaceId: 'ws-1',
      boundFolder: folder,
      custody,
      server: recordingServer().client,
    }).applyServerRename({
      key: KEY,
      fromRelPath: 'from.md',
      toRelPath: 'to.md',
      fromAbsPath,
      toAbsPath,
      content: 'MOVING BODY',
      replicaUpdate: bytes(1, 2, 3),
      generation: 1,
    });

  test('a destination outside the bound folder is refused', async () => {
    writeFileSync(join(folder, 'from.md'), 'MOVING BODY');
    await expect(applyWith(join(folder, 'from.md'), join(outside, 'to.md'))).rejects.toBeInstanceOf(
      WriteEscapeError,
    );
    expect(readdirSync(outside)).toEqual([]);
    expect(existsSync(join(folder, 'from.md'))).toBe(true);
  });

  test('a source outside the bound folder is refused', async () => {
    writeFileSync(join(outside, 'not-ours.md'), 'NOT OURS');
    await expect(
      applyWith(join(outside, 'not-ours.md'), join(folder, 'to.md')),
    ).rejects.toBeInstanceOf(WriteEscapeError);
    expect(readFileSync(join(outside, 'not-ours.md'), 'utf8')).toBe('NOT OURS');
    expect(existsSync(join(folder, 'to.md'))).toBe(false);
  });
});

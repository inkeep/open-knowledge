import { describe, expect, test } from 'vitest';
import type { FolderSyncSnapshotEntry } from './api.ts';
import {
  ancestorPaths,
  ManifestBuilder,
  ManifestProblemError,
  pathSubjects,
  SnapshotIndex,
} from './manifest.ts';

const FOLDER = '99999999-9999-4999-8999-999999999999';
const DOC = '11111111-1111-4111-8111-111111111111';
const CONTENT = { digest: `sha256:${'a'.repeat(64)}`, length: 3 };

type Parent = Extract<FolderSyncSnapshotEntry, { kind: 'absent' }>['parent'];

function absent(index: number, path: string, parent: Parent): FolderSyncSnapshotEntry {
  return {
    index,
    subject: { kind: 'path', path },
    kind: 'absent',
    path,
    parent,
    pathVersion: `ofs1.absent-${path.replaceAll('/', '-')}`,
  };
}

function document(index: number, path: string): FolderSyncSnapshotEntry {
  return {
    index,
    subject: { kind: 'path', path },
    kind: 'document',
    item: { kind: 'document', itemId: DOC },
    version: 'ofs1.doc-v0',
    path,
    parent: { kind: 'root' },
    pathVersion: 'ofs1.path-doc',
    content: { source: 'abc', digest: CONTENT.digest, length: 3 },
  };
}

describe('folder sync manifests', () => {
  test('lists every proper ancestor top-down and asks the snapshot for each once', () => {
    expect(ancestorPaths('a/b/c.md')).toEqual(['a', 'a/b']);
    expect(ancestorPaths('c.md')).toEqual([]);
    expect(
      pathSubjects(['a/b/c.md', 'a/d.md']).map(
        (subject) => subject.kind === 'path' && subject.path,
      ),
    ).toEqual(['a', 'a/b', 'a/b/c.md', 'a/d.md']);
  });

  test('a create into missing folders creates them, and a later create into the same new folder guards it after the first instead of creating it again', () => {
    const view = new SnapshotIndex([
      absent(0, 'a', { kind: 'root' }),
      absent(1, 'a/b', { kind: 'new_folder', path: 'a' }),
      absent(2, 'a/b/one.md', { kind: 'new_folder', path: 'a/b' }),
      absent(3, 'a/b/two.md', { kind: 'new_folder', path: 'a/b' }),
    ]);
    const builder = new ManifestBuilder(view);
    builder.create('document_create', 'a/b/one.md', CONTENT);
    builder.create('document_create', 'a/b/two.md', CONTENT);
    const [first, second] = builder.operations();
    expect(first).toMatchObject({
      operationId: 'op-1',
      dependsOn: [],
      effects: { createsFolders: ['a', 'a/b'] },
      destination: {
        resource: { kind: 'path', path: 'a/b/one.md', parent: { kind: 'new_folder', path: 'a/b' } },
        expected: { kind: 'snapshot', version: 'ofs1.absent-a-b-one.md' },
      },
    });
    expect(second).toMatchObject({
      operationId: 'op-2',
      dependsOn: ['op-1'],
      effects: { createsFolders: [] },
      guards: [
        {
          resource: { kind: 'path', path: 'a/b', parent: { kind: 'new_folder', path: 'a' } },
          expected: { kind: 'after_operation', operationId: 'op-1' },
        },
      ],
    });
  });

  test('a rename followed by an update of the same item guards the update after the rename, and a create at the vacated path guards after it too', () => {
    const view = new SnapshotIndex([
      document(0, 'old.md'),
      absent(1, 'new.md', { kind: 'folder', folderId: FOLDER }),
    ]);
    const builder = new ManifestBuilder(view);
    const item = { kind: 'document' as const, itemId: DOC };
    const rename = builder.rename('document_rename', 'old.md', 'new.md', item, 'ofs1.doc-v0', null);
    builder.update('document_update', 'new.md', item, null, CONTENT, [rename]);
    builder.create('document_create', 'old.md', CONTENT);
    const [renamed, updated, created] = builder.operations();
    expect(renamed).toMatchObject({
      item: { expected: { kind: 'snapshot', version: 'ofs1.doc-v0' } },
      destination: { expected: { kind: 'snapshot', version: 'ofs1.absent-new.md' } },
    });
    expect(updated).toMatchObject({
      dependsOn: ['op-1'],
      path: 'new.md',
      item: { expected: { kind: 'after_operation', operationId: 'op-1' } },
    });
    expect(created).toMatchObject({
      dependsOn: ['op-1'],
      destination: { expected: { kind: 'after_operation', operationId: 'op-1' } },
    });
  });

  test('an occupied, unsettled or unobserved destination is refused before anything is registered', () => {
    const view = new SnapshotIndex([
      document(0, 'taken.md'),
      {
        index: 1,
        subject: { kind: 'path', path: 'busy.md' },
        kind: 'unavailable',
        reason: 'busy',
      },
    ]);
    const builder = new ManifestBuilder(view);
    for (const [path, code] of [
      ['taken.md', 'occupied'],
      ['busy.md', 'unavailable'],
      ['nowhere.md', 'unobserved'],
    ] as const) {
      try {
        builder.create('document_create', path, CONTENT);
        throw new Error(`${path} was planned`);
      } catch (error) {
        expect(error).toBeInstanceOf(ManifestProblemError);
        expect((error as ManifestProblemError).problem).toEqual({ code, path });
      }
    }
    expect(builder.operations()).toEqual([]);
  });

  test('an attachment is renamed onto another spelling of a name it holds itself, while a name another item holds stays occupied', () => {
    const ASSET = 'ast_01m9xwr86qf8zbe6y27sar4c5g';
    const OTHER = 'ast_01m9xwr86qf8zbe6y27sar4c5h';
    const held = (index: number, path: string, itemId: string): FolderSyncSnapshotEntry => ({
      index,
      subject: { kind: 'path', path },
      kind: 'asset',
      item: { kind: 'asset', itemId },
      version: `ofs1.asset-${itemId}`,
      path: 'Photo.png',
      parent: { kind: 'root' },
      pathVersion: `ofs1.path-held-by-${itemId}`,
      content: {
        digest: { kind: 'sha256', value: 'b'.repeat(64) },
        length: 4,
        contentType: 'image/png',
      },
    });
    const asset = { kind: 'asset', itemId: ASSET } as const;

    const builder = new ManifestBuilder(new SnapshotIndex([held(0, 'photo.png', ASSET)]));
    builder.rename('asset_rename', 'Photo.png', 'photo.png', asset, 'ofs1.asset-v0', null);
    expect(builder.operations()).toEqual([
      expect.objectContaining({
        kind: 'asset_rename',
        toPath: 'photo.png',
        destination: {
          resource: { kind: 'path', path: 'photo.png', parent: { kind: 'root' } },
          predicate: 'absent',
          expected: { kind: 'snapshot', version: `ofs1.path-held-by-${ASSET}` },
        },
      }),
    ]);

    const taken = new ManifestBuilder(new SnapshotIndex([held(0, 'photo.png', OTHER)]));
    expect(() =>
      taken.rename('asset_rename', 'Photo.png', 'photo.png', asset, 'ofs1.asset-v0', null),
    ).toThrow(ManifestProblemError);

    const page = new ManifestBuilder(new SnapshotIndex([document(0, 'readme.md')]));
    expect(() =>
      page.rename(
        'document_rename',
        'README.md',
        'readme.md',
        { kind: 'document', itemId: DOC },
        'ofs1.doc-v0',
        null,
      ),
    ).toThrow(ManifestProblemError);
    expect([taken.operations(), page.operations()]).toEqual([[], []]);
  });
});

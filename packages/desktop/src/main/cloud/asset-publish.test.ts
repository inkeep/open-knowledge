import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { ATOMIC_TEMP_PATH_RE } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createAssetPublisher } from './asset-publish.ts';

const log = vi.hoisted(() => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }));
vi.mock('../desktop-logger.ts', () => ({ getLogger: () => log }));

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
const OTHER_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x02]);

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

describe('createAssetPublisher', () => {
  let root: string;
  let folder: string;

  beforeEach(() => {
    log.warn.mockClear();
    log.error.mockClear();
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-asset-publish-')));
    folder = join(root, 'bound');
    mkdirSync(folder);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('pasted bytes land at the requested path with their digest and no staging copy left behind', async () => {
    const publisher = createAssetPublisher();

    const result = await publisher.publish({
      folder,
      relPath: 'notes/assets/pasted.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'pasted.png',
    });

    expect(result).toMatchObject({
      kind: 'published',
      relPath: 'notes/assets/pasted.png',
      sha256: sha256(PNG),
      size: PNG.byteLength,
      fallback: false,
    });
    expect(readFileSync(join(folder, 'notes/assets/pasted.png'))).toEqual(PNG);
    expect(readdirSync(join(folder, 'notes/assets'))).toEqual(['pasted.png']);
  });

  test('a dropped file is copied from its open handle and the original stays where it was', async () => {
    const source = join(root, 'Desktop photo.png');
    writeFileSync(source, PNG);
    const handle = await open(source, 'r');

    const result = await createAssetPublisher()
      .publish({
        folder,
        relPath: 'photo.png',
        source: { kind: 'file', handle, size: PNG.byteLength },
        exactName: 'photo.png',
      })
      .finally(() => handle.close());

    expect(result).toMatchObject({ kind: 'published', relPath: 'photo.png', sha256: sha256(PNG) });
    expect(readFileSync(join(folder, 'photo.png'))).toEqual(PNG);
    expect(readFileSync(source)).toEqual(PNG);
  });

  test('two concurrent drops under the same name produce two files that keep their own bytes', async () => {
    const publisher = createAssetPublisher();
    const results = await Promise.all([
      publisher.publish({
        folder,
        relPath: 'shot.png',
        source: { kind: 'bytes', bytes: PNG },
        exactName: 'shot.png',
      }),
      publisher.publish({
        folder,
        relPath: 'shot.png',
        source: { kind: 'bytes', bytes: OTHER_PNG },
        exactName: 'shot.png',
      }),
    ]);

    const paths = results.map((result) =>
      result.kind === 'published' ? result.relPath : result.kind,
    );
    expect([...paths].sort()).toEqual(['shot-1.png', 'shot.png']);
    expect(readdirSync(folder).sort()).toEqual(['shot-1.png', 'shot.png']);
    for (const result of results) {
      if (result.kind !== 'published') throw new Error(`unexpected ${result.kind}`);
      expect(sha256(readFileSync(join(folder, result.relPath)))).toBe(result.sha256);
    }
  });

  test('re-dropping identical bytes under the same name links the existing file and writes nothing', async () => {
    const publisher = createAssetPublisher();
    const first = await publisher.publish({
      folder,
      relPath: 'img/photo.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'photo.png',
    });
    const second = await publisher.publish({
      folder,
      relPath: 'img/photo.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'photo.png',
    });

    expect(first).toMatchObject({ kind: 'published', relPath: 'img/photo.png' });
    expect(second).toMatchObject({
      kind: 'deduped',
      relPath: 'img/photo.png',
      sha256: sha256(PNG),
    });
    expect(readdirSync(join(folder, 'img'))).toEqual(['photo.png']);
  });

  test('a name taken by different bytes walks to the next free name and leaves the occupant untouched', async () => {
    writeFileSync(join(folder, 'photo.png'), OTHER_PNG);
    writeFileSync(join(folder, 'photo-1.png'), Buffer.from('not a png'));

    const result = await createAssetPublisher().publish({
      folder,
      relPath: 'photo.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'photo.png',
    });

    expect(result).toMatchObject({ kind: 'published', relPath: 'photo-2.png' });
    expect(readFileSync(join(folder, 'photo.png'))).toEqual(OTHER_PNG);
    expect(readFileSync(join(folder, 'photo-2.png'))).toEqual(PNG);
  });

  test('identical bytes met under a suffixed name are never reused: the walk goes on to the next free name', async () => {
    writeFileSync(join(folder, 'photo.png'), OTHER_PNG);
    writeFileSync(join(folder, 'photo-1.png'), PNG);

    const result = await createAssetPublisher().publish({
      folder,
      relPath: 'photo.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'photo.png',
    });

    expect(result).toMatchObject({
      kind: 'published',
      relPath: 'photo-2.png',
      sha256: sha256(PNG),
    });
    expect(readFileSync(join(folder, 'photo.png'))).toEqual(OTHER_PNG);
    expect(readFileSync(join(folder, 'photo-1.png'))).toEqual(PNG);
    expect(readFileSync(join(folder, 'photo-2.png'))).toEqual(PNG);
  });

  test('a write with no exact name never reuses the identical bytes already at its name', async () => {
    writeFileSync(join(folder, 'pasted-20261005-123456.png'), PNG);

    const result = await createAssetPublisher().publish({
      folder,
      relPath: 'pasted-20261005-123456.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: null,
    });

    expect(result).toMatchObject({ kind: 'published', relPath: 'pasted-20261005-123456-1.png' });
    expect(readdirSync(folder).sort()).toEqual([
      'pasted-20261005-123456-1.png',
      'pasted-20261005-123456.png',
    ]);
  });

  test('identical bytes at the exact name are linked even when a new file would land under another name', async () => {
    mkdirSync(join(folder, 'img'));
    writeFileSync(join(folder, 'img', 'Image.png'), PNG);

    const result = await createAssetPublisher().publish({
      folder,
      relPath: 'img/pasted-20261005-123456.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'image.png',
    });

    expect(result).toMatchObject({
      kind: 'deduped',
      relPath: 'img/Image.png',
      sha256: sha256(PNG),
    });
    expect(readdirSync(join(folder, 'img'))).toEqual(['Image.png']);
  });

  test('a new file landing under another name than the exact name never reuses the identical bytes it meets there', async () => {
    writeFileSync(join(folder, 'image.png'), OTHER_PNG);
    writeFileSync(join(folder, 'pasted-20261005-123456.png'), PNG);

    const result = await createAssetPublisher().publish({
      folder,
      relPath: 'pasted-20261005-123456.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'image.png',
    });

    expect(result).toMatchObject({ kind: 'published', relPath: 'pasted-20261005-123456-1.png' });
    expect(readFileSync(join(folder, 'image.png'))).toEqual(OTHER_PNG);
    expect(readFileSync(join(folder, 'pasted-20261005-123456-1.png'))).toEqual(PNG);
  });

  test('a name differing only in case is a clash: different bytes walk on, identical bytes link the occupant', async () => {
    writeFileSync(join(folder, 'photo.png'), OTHER_PNG);
    writeFileSync(join(folder, 'shot.png'), PNG);
    const publisher = createAssetPublisher();

    const walked = await publisher.publish({
      folder,
      relPath: 'Photo.PNG',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'Photo.PNG',
    });
    const linked = await publisher.publish({
      folder,
      relPath: 'Shot.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'Shot.png',
    });

    expect(walked).toMatchObject({ kind: 'published', relPath: 'Photo-1.PNG' });
    expect(readFileSync(join(folder, 'photo.png'))).toEqual(OTHER_PNG);
    expect(linked).toMatchObject({ kind: 'deduped', relPath: 'shot.png' });
    expect(readdirSync(folder).sort()).toEqual(['Photo-1.PNG', 'photo.png', 'shot.png']);
  });

  test('a published file is flushed to disk before it takes its name, and its folder is flushed after the name lands', async () => {
    const target = join(folder, 'notes/pasted.png');
    const steps: string[] = [];
    const targetState = () => (existsSync(target) ? 'present' : 'absent');
    const publisher = createAssetPublisher({
      syncFile: async (abs) => {
        const name = ATOMIC_TEMP_PATH_RE.test(basename(abs)) ? 'the staged copy' : basename(abs);
        steps.push(
          `flush ${name} of ${readFileSync(abs).byteLength} bytes, target ${targetState()}`,
        );
      },
      link: (existingPath, newPath) => {
        steps.push(`publish ${relative(folder, newPath)}`);
        linkSync(existingPath, newPath);
      },
      syncDirectory: async (abs) => {
        steps.push(`flush folder ${relative(folder, abs)}, target ${targetState()}`);
      },
    });

    const result = await publisher.publish({
      folder,
      relPath: 'notes/pasted.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'pasted.png',
    });

    expect(result).toMatchObject({ kind: 'published', relPath: 'notes/pasted.png' });
    expect(steps).toEqual([
      `flush the staged copy of ${PNG.byteLength} bytes, target absent`,
      `publish ${join('notes', 'pasted.png')}`,
      'flush folder notes, target present',
    ]);
  });

  test('re-dropping identical bytes flushes the staged copy but publishes nothing, so no folder flush is owed', async () => {
    writeFileSync(join(folder, 'photo.png'), PNG);
    const steps: string[] = [];
    const publisher = createAssetPublisher({
      syncFile: async () => {
        steps.push('flush file');
      },
      syncDirectory: async () => {
        steps.push('flush folder');
      },
    });

    const result = await publisher.publish({
      folder,
      relPath: 'photo.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'photo.png',
    });

    expect(result).toMatchObject({ kind: 'deduped', relPath: 'photo.png' });
    expect(steps).toEqual(['flush file']);
  });

  test('a staged copy the disk will not flush is a disk refusal: nothing takes the name and no copy is left behind', async () => {
    const result = await createAssetPublisher({
      syncFile: async () => {
        throw Object.assign(new Error('input/output error'), { code: 'EIO' });
      },
    }).publish({
      folder,
      relPath: 'img/photo.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'photo.png',
    });

    expect(result).toEqual({ kind: 'refused', reason: 'disk', code: 'EIO' });
    expect(readdirSync(join(folder, 'img'))).toEqual([]);
  });

  test('a folder that refuses to be flushed still publishes the file it already holds', async () => {
    const result = await createAssetPublisher({
      syncDirectory: async () => {
        throw Object.assign(new Error('operation not supported'), { code: 'ENOTSUP' });
      },
    }).publish({
      folder,
      relPath: 'photo.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'photo.png',
    });

    expect(result).toMatchObject({ kind: 'published', relPath: 'photo.png' });
    expect(readdirSync(folder)).toEqual(['photo.png']);
    expect(readFileSync(join(folder, 'photo.png'))).toEqual(PNG);
  });

  test('by default the disk is asked to flush the staged copy before the name lands and the folder after, except on Windows where folders cannot be flushed', async () => {
    const target = join(folder, 'nested/deeper/photo.png');
    const probe = await open(join(root, 'probe'), 'w');
    const fileHandle = Object.getPrototypeOf(probe) as { sync(): Promise<void> };
    await probe.close();
    const realSync = fileHandle.sync;
    const flushes: string[] = [];
    const spy = vi.spyOn(fileHandle, 'sync').mockImplementation(function (this: unknown) {
      flushes.push(existsSync(target) ? 'after the name landed' : 'before the name landed');
      return realSync.call(this);
    });
    try {
      const result = await createAssetPublisher().publish({
        folder,
        relPath: 'nested/deeper/photo.png',
        source: { kind: 'bytes', bytes: PNG },
        exactName: 'photo.png',
      });

      expect(result).toMatchObject({ kind: 'published', relPath: 'nested/deeper/photo.png' });
      expect(readFileSync(target)).toEqual(PNG);
      expect(flushes).toEqual(
        process.platform === 'win32'
          ? ['before the name landed']
          : ['before the name landed', 'after the name landed'],
      );
    } finally {
      spy.mockRestore();
    }
  });

  test('a crash between staging and publish leaves only a copy named by the shared atomic temp rule', async () => {
    const snapshot = join(root, 'staged-snapshot');
    let stagedAt: string | null = null;
    const crashed = createAssetPublisher({
      link: (existingPath) => {
        stagedAt = existingPath;
        copyFileSync(existingPath, snapshot);
        throw new Error('simulated crash before publish');
      },
    });

    await crashed.publish({
      folder,
      relPath: 'img/photo.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'photo.png',
    });
    if (stagedAt === null) throw new Error('the publisher never reached the publish step');
    copyFileSync(snapshot, stagedAt);

    const left = readdirSync(join(folder, 'img'));
    expect(left).toEqual([basename(stagedAt)]);
    expect(ATOMIC_TEMP_PATH_RE.test(left[0] as string)).toBe(true);
    expect(readFileSync(stagedAt)).toEqual(PNG);
  });

  test.each([
    ['a parent traversal', '../escape.png'],
    ['a deeper traversal', 'img/../../escape.png'],
    ['an absolute path', '/tmp/escape.png'],
    ['a bare dot-dot name', 'img/..'],
  ])('%s is refused without writing anything', async (_label, relPath) => {
    const result = await createAssetPublisher().publish({
      folder,
      relPath,
      source: { kind: 'bytes', bytes: PNG },
      exactName: basename(relPath),
    });

    expect(result).toEqual({ kind: 'refused', reason: 'path-escape' });
    expect(readdirSync(root)).toEqual(['bound']);
    expect(readdirSync(folder)).toEqual([]);
  });

  test('a target folder that is a symlink is refused whether it points outside the bound folder or inside it', async () => {
    const outside = join(root, 'outside');
    mkdirSync(outside);
    mkdirSync(join(folder, 'real'));
    symlinkSync(outside, join(folder, 'out-link'));
    symlinkSync(join(folder, 'real'), join(folder, 'in-link'));
    const publisher = createAssetPublisher();

    for (const relPath of ['out-link/photo.png', 'in-link/photo.png']) {
      const result = await publisher.publish({
        folder,
        relPath,
        source: { kind: 'bytes', bytes: PNG },
        exactName: basename(relPath),
      });
      expect(result).toEqual({ kind: 'refused', reason: 'path-escape' });
    }
    expect(readdirSync(outside)).toEqual([]);
    expect(readdirSync(join(folder, 'real'))).toEqual([]);
  });

  test('a bound folder that no longer exists is refused and not recreated', async () => {
    rmSync(folder, { recursive: true });

    const result = await createAssetPublisher().publish({
      folder,
      relPath: 'img/photo.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'photo.png',
    });

    expect(result).toEqual({ kind: 'refused', reason: 'folder-missing' });
    expect(existsSync(folder)).toBe(false);
  });

  test('a bound folder swapped for a symlink after bind is refused as missing and nothing lands where the link points', async () => {
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    renameSync(folder, `${folder}-moved`);
    const publisher = createAssetPublisher();

    for (const target of [elsewhere, `${folder}-moved`]) {
      symlinkSync(target, folder);
      const result = await publisher.publish({
        folder,
        relPath: 'img/photo.png',
        source: { kind: 'bytes', bytes: PNG },
        exactName: 'photo.png',
      });
      expect(result).toEqual({ kind: 'refused', reason: 'folder-missing' });
      unlinkSync(folder);
    }
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(readdirSync(`${folder}-moved`)).toEqual([]);
  });

  test('a bound path that now resolves elsewhere through a symlinked parent is refused as missing', async () => {
    symlinkSync(root, join(root, 'alias'));

    const result = await createAssetPublisher().publish({
      folder: join(root, 'alias', 'bound'),
      relPath: 'img/photo.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'photo.png',
    });

    expect(result).toEqual({ kind: 'refused', reason: 'folder-missing' });
    expect(readdirSync(folder)).toEqual([]);
  });

  test('a dropped file that cannot be read is a logged disk refusal and leaves nothing behind', async () => {
    const unreadable = join(root, 'Desktop photo.png');
    mkdirSync(unreadable);
    const handle = await open(unreadable, 'r');

    const result = await createAssetPublisher()
      .publish({
        folder,
        relPath: 'img/photo.png',
        source: { kind: 'file', handle, size: PNG.byteLength },
        exactName: 'photo.png',
      })
      .finally(() => handle.close());

    expect(result).toEqual({ kind: 'refused', reason: 'disk', code: 'EISDIR' });
    expect(readdirSync(join(folder, 'img'))).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(
      { operation: 'stage', code: 'EISDIR' },
      expect.any(String),
    );
  });

  test('a disk refusal at publish is logged with the operation and its errno code', async () => {
    const result = await createAssetPublisher({
      link: () => {
        throw Object.assign(new Error('read-only volume'), { code: 'EROFS' });
      },
    }).publish({
      folder,
      relPath: 'photo.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'photo.png',
    });

    expect(result).toEqual({ kind: 'refused', reason: 'disk', code: 'EROFS' });
    expect(log.warn).toHaveBeenCalledWith(
      { operation: 'place', code: 'EROFS' },
      expect.any(String),
    );
    expect(log.error).not.toHaveBeenCalled();
  });

  test('an exception that is not a disk error is logged apart from errno refusals', async () => {
    const bug = new TypeError('naming bug');
    const result = await createAssetPublisher({
      link: () => {
        throw bug;
      },
    }).publish({
      folder,
      relPath: 'photo.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'photo.png',
    });

    expect(result).toEqual({ kind: 'refused', reason: 'disk', code: undefined });
    expect(log.error).toHaveBeenCalledWith({ operation: 'place', err: bug }, expect.any(String));
    expect(log.warn).not.toHaveBeenCalled();
  });
});

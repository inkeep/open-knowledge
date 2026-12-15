import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { withStubbedPlatform } from '../platform-stub.test-helper.ts';
import { reclaimRecordedPublishCopies } from '../upload-staging.ts';
import { LocalAssetStore } from './local-asset-store.ts';
import type { AssetSource, OneShotAssetSource, RestartableAssetSource } from './providers.ts';

const injected = vi.hoisted(() => ({
  linkErrno: undefined as string | undefined,
  crossDeviceStagingRoot: undefined as string | undefined,
  copyFileErrno: undefined as string | undefined,
  copyFilePartialBytes: undefined as string | undefined,
  realpathErrno: undefined as string | undefined,
  mkdirErrno: undefined as string | undefined,
  mkdirErrnoUnder: undefined as string | undefined,
  openErrnoAt: undefined as string | undefined,
  unlinkErrno: undefined as string | undefined,
  unlinkErrnoUnder: undefined as string | undefined,
  writeFileErrno: undefined as string | undefined,
  writeFileErrnoUnder: undefined as string | undefined,
  warnings: [] as Array<Record<string, unknown>>,
}));

function injectedError(code: string): NodeJS.ErrnoException {
  const err = new Error(`injected ${code}`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: actual,
    mkdirSync: (target: string, options?: Parameters<typeof actual.mkdirSync>[1]) => {
      if (
        injected.mkdirErrno !== undefined &&
        injected.mkdirErrnoUnder !== undefined &&
        String(target).startsWith(injected.mkdirErrnoUnder)
      ) {
        throw injectedError(injected.mkdirErrno);
      }
      return actual.mkdirSync(target, options);
    },
    unlinkSync: (target: string) => {
      if (
        injected.unlinkErrno !== undefined &&
        injected.unlinkErrnoUnder !== undefined &&
        String(target).startsWith(injected.unlinkErrnoUnder)
      ) {
        throw injectedError(injected.unlinkErrno);
      }
      return actual.unlinkSync(target);
    },
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      if (
        injected.writeFileErrno !== undefined &&
        injected.writeFileErrnoUnder !== undefined &&
        String(args[0]).startsWith(injected.writeFileErrnoUnder)
      ) {
        throw injectedError(injected.writeFileErrno);
      }
      return actual.writeFileSync(...args);
    },
    linkSync: (existingPath: string, newPath: string) => {
      if (injected.linkErrno !== undefined) throw injectedError(injected.linkErrno);
      if (
        injected.crossDeviceStagingRoot !== undefined &&
        existingPath.startsWith(injected.crossDeviceStagingRoot)
      ) {
        throw injectedError('EXDEV');
      }
      actual.linkSync(existingPath, newPath);
    },
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    default: actual,
    copyFile: async (from: string, to: string, mode?: number) => {
      if (injected.copyFileErrno !== undefined) {
        if (injected.copyFilePartialBytes !== undefined) {
          writeFileSync(to, injected.copyFilePartialBytes);
        }
        throw injectedError(injected.copyFileErrno);
      }
      return actual.copyFile(from, to, mode);
    },
    realpath: async (path: string) => {
      if (injected.realpathErrno !== undefined) throw injectedError(injected.realpathErrno);
      return actual.realpath(path);
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      if (String(args[0]) === injected.openErrnoAt) throw injectedError('EIO');
      return actual.open(...args);
    },
  };
});

vi.mock('../logger.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../logger.ts')>();
  return {
    ...actual,
    getLogger: (name: string) => {
      const real = actual.getLogger(name);
      return Object.assign(Object.create(real) as typeof real, {
        warn: (data: Record<string, unknown>, message?: string) => {
          injected.warnings.push(data);
          real.warn(data, message);
        },
      });
    },
  };
});

function webStream(bytes: Buffer): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(bytes));
      controller.close();
    },
  });
}

const backslashIsAFilenameChar = process.platform !== 'win32';

const canObservePosixPermissionDenial = process.platform !== 'win32' && process.getuid?.() !== 0;

const OUT_OF_ROOT_BYTES = Buffer.from('bytes that live outside the content root');

function failingStream(prefix: Buffer): ReadableStream<Uint8Array> {
  let delivered = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (delivered) {
        controller.error(new Error('the source went away mid-stream'));
        return;
      }
      delivered = true;
      controller.enqueue(new Uint8Array(prefix));
    },
  });
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

describe('LocalAssetStore', () => {
  let root: string;
  let contentDir: string;
  let stagingDir: string;
  let uploadStagingDir: string;
  let outsideDir: string;
  let store: LocalAssetStore;

  function stage(name: string, bytes: Buffer): string {
    const path = join(stagingDir, name);
    writeFileSync(path, bytes);
    return path;
  }

  function restartable(bytes: Buffer, tempPath?: string): RestartableAssetSource {
    return {
      kind: 'restartable',
      byteLength: bytes.length,
      contentType: 'image/png',
      sha256: sha256(bytes),
      tempPath,
      openStream: () => webStream(bytes),
    };
  }

  function oneShot(bytes: Buffer): OneShotAssetSource {
    return {
      kind: 'one-shot',
      byteLength: bytes.length,
      contentType: 'image/png',
      stream: webStream(bytes),
    };
  }

  function contentEntries(): string[] {
    return readdirSync(contentDir)
      .filter((entry) => entry !== '.openknowledge')
      .sort();
  }

  function stagedTempfiles(): string[] {
    return existsSync(uploadStagingDir) ? readdirSync(uploadStagingDir) : [];
  }

  beforeEach(() => {
    root = mkdtempSync(resolve(tmpdir(), 'ok-local-asset-store-'));
    contentDir = join(root, 'content');
    stagingDir = join(root, 'staging');
    uploadStagingDir = join(root, 'brain', 'local', 'tmp');
    outsideDir = join(root, 'outside');
    mkdirSync(contentDir);
    mkdirSync(stagingDir);
    mkdirSync(outsideDir);
    store = new LocalAssetStore({ contentDir, uploadStagingDir });
    injected.linkErrno = undefined;
    injected.crossDeviceStagingRoot = undefined;
    injected.copyFileErrno = undefined;
    injected.copyFilePartialBytes = undefined;
    injected.realpathErrno = undefined;
    injected.mkdirErrno = undefined;
    injected.mkdirErrnoUnder = undefined;
    injected.openErrnoAt = undefined;
    injected.unlinkErrno = undefined;
    injected.unlinkErrnoUnder = undefined;
    injected.writeFileErrno = undefined;
    injected.writeFileErrnoUnder = undefined;
    injected.warnings.length = 0;
  });

  afterEach(() => {
    injected.linkErrno = undefined;
    injected.crossDeviceStagingRoot = undefined;
    injected.copyFileErrno = undefined;
    injected.copyFilePartialBytes = undefined;
    injected.realpathErrno = undefined;
    injected.mkdirErrno = undefined;
    injected.mkdirErrnoUnder = undefined;
    injected.openErrnoAt = undefined;
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  test('put lands the staged bytes at the requested path and creates missing directories', async () => {
    const bytes = Buffer.from('staged asset payload');
    const result = await store.put('docs/nested/photo.png', restartable(bytes, stage('t1', bytes)));

    expect(result).toEqual({ ok: true });
    expect(readFileSync(join(contentDir, 'docs', 'nested', 'photo.png')).equals(bytes)).toBe(true);
  });

  test('a one-shot put stages inside the swept temp dir, never beside the destination', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    let delivered = false;
    const bytes = Buffer.from('one-shot bytes staged out of the content tree');
    const gatedPut = store.put('docs/gated.png', {
      kind: 'one-shot',
      byteLength: bytes.byteLength,
      contentType: 'image/png',
      stream: new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (delivered) {
            await gate;
            controller.close();
            return;
          }
          delivered = true;
          controller.enqueue(new Uint8Array(bytes));
        },
      }),
    });

    await vi.waitFor(() => {
      const staged = stagedTempfiles().filter((entry) => entry.startsWith('upload-'));
      if (staged.length !== 1)
        throw new Error(`expected one staged tempfile, saw ${staged.length}`);
    });
    expect(readdirSync(join(contentDir, 'docs'))).toEqual([]);

    release();
    expect(await gatedPut).toEqual({ ok: true });
    expect(stagedTempfiles()).toEqual([]);
    expect(readFileSync(join(contentDir, 'docs', 'gated.png')).equals(bytes)).toBe(true);
  });

  test('put lands bytes from a one-shot stream when no staged temp file is offered', async () => {
    const bytes = Buffer.from('one-shot asset payload');
    const result = await store.put('docs/stream.png', oneShot(bytes));

    expect(result).toEqual({ ok: true });
    expect(readFileSync(join(contentDir, 'docs', 'stream.png')).equals(bytes)).toBe(true);
  });

  test('put refuses with exists at an occupied path and leaves the occupant untouched', async () => {
    const occupant = Buffer.from('the file that was already there');
    writeFileSync(join(contentDir, 'photo.png'), occupant);
    const incoming = Buffer.from('a different payload entirely');

    const result = await store.put('photo.png', restartable(incoming, stage('t2', incoming)));

    expect(result).toEqual({ ok: false, reason: 'exists' });
    expect(readFileSync(join(contentDir, 'photo.png')).equals(occupant)).toBe(true);
  });

  test('head reports the byte length of a present file and null for a missing one', async () => {
    const bytes = Buffer.alloc(137, 0x7a);
    writeFileSync(join(contentDir, 'sized.png'), bytes);

    expect(await store.head('sized.png')).toEqual({ byteLength: 137 });
    expect(await store.head('absent.png')).toBeNull();
  });

  test('delete is idempotent: the second call on the same path still succeeds', async () => {
    writeFileSync(join(contentDir, 'doomed.png'), Buffer.from('bytes'));

    expect(await store.delete('doomed.png')).toEqual({ ok: true });
    expect(await store.head('doomed.png')).toBeNull();
    expect(await store.delete('doomed.png')).toEqual({ ok: true });
  });

  test('get streams the whole file with its canonical content-relative path', async () => {
    const bytes = Buffer.from('0123456789abcdef');
    mkdirSync(join(contentDir, 'docs'));
    writeFileSync(join(contentDir, 'docs', 'data.png'), bytes);

    const result = await store.get('docs/data.png');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.byteLength).toBe(bytes.length);
    expect(result.path).toBe('docs/data.png');
    expect((await buffer(result.stream)).equals(bytes)).toBe(true);
  });

  test('get with a range streams exactly that slice while reporting the total byte length', async () => {
    const bytes = Buffer.from('0123456789abcdef');
    writeFileSync(join(contentDir, 'data.png'), bytes);

    const result = await store.get('data.png', { range: { start: 4, end: 9 } });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.byteLength).toBe(bytes.length);
    expect((await buffer(result.stream)).toString()).toBe('456789');
  });

  test('get refuses a missing path with not-found rather than a bare null', async () => {
    expect(await store.get('absent.png')).toEqual({ ok: false, reason: 'not-found' });
  });

  test.skipIf(process.platform === 'win32')(
    'get refuses a Unix-domain socket at an asset path with not-found',
    async () => {
      const server = createServer();
      onTestFinished(async () => {
        if (!server.listening) return;
        await new Promise<void>((done) => server.close(() => done()));
      });
      server.listen(join(contentDir, 'socket.png'));
      await once(server, 'listening');

      expect(await store.get('socket.png')).toEqual({ ok: false, reason: 'not-found' });
    },
  );

  test.each([
    ['ENOSPC', 'storage-full'],
    ['EDQUOT', 'storage-full'],
    ['EROFS', 'storage-readonly'],
    ['EACCES', 'storage-readonly'],
    ['EPERM', 'storage-readonly'],
    ['EIO', 'storage-error'],
  ])('a %s failure during finalize maps to %s inside the store', async (code, reason) => {
    const bytes = Buffer.from('payload aimed at a failing link');
    injected.linkErrno = code;

    const result = await store.put('photo.png', restartable(bytes, stage('t3', bytes)));

    expect(result).toEqual({ ok: false, reason });
  });

  test('a cross-device staging root finalizes by copy and still lands the exact bytes', async () => {
    const bytes = Buffer.from('bytes that must cross a device boundary intact');
    injected.crossDeviceStagingRoot = stagingDir;

    const result = await store.put('docs/moved.png', restartable(bytes, stage('t4', bytes)));

    expect(result).toEqual({ ok: true });
    expect(readFileSync(join(contentDir, 'docs', 'moved.png')).equals(bytes)).toBe(true);
  });

  test('a cross-device finalize keeps create-if-absent: an occupied path still refuses', async () => {
    const occupant = Buffer.from('the byte sequence already at the destination');
    writeFileSync(join(contentDir, 'photo.png'), occupant);
    injected.crossDeviceStagingRoot = stagingDir;

    const bytes = Buffer.from('an incoming payload of a different length entirely');
    const result = await store.put('photo.png', restartable(bytes, stage('t5', bytes)));

    expect(result).toEqual({ ok: false, reason: 'exists' });
    expect(readFileSync(join(contentDir, 'photo.png')).equals(occupant)).toBe(true);
    expect(contentEntries()).toEqual(['photo.png']);
    expect(stagedTempfiles()).toEqual([]);
  });

  test('a staged-tempfile cleanup the filesystem refuses reports under the store namespace', async () => {
    const bytes = Buffer.from('bytes whose staged copy cannot be removed afterwards');
    injected.unlinkErrnoUnder = uploadStagingDir;
    injected.unlinkErrno = 'EPERM';

    const result = await store.put('docs/kept.png', oneShot(bytes));

    expect(result).toEqual({ ok: true });
    expect(injected.warnings).toContainEqual(
      expect.objectContaining({ event: 'asset.store.cleanup-failed', code: 'EPERM' }),
    );
    expect(injected.warnings.map((entry) => String(entry.event))).not.toContain(
      'asset.staging.cleanup-failed',
    );
  });

  test('a cross-device copy that dies after writing part of the temp cleans that temp up', async () => {
    const bytes = Buffer.from('bytes that never finish crossing the device boundary');
    injected.crossDeviceStagingRoot = stagingDir;
    injected.copyFilePartialBytes = 'a truncated prefix of the payload';
    injected.copyFileErrno = 'EIO';

    const result = await store.put('docs/torn.png', restartable(bytes, stage('t6', bytes)));

    expect(result).toEqual({ ok: false, reason: 'storage-error' });
    expect(existsSync(join(contentDir, 'docs', 'torn.png'))).toBe(false);
    expect(contentEntries()).toEqual(['docs']);
    expect(readdirSync(join(contentDir, 'docs'))).toEqual([]);
    expect(stagedTempfiles()).toEqual([]);
    expect(injected.warnings).toContainEqual(
      expect.objectContaining({ event: 'asset.store.restage-copy-failed', code: 'EIO' }),
    );
  });

  test('a Cloud folder on another volume than its home state lands the upload', async () => {
    const home = join(root, 'home');
    mkdirSync(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    const stagingInHome = join(home, '.openknowledge-cloud', 'brains', 'brain', 'local', 'tmp');
    const cloud = new LocalAssetStore({ contentDir, uploadStagingDir: stagingInHome });
    injected.crossDeviceStagingRoot = home;
    const bytes = Buffer.from('a picture attached to a folder on a second volume');

    const result = await cloud.put('notes/pic.png', oneShot(bytes));

    expect(result).toEqual({ ok: true });
    expect(readFileSync(join(contentDir, 'notes', 'pic.png')).equals(bytes)).toBe(true);
    expect(readdirSync(join(contentDir, 'notes'))).toEqual(['pic.png']);
    expect(contentEntries()).toEqual(['notes']);
    expect(readdirSync(stagingInHome)).toEqual([]);
  });

  test('a cross-device finalize restages beside the destination and leaves no temp there', async () => {
    injected.crossDeviceStagingRoot = stagingDir;
    const bytes = Buffer.from('bytes restaged onto the destination filesystem');

    const result = await store.put('docs/restaged.png', restartable(bytes, stage('t7', bytes)));

    expect(result).toEqual({ ok: true });
    expect(readFileSync(join(contentDir, 'docs', 'restaged.png')).equals(bytes)).toBe(true);
    expect(readdirSync(join(contentDir, 'docs'))).toEqual(['restaged.png']);
    expect(existsSync(join(contentDir, '.openknowledge'))).toBe(false);
    expect(stagedTempfiles()).toEqual([]);
  });

  test('a restaged copy the filesystem would not remove survives a failed open and is reclaimed on the open after, and nothing else is', async () => {
    injected.crossDeviceStagingRoot = stagingDir;
    injected.unlinkErrnoUnder = contentDir;
    injected.unlinkErrno = 'EPERM';
    const bytes = Buffer.from('bytes whose restaged copy outlives the upload');

    const result = await store.put('docs/kept-copy.png', restartable(bytes, stage('t8', bytes)));

    expect(result).toEqual({ ok: true });
    const leftover = readdirSync(join(contentDir, 'docs')).filter(
      (name) => name !== 'kept-copy.png',
    );
    expect(leftover).toHaveLength(1);
    expect(stagedTempfiles()).toHaveLength(1);

    const record = stagedTempfiles();
    reclaimRecordedPublishCopies(uploadStagingDir, contentDir);
    expect({
      docs: readdirSync(join(contentDir, 'docs')).sort(),
      records: stagedTempfiles(),
    }).toEqual({ docs: [...leftover, 'kept-copy.png'].sort(), records: record });

    injected.unlinkErrno = undefined;
    injected.unlinkErrnoUnder = undefined;
    reclaimRecordedPublishCopies(uploadStagingDir, contentDir);

    expect(readdirSync(join(contentDir, 'docs'))).toEqual(['kept-copy.png']);
    expect(readFileSync(join(contentDir, 'docs', 'kept-copy.png')).equals(bytes)).toBe(true);
    expect(stagedTempfiles()).toEqual([]);
  });

  test('a cross-device upload whose copy cannot be recorded is refused before anything lands beside its destination', async () => {
    injected.crossDeviceStagingRoot = stagingDir;
    const bytes = Buffer.from('bytes whose restage cannot be recorded');
    const staged = stage('t11', bytes);
    injected.writeFileErrnoUnder = uploadStagingDir;
    injected.writeFileErrno = 'EIO';

    const result = await store.put('docs/unrecorded.png', restartable(bytes, staged));

    expect(result).toEqual({ ok: false, reason: 'storage-error' });
    expect(injected.warnings).toContainEqual(
      expect.objectContaining({ event: 'asset.store.publish-record-failed', code: 'EIO' }),
    );
    expect(readdirSync(join(contentDir, 'docs'))).toEqual([]);
    expect(stagedTempfiles()).toEqual([]);
  });

  test('an open while the attachment drive is detached leaves the restaged copy for the open after it returns', async () => {
    injected.crossDeviceStagingRoot = stagingDir;
    injected.unlinkErrnoUnder = contentDir;
    injected.unlinkErrno = 'EPERM';
    const bytes = Buffer.from('bytes whose restaged copy waits on a detached drive');
    const result = await store.put('docs/offline.png', restartable(bytes, stage('t9', bytes)));
    injected.unlinkErrno = undefined;
    injected.unlinkErrnoUnder = undefined;
    const mountPoint = join(contentDir, 'docs');
    const detachedDrive = join(root, 'detached-drive');
    const copiesOnDrive = readdirSync(mountPoint).filter((name) => name !== 'offline.png');

    renameSync(mountPoint, detachedDrive);
    mkdirSync(mountPoint);
    reclaimRecordedPublishCopies(uploadStagingDir, contentDir);
    rmdirSync(mountPoint);
    renameSync(detachedDrive, mountPoint);
    reclaimRecordedPublishCopies(uploadStagingDir, contentDir);

    expect({ result, copiesOnDrive: copiesOnDrive.length }).toEqual({
      result: { ok: true },
      copiesOnDrive: 1,
    });
    expect(readdirSync(mountPoint)).toEqual(['offline.png']);
    expect(readFileSync(join(mountPoint, 'offline.png')).equals(bytes)).toBe(true);
    expect(stagedTempfiles()).toEqual([]);
  });

  test('a restage the attachment drive vanished under is reclaimed on the open after the drive returns', async () => {
    injected.crossDeviceStagingRoot = stagingDir;
    injected.copyFilePartialBytes = 'a prefix written before the drive went away';
    injected.copyFileErrno = 'EIO';
    injected.unlinkErrnoUnder = contentDir;
    injected.unlinkErrno = 'ENOENT';
    const bytes = Buffer.from('bytes whose restage loses its drive mid-copy');

    const result = await store.put('docs/yanked.png', restartable(bytes, stage('t10', bytes)));
    injected.copyFileErrno = undefined;
    injected.copyFilePartialBytes = undefined;
    injected.unlinkErrno = undefined;
    injected.unlinkErrnoUnder = undefined;
    const copiesOnReturnedDrive = readdirSync(join(contentDir, 'docs')).length;
    reclaimRecordedPublishCopies(uploadStagingDir, contentDir);

    expect({ result, copiesOnReturnedDrive }).toEqual({
      result: { ok: false, reason: 'storage-error' },
      copiesOnReturnedDrive: 1,
    });
    expect(readdirSync(join(contentDir, 'docs'))).toEqual([]);
    expect(stagedTempfiles()).toEqual([]);
  });

  test('an open retires the record of a restage whose copy never reached the attached drive', async () => {
    injected.crossDeviceStagingRoot = stagingDir;
    injected.copyFileErrno = 'EACCES';
    const bytes = Buffer.from('bytes the destination drive refused to take');

    const result = await store.put('docs/refused.png', restartable(bytes, stage('t11', bytes)));
    injected.copyFileErrno = undefined;
    reclaimRecordedPublishCopies(uploadStagingDir, contentDir);

    expect(result).toEqual({ ok: false, reason: 'storage-readonly' });
    expect(readdirSync(join(contentDir, 'docs'))).toEqual([]);
    expect(stagedTempfiles()).toEqual([]);
  });

  test('a non-ENOENT realpath failure answers storage-error and warns', async () => {
    const bytes = Buffer.from('bytes whose canonicalization fails');
    writeFileSync(join(contentDir, 'photo.png'), bytes);
    injected.warnings.length = 0;
    injected.realpathErrno = 'EACCES';

    const got = await store.get('photo.png');

    expect(got).toEqual({ ok: false, reason: 'storage-error' });
    expect(injected.warnings).toContainEqual(
      expect.objectContaining({ event: 'asset.store.canonicalization-failed', code: 'EACCES' }),
    );
  });

  test('findDuplicate returns the same-bytes sibling in the directory', async () => {
    const bytes = Buffer.from('a payload with a twin on disk');
    mkdirSync(join(contentDir, 'docs'));
    writeFileSync(join(contentDir, 'docs', 'twin.png'), bytes);
    writeFileSync(join(contentDir, 'docs', 'other.png'), Buffer.alloc(bytes.length, 0x01));

    const hit = await store.findDuplicate('docs', {
      byteLength: bytes.length,
      sha256: sha256(bytes),
    });

    expect(hit).toBe('twin.png');
  });

  test('findDuplicate returns null when no sibling matches the bytes', async () => {
    const bytes = Buffer.from('a payload with no twin on disk');
    mkdirSync(join(contentDir, 'docs'));
    writeFileSync(join(contentDir, 'docs', 'other.png'), Buffer.alloc(bytes.length, 0x02));

    const miss = await store.findDuplicate('docs', {
      byteLength: bytes.length,
      sha256: sha256(bytes),
    });

    expect(miss).toBeNull();
  });

  describe('atomic create-if-absent', () => {
    test('two concurrent puts at one path yield exactly one success and one exists refusal', async () => {
      const firstBytes = Buffer.from('payload carried by the first writer');
      const secondBytes = Buffer.from('a wholly different second payload!!');

      const [first, second] = await Promise.all([
        store.put('shot.png', restartable(firstBytes, stage('race-1', firstBytes))),
        store.put('shot.png', restartable(secondBytes, stage('race-2', secondBytes))),
      ]);

      expect([first, second].filter((result) => result.ok)).toHaveLength(1);
      expect([first, second].filter((result) => !result.ok)).toEqual([
        { ok: false, reason: 'exists' },
      ]);

      const landed = readFileSync(join(contentDir, 'shot.png'));
      expect(landed.equals(first.ok ? firstBytes : secondBytes)).toBe(true);
    });

    test('two concurrent one-shot puts interleave their staging and still yield one exists refusal', async () => {
      const firstBytes = Buffer.alloc(512 * 1024, 0x61);
      const secondBytes = Buffer.alloc(512 * 1024, 0x62);

      const [first, second] = await Promise.all([
        store.put('streamed.png', oneShot(firstBytes)),
        store.put('streamed.png', oneShot(secondBytes)),
      ]);

      expect([first, second].filter((result) => result.ok)).toHaveLength(1);
      expect([first, second].filter((result) => !result.ok)).toEqual([
        { ok: false, reason: 'exists' },
      ]);

      const landed = readFileSync(join(contentDir, 'streamed.png'));
      expect(landed.equals(first.ok ? firstBytes : secondBytes)).toBe(true);
      expect(contentEntries()).toEqual(['streamed.png']);
      expect(stagedTempfiles()).toEqual([]);
    });

    test('put finalizes a staged temp file by hardlink rather than by copying its bytes', async () => {
      const bytes = Buffer.from('bytes that must reach their destination uncopied');
      const temp = stage('hardlink', bytes);
      expect(statSync(temp).nlink).toBe(1);

      expect(await store.put('photo.png', restartable(bytes, temp))).toEqual({ ok: true });

      const finalized = statSync(join(contentDir, 'photo.png'));
      expect(finalized.ino).toBe(statSync(temp).ino);
      expect(finalized.nlink).toBe(2);
    });
  });

  describe('byte-source arm parity', () => {
    const streamingArms: ReadonlyArray<[string, (bytes: Buffer) => AssetSource]> = [
      ['restartable source with no staged temp file', (bytes) => restartable(bytes)],
      ['one-shot source', (bytes) => oneShot(bytes)],
    ];

    const failingArms: ReadonlyArray<[string, (bytes: Buffer) => AssetSource]> = [
      [
        'restartable source with no staged temp file',
        (bytes) => ({
          kind: 'restartable',
          byteLength: bytes.length * 2,
          contentType: 'image/png',
          openStream: () => failingStream(bytes),
        }),
      ],
      [
        'one-shot source',
        (bytes) => ({
          kind: 'one-shot',
          byteLength: bytes.length * 2,
          contentType: 'image/png',
          stream: failingStream(bytes),
        }),
      ],
    ];

    test('all three source arms land the same bytes at their requested paths', async () => {
      const bytes = Buffer.from('one payload delivered three different ways');

      expect(await store.put('staged.png', restartable(bytes, stage('arm', bytes)))).toEqual({
        ok: true,
      });
      expect(await store.put('reopened.png', restartable(bytes))).toEqual({ ok: true });
      expect(await store.put('consumed.png', oneShot(bytes))).toEqual({ ok: true });

      for (const name of ['staged.png', 'reopened.png', 'consumed.png']) {
        expect(sha256(readFileSync(join(contentDir, name)))).toBe(sha256(bytes));
      }
    });

    test.each(streamingArms)(
      'a %s refuses with exists at an occupied path and leaves no staging artifact behind',
      async (_label, makeSource) => {
        const occupant = Buffer.from('the file that was already there');
        writeFileSync(join(contentDir, 'photo.png'), occupant);

        const result = await store.put(
          'photo.png',
          makeSource(Buffer.from('an incoming payload of a different length')),
        );

        expect(result).toEqual({ ok: false, reason: 'exists' });
        expect(readFileSync(join(contentDir, 'photo.png')).equals(occupant)).toBe(true);
        expect(contentEntries()).toEqual(['photo.png']);
        expect(stagedTempfiles()).toEqual([]);
      },
    );

    test.each(failingArms)(
      'a %s that errors mid-stream leaves nothing at the final path and no staging artifact',
      async (_label, makeSource) => {
        const result = await store.put(
          'partial.png',
          makeSource(Buffer.from('a truncated prefix')),
        );

        expect(result.ok).toBe(false);
        expect(existsSync(join(contentDir, 'partial.png'))).toBe(false);
        expect(contentEntries()).toEqual([]);
        expect(stagedTempfiles()).toEqual([]);
      },
    );
  });

  describe('boundary defense with no policy in front', () => {
    const escapingPaths: ReadonlyArray<[string, () => string]> = [
      ['a parent-relative traversal', () => '../escaped.png'],
      ['an absolute path', () => join(outsideDir, 'secret.png')],
      ['a path carrying a NUL byte', () => 'nul\u0000name.png'],
      ['a symlink whose target sits outside the content root', () => 'escape.png'],
      [
        'a path whose parent directory is a symlink onto an existing out-of-root file',
        () => 'out/secret.png',
      ],
      [
        'a path whose parent directory is a symlink out of the content root',
        () => 'out/nested.png',
      ],
      ['a symlink cycle', () => 'loop-a.png'],
      ...(backslashIsAFilenameChar
        ? ([
            [
              'a symlink onto a sibling whose backslash name spells the content root prefix',
              () => 'prefix-escape.png',
            ],
          ] as const)
        : []),
    ];

    const prefixEscapeSibling = (): string => join(root, 'content\\evil.png');

    function plantEscapes(): void {
      writeFileSync(join(outsideDir, 'secret.png'), OUT_OF_ROOT_BYTES);
      symlinkSync(join(outsideDir, 'secret.png'), join(contentDir, 'escape.png'));
      symlinkSync(outsideDir, join(contentDir, 'out'));
      symlinkSync(join(contentDir, 'loop-b.png'), join(contentDir, 'loop-a.png'));
      symlinkSync(join(contentDir, 'loop-a.png'), join(contentDir, 'loop-b.png'));
      if (!backslashIsAFilenameChar) return;
      writeFileSync(prefixEscapeSibling(), OUT_OF_ROOT_BYTES);
      symlinkSync(prefixEscapeSibling(), join(contentDir, 'prefix-escape.png'));
    }

    function expectNothingOutsideTheRootChanged(): void {
      expect(readFileSync(join(outsideDir, 'secret.png')).equals(OUT_OF_ROOT_BYTES)).toBe(true);
      expect(readdirSync(outsideDir)).toEqual(['secret.png']);
      if (backslashIsAFilenameChar) {
        expect(readFileSync(prefixEscapeSibling()).equals(OUT_OF_ROOT_BYTES)).toBe(true);
      }
      expect(readdirSync(root).sort()).toEqual(
        backslashIsAFilenameChar
          ? ['content', 'content\\evil.png', 'outside', 'staging']
          : ['content', 'outside', 'staging'],
      );
    }

    test.each(escapingPaths)(
      'put refuses %s and writes nothing outside the root',
      async (_label, pathOf) => {
        plantEscapes();
        const bytes = Buffer.from('a payload aimed out of the content root');

        const result = await store.put(pathOf(), restartable(bytes, stage('escape', bytes)));

        expect(result).toEqual({ ok: false, reason: 'invalid-path' });
        expectNothingOutsideTheRootChanged();
      },
    );

    test.each(escapingPaths)('head reports no size for %s', async (_label, pathOf) => {
      plantEscapes();

      expect(await store.head(pathOf())).toBeNull();
    });

    test.each(escapingPaths)('get streams nothing for %s', async (_label, pathOf) => {
      plantEscapes();

      expect(await store.get(pathOf())).toEqual({ ok: false, reason: 'invalid-path' });
    });

    test.each(escapingPaths)(
      'delete refuses %s and leaves the out-of-root target in place',
      async (_label, pathOf) => {
        plantEscapes();

        expect(await store.delete(pathOf())).toEqual({ ok: false, reason: 'invalid-path' });
        expectNothingOutsideTheRootChanged();
      },
    );

    describe.skipIf(process.platform === 'win32')(
      'a backslash never addresses through a directory boundary on POSIX',
      () => {
        test('a traversal-shaped name addresses the literal file it names inside the root', async () => {
          const literal = Buffer.from('bytes stored under a traversal-shaped literal name');
          writeFileSync(join(contentDir, '..\\..\\etc\\passwd'), literal);
          plantEscapes();

          const result = await store.get('..\\..\\etc\\passwd');

          expect(result.ok).toBe(true);
          if (!result.ok) return;
          expect(result.path).toBe('..\\..\\etc\\passwd');
          expect((await buffer(result.stream)).equals(literal)).toBe(true);
          expectNothingOutsideTheRootChanged();
        });

        test('a reserved-subtree name with a backslash cannot reach the real subtree entry', async () => {
          const reserved = Buffer.from('the real reserved-subtree entry');
          mkdirSync(join(contentDir, '.openknowledge'), { recursive: true });
          writeFileSync(join(contentDir, '.openknowledge', 'config.yml'), reserved);

          expect(await store.head('.openknowledge\\config.yml')).toBeNull();
          expect(await store.get('.openknowledge\\config.yml')).toEqual({
            ok: false,
            reason: 'not-found',
          });
          expect(await store.delete('.openknowledge\\config.yml')).toEqual({ ok: true });
          expect(
            readFileSync(join(contentDir, '.openknowledge', 'config.yml')).equals(reserved),
          ).toBe(true);
        });
      },
    );

    test('get serves an in-root symlink alias and reports its target as the canonical path', async () => {
      const bytes = Buffer.from('bytes reached through an in-root alias');
      writeFileSync(join(contentDir, 'real.png'), bytes);
      symlinkSync(join(contentDir, 'real.png'), join(contentDir, 'alias.png'));

      const result = await store.get('alias.png');

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect((await buffer(result.stream)).equals(bytes)).toBe(true);
      expect(result.path).toBe('real.png');
      expect(result.byteLength).toBe(bytes.length);
    });
  });

  describe.skipIf(process.platform === 'win32')(
    'POSIX filenames containing a backslash (skipped on win32 where it is a separator)',
    () => {
      const LITERAL_BYTES = Buffer.alloc(500, 'L');
      const NESTED_BYTES = Buffer.alloc(600, 'N');

      function plantBackslashSibling(): void {
        mkdirSync(join(contentDir, 'docs', 'a'), { recursive: true });
        writeFileSync(join(contentDir, 'docs', 'a\\b.png'), LITERAL_BYTES);
        writeFileSync(join(contentDir, 'docs', 'a', 'b.png'), NESTED_BYTES);
      }

      test('get streams the literal file and never the sibling directory entry', async () => {
        plantBackslashSibling();

        const result = await store.get('docs/a\\b.png');

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.byteLength).toBe(LITERAL_BYTES.length);
        expect(result.path).toBe('docs/a\\b.png');
        expect((await buffer(result.stream)).equals(LITERAL_BYTES)).toBe(true);
      });

      test('head reports the literal file byte length and agrees with get', async () => {
        plantBackslashSibling();

        const head = await store.head('docs/a\\b.png');
        const result = await store.get('docs/a\\b.png');

        expect(head).toEqual({ byteLength: LITERAL_BYTES.length });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(head?.byteLength).toBe(result.byteLength);
      });
    },
  );

  describe('the win32 segment grammar, reached by re-importing under a stubbed platform', () => {
    const NESTED_BYTES = Buffer.alloc(700, 'W');

    function withWin32Platform(fn: (store: LocalAssetStore) => Promise<void>): Promise<void> {
      return withStubbedPlatform('win32', async () => {
        const fresh = await import('./local-asset-store.ts');
        await fn(new fresh.LocalAssetStore({ contentDir, uploadStagingDir }));
      });
    }

    test('a backslash separates segments and addresses the nested file', async () => {
      mkdirSync(join(contentDir, 'docs', 'a'), { recursive: true });
      writeFileSync(join(contentDir, 'docs', 'a', 'b.png'), NESTED_BYTES);

      await withWin32Platform(async (windowsStore) => {
        expect(await windowsStore.head('docs\\a\\b.png')).toEqual({
          byteLength: NESTED_BYTES.length,
        });

        const result = await windowsStore.get('docs\\a\\b.png');

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.path).toBe('docs/a/b.png');
        expect((await buffer(result.stream)).equals(NESTED_BYTES)).toBe(true);
      });
    });

    test('a backslashed dot-segment is refused rather than resolved', async () => {
      await withWin32Platform(async (windowsStore) => {
        expect(await windowsStore.get('docs\\..\\escaped.png')).toEqual({
          ok: false,
          reason: 'invalid-path',
        });
      });
    });
  });

  describe.skipIf(!canObservePosixPermissionDenial)(
    'read-only destinations (needs POSIX permission enforcement: skipped on win32 and when running as root)',
    () => {
      const allArms: ReadonlyArray<[string, (bytes: Buffer, temp: string) => AssetSource]> = [
        ['restartable source with a staged temp file', (bytes, temp) => restartable(bytes, temp)],
        ['restartable source with no staged temp file', (bytes) => restartable(bytes)],
        ['one-shot source', (bytes) => oneShot(bytes)],
      ];

      test.each(allArms)(
        'put of a %s into a read-only directory refuses with storage-readonly',
        async (_label, makeSource) => {
          const lockedDir = join(contentDir, 'locked');
          mkdirSync(lockedDir);
          chmodSync(lockedDir, 0o555);
          const bytes = Buffer.from('a payload aimed at a read-only directory');

          try {
            const result = await store.put(
              'locked/photo.png',
              makeSource(bytes, stage('readonly', bytes)),
            );

            expect(result).toEqual({ ok: false, reason: 'storage-readonly' });
            expect(readdirSync(lockedDir)).toEqual([]);
          } finally {
            chmodSync(lockedDir, 0o755);
          }
        },
      );
    },
  );
  function warnEvents(): string[] {
    return injected.warnings.map((entry) => String(entry.event));
  }

  describe('refusals leave a record', () => {
    test('a re-stage still cross-device after the copy refuses and leaves no temp', async () => {
      const bytes = Buffer.from('bytes that cross a device boundary twice');
      injected.crossDeviceStagingRoot = root;

      const result = await store.put('docs/twice.png', restartable(bytes, stage('r3', bytes)));

      expect(result).toEqual({ ok: false, reason: 'storage-error' });
      expect(readdirSync(join(contentDir, 'docs'))).toEqual([]);
      expect(injected.warnings).toContainEqual(
        expect.objectContaining({
          event: 'asset.store.restage-still-cross-device',
          reason: 'storage-error',
        }),
      );
    });

    test('a link failure carries its errno while an ordinary collision stays silent', async () => {
      const bytes = Buffer.from('a payload aimed at an unlinkable destination');
      injected.linkErrno = 'EACCES';

      expect(await store.put('photo.png', restartable(bytes, stage('l1', bytes)))).toEqual({
        ok: false,
        reason: 'storage-readonly',
      });
      expect(injected.warnings).toContainEqual(
        expect.objectContaining({
          event: 'asset.store.link-failed',
          reason: 'storage-readonly',
          code: 'EACCES',
        }),
      );

      injected.linkErrno = undefined;
      injected.warnings.length = 0;
      writeFileSync(join(contentDir, 'taken.png'), Buffer.from('the occupant'));

      expect(await store.put('taken.png', restartable(bytes, stage('l2', bytes)))).toEqual({
        ok: false,
        reason: 'exists',
      });
      expect(warnEvents()).not.toContain('asset.store.link-failed');
    });

    test('a staging directory that cannot be minted records the errno', async () => {
      const bytes = Buffer.from('one-shot bytes with nowhere to stage');
      injected.mkdirErrno = 'EROFS';
      injected.mkdirErrnoUnder = uploadStagingDir;

      const result = await store.put('stream.png', oneShot(bytes));

      expect(result).toEqual({ ok: false, reason: 'storage-readonly' });
      expect(existsSync(join(contentDir, 'stream.png'))).toBe(false);
      expect(injected.warnings).toContainEqual(
        expect.objectContaining({
          event: 'asset.store.staging-mint-failed',
          reason: 'storage-readonly',
          code: 'EROFS',
        }),
      );
    });

    test('a staging write that dies mid-stream records the refusal', async () => {
      const result = await store.put('torn.png', {
        kind: 'one-shot',
        byteLength: 64,
        contentType: 'image/png',
        stream: failingStream(Buffer.from('a prefix that never completes')),
      });

      expect(result).toEqual({ ok: false, reason: 'storage-error' });
      expect(existsSync(join(contentDir, 'torn.png'))).toBe(false);
      expect(stagedTempfiles()).toEqual([]);
      expect(injected.warnings).toContainEqual(
        expect.objectContaining({
          event: 'asset.store.staging-write-failed',
          reason: 'storage-error',
        }),
      );
    });

    test('a read whose open fails is announced, records the errno, and fails with it when read', async () => {
      writeFileSync(join(contentDir, 'unreadable.png'), Buffer.from('bytes'));
      injected.openErrnoAt = join(contentDir, 'unreadable.png');

      const asset = await store.get('unreadable.png');
      expect(asset).toMatchObject({ ok: true, byteLength: 5, path: 'unreadable.png' });
      expect(injected.warnings).toContainEqual(
        expect.objectContaining({ event: 'asset.store.get-open-failed', code: 'EIO' }),
      );
      if (!asset.ok) throw new Error('expected the asset to be announced');
      await expect(buffer(asset.stream)).rejects.toMatchObject({ code: 'EIO' });
    });

    describe.skipIf(!canObservePosixPermissionDenial)(
      'permission-denied refusals (needs POSIX permission enforcement)',
      () => {
        test('a destination directory that cannot be created records the errno', async () => {
          const lockedDir = join(contentDir, 'locked');
          mkdirSync(lockedDir);
          chmodSync(lockedDir, 0o555);
          const bytes = Buffer.from('a payload aimed under a read-only parent');

          try {
            const result = await store.put(
              'locked/nested/photo.png',
              restartable(bytes, stage('m1', bytes)),
            );

            expect(result).toEqual({ ok: false, reason: 'storage-readonly' });
            expect(injected.warnings).toContainEqual(
              expect.objectContaining({
                event: 'asset.store.dest-mkdir-failed',
                reason: 'storage-readonly',
              }),
            );
          } finally {
            chmodSync(lockedDir, 0o755);
          }
        });

        test('a containment probe that cannot read the path records the errno', async () => {
          const lockedDir = join(contentDir, 'locked');
          mkdirSync(lockedDir);
          writeFileSync(join(lockedDir, 'photo.png'), Buffer.from('bytes behind a closed door'));
          chmodSync(lockedDir, 0o000);

          try {
            expect(await store.get('locked/photo.png')).toEqual({
              ok: false,
              reason: 'storage-error',
            });
            expect(injected.warnings).toContainEqual(
              expect.objectContaining({
                event: 'asset.store.target-probe-failed',
                reason: 'storage-error',
                code: 'EACCES',
              }),
            );
          } finally {
            chmodSync(lockedDir, 0o755);
          }
        });

        test('a delete that cannot unlink records the errno', async () => {
          const lockedDir = join(contentDir, 'locked');
          mkdirSync(lockedDir);
          writeFileSync(join(lockedDir, 'doomed.png'), Buffer.from('bytes'));
          chmodSync(lockedDir, 0o555);

          try {
            expect(await store.delete('locked/doomed.png')).toEqual({
              ok: false,
              reason: 'storage-error',
            });
            expect(injected.warnings).toContainEqual(
              expect.objectContaining({
                event: 'asset.store.delete-failed',
                reason: 'storage-error',
              }),
            );
          } finally {
            chmodSync(lockedDir, 0o755);
          }
        });
      },
    );
  });
});

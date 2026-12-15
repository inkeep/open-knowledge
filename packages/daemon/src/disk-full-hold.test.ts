import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { AssetId } from './asset-model.ts';
import { availableBytesOf, DiskFullHold, measureVolume } from './disk-full-hold.ts';

const ASSET = '0a000000-0000-4000-8000-000000000001' as AssetId;
const FOLDER = '/volumes/folder';
const STATE = '/volumes/state';
const PHOTOS = '/volumes/folder/photos';
const BLOCK = 4096;
const ROOMY = 2 ** 30;

function measureFrom(
  deviceOf: Readonly<Record<string, number>>,
  freeOn: Readonly<Record<number, number>>,
) {
  return async (dir: string) => {
    const device = deviceOf[dir];
    return device === undefined
      ? { unmeasurable: 'EIO' }
      : { device, availableBytes: freeOn[device] ?? 0 };
  };
}

describe('DiskFullHold', () => {
  test.each([undefined, 0])(
    'a held download of %s bytes waits for one free block on its own volume',
    async (bytes) => {
      const hold = new DiskFullHold([FOLDER, STATE]);
      hold.arm({ assetId: ASSET, dir: PHOTOS, bytes });
      const deviceOf = { [FOLDER]: 1, [STATE]: 1, [PHOTOS]: 2 };

      expect(await hold.release(measureFrom(deviceOf, { 1: ROOMY, 2: 0 }))).toEqual({
        kind: 'room-short',
        volumes: [{ neededBytes: 1, availableBytes: 0 }],
      });
      expect(hold.held).toBe(true);
      expect(await hold.release(measureFrom(deviceOf, { 1: ROOMY, 2: BLOCK }))).toEqual({
        kind: 'released',
      });
      expect(hold.held).toBe(false);
    },
  );

  test('a hold armed without a download waits for one free block on both the folder and the state volume', async () => {
    const hold = new DiskFullHold([FOLDER, STATE]);
    hold.arm(null);
    const deviceOf = { [FOLDER]: 1, [STATE]: 2 };

    expect(await hold.release(measureFrom(deviceOf, { 1: 0, 2: ROOMY }))).toEqual({
      kind: 'room-short',
      volumes: [{ neededBytes: 1, availableBytes: 0 }],
    });
    expect(await hold.release(measureFrom(deviceOf, { 1: ROOMY, 2: 0 }))).toEqual({
      kind: 'room-short',
      volumes: [{ neededBytes: 1, availableBytes: 0 }],
    });
    expect(hold.held).toBe(true);
    expect(await hold.release(measureFrom(deviceOf, { 1: BLOCK, 2: BLOCK }))).toEqual({
      kind: 'released',
    });
    expect(hold.held).toBe(false);
  });

  test('a full volume is not covered by room on another volume', async () => {
    const hold = new DiskFullHold([FOLDER, STATE]);
    hold.arm({ assetId: ASSET, dir: PHOTOS, bytes: 10 * BLOCK });
    const deviceOf = { [FOLDER]: 1, [PHOTOS]: 1, [STATE]: 2 };

    expect(await hold.release(measureFrom(deviceOf, { 1: BLOCK, 2: ROOMY }))).toEqual({
      kind: 'room-short',
      volumes: [{ neededBytes: 10 * BLOCK + 1, availableBytes: BLOCK }],
    });
    expect(hold.held).toBe(true);
  });

  test('a volume with one free block does not hold back a download whose own volume has room', async () => {
    const hold = new DiskFullHold([FOLDER, STATE]);
    hold.arm({ assetId: ASSET, dir: PHOTOS, bytes: 10 * BLOCK });
    const deviceOf = { [FOLDER]: 1, [PHOTOS]: 1, [STATE]: 2 };

    expect(await hold.release(measureFrom(deviceOf, { 1: ROOMY, 2: BLOCK }))).toEqual({
      kind: 'released',
    });
    expect(hold.held).toBe(false);
  });
});

describe('measureVolume', () => {
  const TMP_PREFIX = join(realpathSync(tmpdir()), 'ok-daemon-disk-full-');
  const CANNOT_DENY_SEARCH = process.platform === 'win32' || process.getuid?.() === 0;
  let tmp = '';

  beforeEach(() => {
    tmp = mkdtempSync(TMP_PREFIX);
  });

  afterEach(() => {
    if (tmp.startsWith(TMP_PREFIX)) rmSync(tmp, { recursive: true, force: true });
  });

  test.each([
    ['a missing directory', ['missing', 'nested']],
    ['a path under a regular file', ['file', 'child']],
  ])('%s is measured on its nearest existing ancestor', async (_, segments) => {
    writeFileSync(join(tmp, 'file'), 'not a directory');

    const room = await measureVolume(join(tmp, ...segments));

    expect(room).toMatchObject({ device: Number(statSync(tmp).dev) });
    expect('availableBytes' in room ? room.availableBytes : 0).toBeGreaterThan(0);
  });

  test.skipIf(CANNOT_DENY_SEARCH)(
    'a directory under an unsearchable parent is unmeasurable, naming its errno, and keeps the hold',
    async () => {
      const locked = join(tmp, 'locked');
      const dir = join(locked, 'photos');
      mkdirSync(dir, { recursive: true });
      expect(await measureVolume(dir)).toMatchObject({ device: Number(statSync(tmp).dev) });
      const hold = new DiskFullHold([tmp]);
      hold.arm({ assetId: ASSET, dir, bytes: 1 });

      chmodSync(locked, 0o000);
      try {
        expect(await measureVolume(dir)).toEqual({ unmeasurable: 'EACCES' });
        expect(await hold.release(measureVolume)).toEqual({ kind: 'unmeasurable', code: 'EACCES' });
        expect(hold.held).toBe(true);
      } finally {
        chmodSync(locked, 0o755);
      }
    },
  );
});

describe('availableBytesOf', () => {
  test('counts available blocks in fragment-size units on a volume that does not count inodes', () => {
    expect(availableBytesOf({ bsize: 1048576, frsize: 4096, bavail: 10, files: 0, ffree: 0 })).toBe(
      40960,
    );
  });

  test.each([
    { bsize: 4096, bavail: 10, files: 0, ffree: 0 },
    { bsize: 4096, frsize: 0, bavail: 10, files: 0, ffree: 0 },
  ])('falls back to the block size without a positive fragment size (%o)', (space) => {
    expect(availableBytesOf(space)).toBe(40960);
  });

  test('a volume out of inodes has no room and one with an inode left does', () => {
    expect(availableBytesOf({ bsize: 4096, frsize: 4096, bavail: 10, files: 100, ffree: 0 })).toBe(
      0,
    );
    expect(availableBytesOf({ bsize: 4096, frsize: 4096, bavail: 10, files: 100, ffree: 1 })).toBe(
      40960,
    );
  });
});

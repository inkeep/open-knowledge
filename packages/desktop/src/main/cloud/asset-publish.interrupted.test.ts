import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { isAssetPublishTemp } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

interface Hooks {
  onStep?: (step: string) => void;
  afterExclusiveOpen?: (path: string) => void;
  skipCleanup?: boolean;
}

let hooks: Hooks = {};

const STAGING_PREFIX = '.ok-upload';
const CHUNK = 4096;

function isStaging(path: string): boolean {
  return basename(path).startsWith(STAGING_PREFIX);
}

const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
const actualFsPromises =
  await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
const actualServer = await vi.importActual<typeof import('@inkeep/openknowledge-server')>(
  '@inkeep/openknowledge-server',
);

vi.doMock('node:fs', () => ({
  ...actualFs,
  createReadStream: (path: string, options?: unknown) => {
    if (typeof path !== 'string' || !isStaging(path)) {
      return actualFs.createReadStream(path, options as never);
    }
    const bytes = actualFs.readFileSync(path);
    return Readable.from(
      (async function* () {
        for (let offset = 0; offset < bytes.byteLength; offset += CHUNK) {
          hooks.onStep?.('staging-chunk');
          yield bytes.subarray(offset, offset + CHUNK);
        }
      })(),
    );
  },
}));

vi.doMock('node:fs/promises', () => ({
  ...actualFsPromises,
  open: async (path: string, flags?: string, mode?: number) => {
    const handle = await actualFsPromises.open(path, flags, mode);
    if (flags === 'wx' && !isStaging(path)) {
      try {
        hooks.afterExclusiveOpen?.(path);
        hooks.onStep?.('exclusive-open');
      } catch (err) {
        await handle.close();
        throw err;
      }
    }
    return handle;
  },
}));

vi.doMock('@inkeep/openknowledge-server', () => ({
  ...actualServer,
  tracedRenameSync: (from: string, to: string) => {
    hooks.onStep?.('before-rename');
    actualServer.tracedRenameSync(from, to);
    hooks.onStep?.('after-rename');
  },
  tracedUnlinkSync: (path: string) => {
    if (hooks.skipCleanup === true) return;
    actualServer.tracedUnlinkSync(path);
  },
}));

const { createAssetPublisher } = await import('./asset-publish.ts');

const PAYLOAD = Buffer.alloc(CHUNK * 16, 0);
for (let index = 0; index < PAYLOAD.byteLength; index += 1) PAYLOAD[index] = index % 251;
PAYLOAD.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const FOREIGN = Buffer.from('written by someone else');

function refuseHardLinks(): void {
  throw Object.assign(new Error('ENOTSUP: simulated link failure'), { code: 'ENOTSUP' });
}

type FinalState = 'absent' | 'empty' | 'whole' | 'partial' | 'other';

function finalStateOf(path: string): FinalState {
  if (!existsSync(path)) return 'absent';
  const bytes = readFileSync(path);
  if (bytes.byteLength === 0) return 'empty';
  if (bytes.equals(PAYLOAD)) return 'whole';
  if (
    bytes.byteLength < PAYLOAD.byteLength &&
    PAYLOAD.subarray(0, bytes.byteLength).equals(bytes)
  ) {
    return 'partial';
  }
  return 'other';
}

describe('a fallback publish interrupted at any step', () => {
  let root: string;
  let folder: string;
  let target: string;

  beforeEach(() => {
    hooks = {};
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-asset-publish-interrupted-')));
    folder = join(root, 'bound');
    mkdirSync(join(folder, 'img'), { recursive: true });
    target = join(folder, 'img', 'photo.png');
  });

  afterEach(() => {
    hooks = {};
    rmSync(root, { recursive: true, force: true });
  });

  test('the final name never holds a partial copy of the staged bytes at any observable step', async () => {
    const observed: FinalState[] = [];
    hooks.onStep = () => observed.push(finalStateOf(target));

    const result = await createAssetPublisher({ link: refuseHardLinks }).publish({
      folder,
      relPath: 'img/photo.png',
      source: { kind: 'bytes', bytes: PAYLOAD },
      exactName: 'photo.png',
    });

    expect(observed).not.toContain('partial');
    expect(observed).toContain('whole');
    expect(result).toMatchObject({
      kind: 'published',
      relPath: 'img/photo.png',
      sha256: createHash('sha256').update(PAYLOAD).digest('hex'),
      size: PAYLOAD.byteLength,
      fallback: true,
    });
    const info = lstatSync(target);
    expect(result).toMatchObject({
      mtimeMs: info.mtimeMs,
      inode: `${lstatSync(target, { bigint: true }).ino}`,
    });
    expect(readFileSync(target)).toEqual(PAYLOAD);
    expect(readdirSync(join(folder, 'img'))).toEqual(['photo.png']);
  });

  test('a crash at any step leaves the final name absent, empty or whole, never a partial copy', async () => {
    const leftovers: FinalState[] = [];
    for (let crashAt = 1; ; crashAt += 1) {
      rmSync(join(folder, 'img'), { recursive: true, force: true });
      mkdirSync(join(folder, 'img'));
      let steps = 0;
      let crashed = false;
      hooks = {
        skipCleanup: true,
        onStep: () => {
          steps += 1;
          if (steps === crashAt) {
            crashed = true;
            throw Object.assign(new Error('simulated crash'), { code: 'ECRASH' });
          }
        },
      };

      await createAssetPublisher({ link: refuseHardLinks }).publish({
        folder,
        relPath: 'img/photo.png',
        source: { kind: 'bytes', bytes: PAYLOAD },
        exactName: 'photo.png',
      });

      if (!crashed) break;
      leftovers.push(finalStateOf(target));
    }

    expect(leftovers.length).toBeGreaterThan(0);
    for (const state of leftovers) expect(['absent', 'empty', 'whole']).toContain(state);
  });

  test('every temp file an interrupted publish leaves behind is one the staging launch sweep recognizes', async () => {
    const leftovers = new Set<string>();
    for (let crashAt = 1; ; crashAt += 1) {
      rmSync(join(folder, 'img'), { recursive: true, force: true });
      mkdirSync(join(folder, 'img'));
      let steps = 0;
      let crashed = false;
      hooks = {
        skipCleanup: true,
        onStep: () => {
          steps += 1;
          if (steps === crashAt) {
            crashed = true;
            throw Object.assign(new Error('simulated crash'), { code: 'ECRASH' });
          }
        },
      };

      await createAssetPublisher({ link: refuseHardLinks }).publish({
        folder,
        relPath: 'img/photo.png',
        source: { kind: 'bytes', bytes: PAYLOAD },
        exactName: 'photo.png',
      });

      for (const name of readdirSync(join(folder, 'img'))) {
        if (name !== 'photo.png') leftovers.add(name);
      }
      if (!crashed) break;
    }

    expect(leftovers.size).toBeGreaterThan(0);
    for (const name of leftovers) expect(isAssetPublishTemp(name), name).toBe(true);
  });

  test('a placement that fails after reserving the name removes its own empty reservation', async () => {
    hooks.onStep = (step) => {
      if (step === 'before-rename') {
        throw Object.assign(new Error('EIO: simulated rename failure'), { code: 'EIO' });
      }
    };

    const result = await createAssetPublisher({ link: refuseHardLinks }).publish({
      folder,
      relPath: 'img/photo.png',
      source: { kind: 'bytes', bytes: PAYLOAD },
      exactName: 'photo.png',
    });

    expect(result).toEqual({ kind: 'refused', reason: 'disk', code: 'EIO' });
    expect(readdirSync(join(folder, 'img'))).toEqual([]);
  });

  test('a reserved name that gains bytes from someone else is left alone and the drop takes the next name', async () => {
    let wrote = false;
    hooks.afterExclusiveOpen = (path) => {
      if (wrote || path !== target) return;
      wrote = true;
      writeFileSync(path, FOREIGN);
    };

    const result = await createAssetPublisher({ link: refuseHardLinks }).publish({
      folder,
      relPath: 'img/photo.png',
      source: { kind: 'bytes', bytes: PAYLOAD },
      exactName: 'photo.png',
    });

    expect(result).toMatchObject({ kind: 'published', relPath: 'img/photo-1.png', fallback: true });
    expect(readFileSync(target)).toEqual(FOREIGN);
    expect(readFileSync(join(folder, 'img', 'photo-1.png'))).toEqual(PAYLOAD);
    expect(readdirSync(join(folder, 'img')).sort()).toEqual(['photo-1.png', 'photo.png']);
  });
});

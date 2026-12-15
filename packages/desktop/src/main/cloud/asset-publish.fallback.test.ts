import { createHash } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const actual = await import('@inkeep/openknowledge-server');

interface RecordedSpan {
  readonly name: string;
  readonly attributes: Record<string, unknown>;
}

const spans: RecordedSpan[] = [];

vi.doMock('@inkeep/openknowledge-server', () => ({
  ...actual,
  withSpan: async (
    name: string,
    options: { attributes?: Record<string, unknown> } | undefined,
    fn: (span: unknown) => unknown,
  ) => {
    const attributes: Record<string, unknown> = { ...options?.attributes };
    spans.push({ name, attributes });
    return fn({
      setAttribute: (key: string, value: unknown) => {
        attributes[key] = value;
      },
      setAttributes: (values: Record<string, unknown>) => Object.assign(attributes, values),
      end() {},
    });
  },
}));

const { createAssetPublisher } = await import('./asset-publish.ts');

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
const OTHER_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x02]);

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: simulated link failure`), { code });
}

function failingLink(code: string): (existingPath: string, newPath: string) => void {
  return () => {
    throw errnoError(code);
  };
}

describe('publishing on a volume without hard links', () => {
  let root: string;
  let folder: string;

  beforeEach(() => {
    spans.length = 0;
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-asset-publish-fallback-')));
    folder = join(root, 'bound');
    mkdirSync(folder);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test.each(['ENOTSUP', 'EPERM', 'EISDIR'])(
    'a link refused with %s publishes through an exclusive create of the final name',
    async (code) => {
      const result = await createAssetPublisher({ link: failingLink(code) }).publish({
        folder,
        relPath: 'img/photo.png',
        source: { kind: 'bytes', bytes: PNG },
        exactName: 'photo.png',
      });

      expect(result).toMatchObject({
        kind: 'published',
        relPath: 'img/photo.png',
        sha256: createHash('sha256').update(PNG).digest('hex'),
        size: PNG.byteLength,
        fallback: true,
      });
      expect(readFileSync(join(folder, 'img/photo.png'))).toEqual(PNG);
      expect(readdirSync(join(folder, 'img'))).toEqual(['photo.png']);
    },
  );

  test('on the exclusive-create fallback the staged copy is flushed before the rename and the folder after it', async () => {
    const target = join(folder, 'img/photo.png');
    const steps: string[] = [];
    const targetBytes = () => (existsSync(target) ? readFileSync(target).byteLength : null);
    const result = await createAssetPublisher({
      link: failingLink('ENOTSUP'),
      syncFile: async (abs) => {
        steps.push(`flush file of ${readFileSync(abs).byteLength} bytes, target ${targetBytes()}`);
      },
      syncDirectory: async () => {
        steps.push(`flush folder, target ${targetBytes()}`);
      },
    }).publish({
      folder,
      relPath: 'img/photo.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'photo.png',
    });

    expect(result).toMatchObject({ kind: 'published', relPath: 'img/photo.png', fallback: true });
    expect(steps).toEqual([
      `flush file of ${PNG.byteLength} bytes, target null`,
      `flush folder, target ${PNG.byteLength}`,
    ]);
  });

  test('the exclusive create is traced with bounded attributes that name no path', async () => {
    await createAssetPublisher({ link: failingLink('ENOTSUP') }).publish({
      folder,
      relPath: 'img/photo.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'photo.png',
    });

    const created = spans.filter((span) => span.name === 'desktop.asset_publish.exclusive_create');
    expect(created).toEqual([
      {
        name: 'desktop.asset_publish.exclusive_create',
        attributes: { 'asset_publish.mode': 'exclusive-create', 'asset_publish.outcome': 'placed' },
      },
    ]);
  });

  test('once a folder refuses hard links, later writes into it keep using the fallback', async () => {
    const otherFolder = join(root, 'other');
    mkdirSync(otherFolder);
    let refusals = 0;
    const publisher = createAssetPublisher({
      link: (existingPath, newPath) => {
        if (refusals === 0) {
          refusals += 1;
          throw errnoError('ENOTSUP');
        }
        linkSync(existingPath, newPath);
      },
    });

    const first = await publisher.publish({
      folder,
      relPath: 'a.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'a.png',
    });
    const second = await publisher.publish({
      folder,
      relPath: 'b.png',
      source: { kind: 'bytes', bytes: OTHER_PNG },
      exactName: 'b.png',
    });
    const elsewhere = await publisher.publish({
      folder: otherFolder,
      relPath: 'c.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'c.png',
    });

    expect(first).toMatchObject({ kind: 'published', fallback: true });
    expect(second).toMatchObject({ kind: 'published', relPath: 'b.png', fallback: true });
    expect(elsewhere).toMatchObject({ kind: 'published', relPath: 'c.png', fallback: false });
  });

  test('two concurrent same-name drops on the fallback produce two files', async () => {
    const publisher = createAssetPublisher({ link: failingLink('ENOTSUP') });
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

    expect(results.map((result) => result.kind)).toEqual(['published', 'published']);
    expect(readdirSync(folder).sort()).toEqual(['shot-1.png', 'shot.png']);
    expect(
      [readFileSync(join(folder, 'shot.png')), readFileSync(join(folder, 'shot-1.png'))]
        .map((bytes) => bytes.toString('hex'))
        .sort(),
    ).toEqual([PNG.toString('hex'), OTHER_PNG.toString('hex')].sort());
  });

  test('any other link failure is a disk refusal that leaves no file behind', async () => {
    const result = await createAssetPublisher({ link: failingLink('EACCES') }).publish({
      folder,
      relPath: 'img/photo.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'photo.png',
    });

    expect(result).toEqual({ kind: 'refused', reason: 'disk', code: 'EACCES' });
    expect(readdirSync(join(folder, 'img'))).toEqual([]);
  });

  test('a fallback placement that fails after reserving the name removes its reservation', async () => {
    const result = await createAssetPublisher({
      link: (existingPath) => {
        unlinkSync(existingPath);
        throw errnoError('ENOTSUP');
      },
    }).publish({
      folder,
      relPath: 'img/photo.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'photo.png',
    });

    expect(result).toEqual({ kind: 'refused', reason: 'disk', code: 'ENOENT' });
    expect(readdirSync(join(folder, 'img'))).toEqual([]);
  });
});

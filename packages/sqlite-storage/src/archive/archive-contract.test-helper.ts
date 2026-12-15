import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  type ArchiveMetadata,
  type ArchivePrefixDelete,
  type ArchiveStore,
  sha256Hex,
} from './archive.ts';

export interface ArchiveContractSubject {
  readonly archive: ArchiveStore & ArchivePrefixDelete;
  dispose(): Promise<void>;
}

export function segmentKey(part?: number): string {
  const id = () => crypto.randomUUID();
  const suffix = part === undefined ? '' : `.${part}`;
  return `v1/projects/${id()}/docs/${id()}/${id()}/${id()}/seg-1-40${suffix}`;
}

export function patternBytes(seed: number, size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let index = 0; index < size; index++) bytes[index] = (seed * 31 + index * 7) % 256;
  return bytes;
}

const SEGMENT_METADATA: ArchiveMetadata = {
  'logical-digest': 'a3f1c2d4e5b6978812345678abcdef0123456789abcdef0123456789abcdef01',
  'digest-version': '1',
  keyframe: 'segment:1-40',
  parts: '2/3:17-29',
  note: 'naïve ✓',
};

const UNSATISFIABLE_RANGES = [
  { name: 'starts at the end', range: { offset: 50, length: 1 } },
  { name: 'starts past the end', range: { offset: 70, length: 4 } },
  { name: 'is empty', range: { offset: 0, length: 0 } },
] as const;

export type UnsatisfiableRange = (typeof UNSATISFIABLE_RANGES)[number]['name'];

export interface ArchiveContractOptions {
  readonly emulatorUnrefusedRanges?: Readonly<Partial<Record<UnsatisfiableRange, string>>>;
}

export function describeArchiveContract(
  label: string,
  open: () => Promise<ArchiveContractSubject>,
  options: ArchiveContractOptions = {},
): void {
  describe(`${label} keeps the archive contract`, () => {
    let subject: ArchiveContractSubject;

    beforeAll(async () => {
      subject = await open();
    }, 60_000);

    afterAll(async () => {
      await subject.dispose();
    });

    test('deleting a prefix removes every object under it and leaves the objects beside it', async () => {
      const doc = `v1/projects/${crypto.randomUUID()}/docs/${crypto.randomUUID()}`;
      const under = [`${doc}/a`, `${doc}/b`, `${doc}/c/d`];
      const beside = [`${doc}-other/a`, `${doc}`];
      for (const [index, key] of [...under, ...beside].entries()) {
        expect(await subject.archive.put(key, patternBytes(index, 8), {})).toEqual({ ok: true });
      }

      expect(await subject.archive.deletePrefix(`${doc}/`, 1000)).toEqual({
        ok: true,
        deleted: 3,
        more: false,
      });

      for (const key of under) {
        expect(await subject.archive.head(key)).toEqual({ ok: false, reason: 'not-found' });
      }
      for (const key of beside) expect(await subject.archive.head(key)).toMatchObject({ ok: true });
    });

    test('a prefix delete takes at most its limit and says whether more remain', async () => {
      const doc = `v1/projects/${crypto.randomUUID()}/docs/${crypto.randomUUID()}/`;
      for (const name of ['a', 'b', 'c']) {
        expect(await subject.archive.put(`${doc}${name}`, patternBytes(3, 8), {})).toEqual({
          ok: true,
        });
      }

      expect(await subject.archive.deletePrefix(doc, 2)).toEqual({
        ok: true,
        deleted: 2,
        more: true,
      });
      expect(await subject.archive.deletePrefix(doc, 2)).toEqual({
        ok: true,
        deleted: 1,
        more: false,
      });
      expect(await subject.archive.deletePrefix(doc, 2)).toEqual({
        ok: true,
        deleted: 0,
        more: false,
      });
    });

    test('a put stores bytes and metadata that head and get return', async () => {
      const key = segmentKey();
      const bytes = patternBytes(1, 300);

      expect(await subject.archive.put(key, bytes, SEGMENT_METADATA)).toEqual({ ok: true });

      expect(await subject.archive.head(key)).toEqual({
        ok: true,
        size: 300,
        metadata: SEGMENT_METADATA,
        sha256: null,
      });
      expect(await subject.archive.get(key)).toEqual({
        ok: true,
        bytes,
        size: 300,
        metadata: SEGMENT_METADATA,
        sha256: null,
      });
    });

    test('a second create-only put to an existing key is refused and keeps the original bytes and metadata', async () => {
      const key = segmentKey();
      const original = patternBytes(2, 120);
      await subject.archive.put(key, original, SEGMENT_METADATA);

      const second = await subject.archive.put(key, patternBytes(3, 90), {
        'logical-digest': 'ffff',
        'digest-version': '2',
      });

      expect(second).toEqual({ ok: false, reason: 'already-exists' });
      expect(await subject.archive.head(key)).toEqual({
        ok: true,
        size: 120,
        metadata: SEGMENT_METADATA,
        sha256: null,
      });
      expect(await subject.archive.get(key)).toEqual({
        ok: true,
        bytes: original,
        size: 120,
        metadata: SEGMENT_METADATA,
        sha256: null,
      });
    });

    test('a put with its SHA-256 stores the checksum, which head and get return', async () => {
      const key = segmentKey();
      const bytes = patternBytes(10, 4096);
      const sha256 = await sha256Hex(bytes);

      expect(await subject.archive.put(key, bytes, SEGMENT_METADATA, { sha256 })).toEqual({
        ok: true,
      });

      expect(await subject.archive.head(key)).toEqual({
        ok: true,
        size: 4096,
        metadata: SEGMENT_METADATA,
        sha256,
      });
      expect(await subject.archive.get(key)).toEqual({
        ok: true,
        bytes,
        size: 4096,
        metadata: SEGMENT_METADATA,
        sha256,
      });
    });

    test('a put whose SHA-256 does not match its bytes is refused and stores nothing', async () => {
      const key = segmentKey();
      const sha256 = await sha256Hex(patternBytes(11, 64));

      expect(await subject.archive.put(key, patternBytes(12, 64), {}, { sha256 })).toEqual({
        ok: false,
        reason: 'checksum-mismatch',
      });

      expect(await subject.archive.head(key)).toEqual({ ok: false, reason: 'not-found' });
    });

    test('a create-only put with a SHA-256 to an existing key is refused and keeps the original', async () => {
      const key = segmentKey();
      const original = patternBytes(13, 64);
      const sha256 = await sha256Hex(original);
      await subject.archive.put(key, original, {}, { sha256 });

      expect(await subject.archive.put(key, original, {}, { sha256 })).toEqual({
        ok: false,
        reason: 'already-exists',
      });

      expect(await subject.archive.head(key)).toEqual({ ok: true, size: 64, metadata: {}, sha256 });
    });

    test('a key that was never written answers not-found to head and get', async () => {
      const key = segmentKey();

      expect(await subject.archive.head(key)).toEqual({ ok: false, reason: 'not-found' });
      expect(await subject.archive.get(key)).toEqual({ ok: false, reason: 'not-found' });
      expect(await subject.archive.get(key, { offset: 0, length: 4 })).toEqual({
        ok: false,
        reason: 'not-found',
      });
    });

    test.each([
      { offset: 0, length: 1 },
      { offset: 0, length: 256 },
      { offset: 17, length: 64 },
      { offset: 255, length: 1 },
    ])(
      'a ranged get of $length bytes at $offset returns exactly those bytes and the whole object size',
      async (range) => {
        const key = segmentKey();
        const bytes = patternBytes(4, 256);
        await subject.archive.put(key, bytes, SEGMENT_METADATA);

        expect(await subject.archive.get(key, range)).toEqual({
          ok: true,
          bytes: bytes.slice(range.offset, range.offset + range.length),
          size: 256,
          metadata: SEGMENT_METADATA,
          sha256: null,
        });
      },
    );

    test('a ranged get that runs past the end returns the bytes up to the end', async () => {
      const key = segmentKey();
      const bytes = patternBytes(5, 50);
      await subject.archive.put(key, bytes, SEGMENT_METADATA);

      const read = await subject.archive.get(key, { offset: 40, length: 25 });

      expect(read).toEqual({
        ok: true,
        bytes: bytes.slice(40),
        size: 50,
        metadata: SEGMENT_METADATA,
        sha256: null,
      });
    });

    for (const { name, range } of UNSATISFIABLE_RANGES) {
      const title = `a ranged get that ${name} is refused loudly`;
      const reason = options.emulatorUnrefusedRanges?.[name];
      if (reason !== undefined) {
        test.skip(`${title} (skipped: ${reason})`);
        continue;
      }
      test(title, async () => {
        const key = segmentKey();
        await subject.archive.put(key, patternBytes(6, 50), SEGMENT_METADATA);

        await expect(subject.archive.get(key, range)).rejects.toThrow();
      });
    }

    test('stored bytes do not change when the caller later changes its buffers', async () => {
      const key = segmentKey();
      const written = patternBytes(7, 64);
      const expected = written.slice();
      await subject.archive.put(key, written, SEGMENT_METADATA);
      written.fill(0);

      const firstRead = await subject.archive.get(key);
      if (!firstRead.ok)
        throw new Error(`the stored object did not read back: ${firstRead.reason}`);
      firstRead.bytes.fill(1);

      expect(await subject.archive.get(key)).toEqual({
        ok: true,
        bytes: expected,
        size: 64,
        metadata: SEGMENT_METADATA,
        sha256: null,
      });
    });

    test('an empty object with no metadata round-trips', async () => {
      const key = segmentKey();

      expect(await subject.archive.put(key, new Uint8Array(0), {})).toEqual({ ok: true });

      expect(await subject.archive.head(key)).toEqual({
        ok: true,
        size: 0,
        metadata: {},
        sha256: null,
      });
      expect(await subject.archive.get(key)).toEqual({
        ok: true,
        bytes: new Uint8Array(0),
        size: 0,
        metadata: {},
        sha256: null,
      });
    });

    test('a part key is its own object beside the key it extends', async () => {
      const whole = segmentKey();
      const part = `${whole}.2`;
      await subject.archive.put(whole, patternBytes(8, 10), { parts: 'whole' });

      expect(await subject.archive.head(part)).toEqual({ ok: false, reason: 'not-found' });
      expect(await subject.archive.put(part, patternBytes(9, 20), { parts: '2/3' })).toEqual({
        ok: true,
      });

      expect(await subject.archive.get(whole)).toEqual({
        ok: true,
        bytes: patternBytes(8, 10),
        size: 10,
        metadata: { parts: 'whole' },
        sha256: null,
      });
      expect(await subject.archive.get(part)).toEqual({
        ok: true,
        bytes: patternBytes(9, 20),
        size: 20,
        metadata: { parts: '2/3' },
        sha256: null,
      });
    });
  });
}

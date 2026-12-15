import { foldAssetName } from '@inkeep/openknowledge-core/asset-naming';
import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import { fileRouteOfName } from '@inkeep/openknowledge-core/route-admit';
import { ATOMIC_TEMP_INFIX, ATOMIC_TEMP_PATH_RE } from '@inkeep/openknowledge-core/server';
import { describe, expect, test } from 'vitest';
import {
  type AssetId,
  carriedMode,
  cloudEquivalent,
  conflictSiblingName,
  executableBitOf,
  isCaseVariant,
  parkedOriginOf,
  parkingPath,
  parseAssetId,
  parseSha256Hex,
  pathFold,
  type RelPath,
  sameStatHints,
  sha256Bytes,
} from './asset-model.ts';

describe('sha256Bytes', () => {
  test('hashes the ASCII vector abc', () => {
    expect(sha256Bytes(new TextEncoder().encode('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  test('hashes invalid UTF-8 bytes as bytes, not as decoded text', () => {
    expect(sha256Bytes(Uint8Array.from([0xff, 0xfe, 0x00, 0xc3, 0x28]))).toBe(
      'd2b4465a410ab73d19480230dd87c2f5caa50197a14be0d0d726937d6ac6d76d',
    );
  });
});

describe('pathFold', () => {
  test('composes an NFD path to NFC', () => {
    const nfd = 'photos/café.png';

    expect(pathFold(nfd)).toBe('photos/café.png');
    expect(pathFold(nfd)).toHaveLength(nfd.length - 1);
  });

  test('keeps case, so two spellings that differ only in case fold apart', () => {
    expect(pathFold('Photos/LOGO.PNG')).toBe('Photos/LOGO.PNG');
  });
});

describe('parseSha256Hex', () => {
  const HEX = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

  test('accepts 64 lowercase hex characters', () => {
    expect(parseSha256Hex(HEX)).toBe(HEX);
  });

  test.each([
    ['uppercase hex', HEX.toUpperCase()],
    ['63 characters', HEX.slice(1)],
    ['65 characters', `${HEX}0`],
    ['a non-hex character', `${HEX.slice(1)}g`],
    ['the serve ETag form', `sha256-${HEX}`],
    ['the empty string', ''],
  ])('rejects %s', (_label, raw) => {
    expect(parseSha256Hex(raw)).toBeNull();
  });
});

describe('parseAssetId', () => {
  const ID = 'fc7eafdf-d0e5-425d-9597-baad8629afd4';

  test('accepts the lowercase UUID the cloud mints', () => {
    expect(parseAssetId(ID)).toBe(ID);
  });

  test('accepts a prefixed asset id', () => {
    const prefixed = resourceIdFromUuid('asset', ID);
    expect(parseAssetId(prefixed)).toBe(prefixed);
  });

  test.each([
    ['a path', 'photos/logo.png'],
    ['a parent folder', '..'],
    ['the empty string', ''],
  ])('rejects %s', (_label, raw) => {
    expect(parseAssetId(raw)).toBeNull();
  });
});

describe('cloudEquivalent', () => {
  test('folds NFC and case, as the cloud name_fold does', () => {
    expect(cloudEquivalent('photos/Café.PNG', 'photos/café.png')).toBe(true);
  });

  test('keeps distinct names apart', () => {
    expect(cloudEquivalent('a.png', 'b.png')).toBe(false);
  });

  test('agrees with the cloud fold on every pair of a unicode name table', () => {
    const names = [
      'café.png',
      'café.png',
      'CAFÉ.png',
      'Photo.PNG',
      'photo.png',
      'straße.png',
      'STRAẞE.png',
      'STRASSE.png',
      'strasse.png',
      'K.png',
      'k.png',
      'İ.png',
      'i.png',
      'Σα.png',
      'σα.png',
    ];
    for (const a of names)
      for (const b of names)
        expect([a, b, cloudEquivalent(a, b)]).toEqual([
          a,
          b,
          foldAssetName(a) === foldAssetName(b),
        ]);
    expect(cloudEquivalent('café.png', 'CAFÉ.png')).toBe(true);
    expect(cloudEquivalent('STRAẞE.png', 'straße.png')).toBe(true);
    expect(cloudEquivalent('STRASSE.png', 'straße.png')).toBe(false);
    expect(cloudEquivalent('K.png', 'k.png')).toBe(true);
  });
});

describe('isCaseVariant', () => {
  test('is true for a spelling that differs only in case', () => {
    expect(isCaseVariant('photo.png', 'Photo.png')).toBe(true);
  });

  test('is false for the same spelling and for an NFC-only difference', () => {
    expect(isCaseVariant('photo.png', 'photo.png')).toBe(false);
    expect(isCaseVariant('café.png', 'café.png')).toBe(false);
  });
});

describe('conflictSiblingName', () => {
  const at = new Date(Date.UTC(2026, 8, 22, 13, 4, 5, 678));

  test('appends a colon-free basic ISO stamp and the actor after the whole name, extension included', () => {
    expect(conflictSiblingName('img/photo.png' as RelPath, at, 'ab12cd')).toBe(
      'img/photo.png.sync-conflict-20260922-130405-ab12cd',
    );
  });

  test.each([
    ['src/a.ts', 'src/a.ts.sync-conflict-20260922-130405-ab12cd'],
    ['notes.md', 'notes.md.sync-conflict-20260922-130405-ab12cd'],
    ['docs/guide.mdx', 'docs/guide.mdx.sync-conflict-20260922-130405-ab12cd'],
    ['dist/archive.tar.gz', 'dist/archive.tar.gz.sync-conflict-20260922-130405-ab12cd'],
    ['Makefile', 'Makefile.sync-conflict-20260922-130405-ab12cd'],
    ['.hidden', '.hidden.sync-conflict-20260922-130405-ab12cd'],
    ['.github/workflows/ci.yml', '.github/workflows/ci.yml.sync-conflict-20260922-130405-ab12cd'],
  ])('the copy of %s is %s', (relPath, copy) => {
    expect(conflictSiblingName(relPath as RelPath, at, 'ab12cd')).toBe(copy);
  });

  test.each(['src/a.ts', 'notes.md', 'docs/guide.mdx', 'img/photo.png', 'dist/archive.tar.gz'])(
    'a glob on the extension of %s skips its copy, which sorts right after it',
    (relPath) => {
      const copy = conflictSiblingName(relPath as RelPath, at, 'ab12cd');
      const ext = relPath.slice(relPath.lastIndexOf('.'));
      expect(copy.startsWith(`${relPath}.`)).toBe(true);
      expect(copy.endsWith(ext)).toBe(false);
    },
  );

  test('the copy of a Markdown page routes as a file, not a page', () => {
    for (const page of ['notes.md', 'docs/guide.mdx', 'README.MD']) {
      expect(fileRouteOfName(page)).toBe('page');
      expect(fileRouteOfName(conflictSiblingName(page as RelPath, at, 'ab12cd'))).toBe('file');
    }
  });

  test('refuses an actor outside [A-Za-z0-9-]', () => {
    expect(() => conflictSiblingName('a.png' as RelPath, at, 'a:b')).toThrow(RangeError);
  });
});

describe('parkingPath and parkedOriginOf', () => {
  const ID = 'fc7eafdf-d0e5-425d-9597-baad8629afd4' as AssetId;
  const OTHER = 'deadbeef-d0e5-425d-9597-baad8629afd4' as AssetId;

  test('parks beside the file under a sync-park name that keeps the extension', () => {
    expect(parkingPath('img/photo.png' as RelPath, ID)).toBe('img/photo.sync-park-fc7eafdf.png');
    expect(parkingPath('.hidden' as RelPath, ID)).toBe('.hidden.sync-park-fc7eafdf');
  });

  test('a park name is outside the atomic-temp shape, so no temp sweep or temp filter matches it', () => {
    const parked = parkingPath('img/photo.png' as RelPath, ID);
    expect(ATOMIC_TEMP_PATH_RE.test(parked)).toBe(false);
    expect(parked.startsWith(`img/photo.png${ATOMIC_TEMP_INFIX}`)).toBe(false);
  });

  test('parkedOriginOf names the origin only for the park of that asset; every other name is literal', () => {
    expect(parkedOriginOf('img/photo.sync-park-fc7eafdf.png' as RelPath, ID)).toBe('img/photo.png');
    expect(parkedOriginOf('.hidden.sync-park-fc7eafdf' as RelPath, ID)).toBe('.hidden');
    expect(parkedOriginOf('a.sync-park-deadbeef.sync-park-fc7eafdf.png' as RelPath, ID)).toBe(
      'a.sync-park-deadbeef.png',
    );
    expect(parkedOriginOf('img/photo.sync-park-fc7eafdf.png' as RelPath, OTHER)).toBeNull();
    expect(parkedOriginOf('img/photo.png' as RelPath, ID)).toBeNull();
    expect(parkedOriginOf('photo.sync-park-final.png' as RelPath, ID)).toBeNull();
  });
  test('an asset named by its prefixed ID parks under a mark from the random end of its ID and comes back', () => {
    const minted = (uuid: string) => parseAssetId(resourceIdFromUuid('asset', uuid));
    const prefixed = minted('0190d7c4-5e2a-7c3b-9a1f-6d2e8b4c7a95');
    const sameMillisecond = minted('0190d7c4-5e2a-7c3b-9a1f-1f0e9d8c7b6a');
    if (prefixed === null || sameMillisecond === null) throw new Error('expected asset IDs');
    for (const relPath of ['img/photo.png', '.hidden', 'a.sync-park-deadbeef.png'] as RelPath[])
      for (const assetId of [ID, prefixed, sameMillisecond])
        expect(parkedOriginOf(parkingPath(relPath, assetId), assetId)).toBe(relPath);
    expect(parkingPath('img/photo.png' as RelPath, prefixed)).toBe(
      'img/photo.sync-park-8b4c7a95.png',
    );
    expect(parkingPath('img/photo.png' as RelPath, sameMillisecond)).not.toBe(
      parkingPath('img/photo.png' as RelPath, prefixed),
    );
    expect(
      parkedOriginOf(parkingPath('img/photo.png' as RelPath, prefixed), sameMillisecond),
    ).toBeNull();
  });

  test('a conflict copy parks and comes back under its own name', () => {
    const copy = 'src/a.ts.sync-conflict-20260922-130405-ab12cd' as RelPath;
    const parked = parkingPath(copy, ID);
    expect(parked).not.toBe(copy);
    expect(parkedOriginOf(parked, ID)).toBe(copy);
    expect(parkedOriginOf(copy, ID)).toBeNull();
  });
});

describe('sameStatHints', () => {
  test('is false when either side is null', () => {
    expect(sameStatHints(null, { ino: '1', size: 2, mtimeMs: 3 })).toBe(false);
    expect(sameStatHints({ ino: '1', size: 2, mtimeMs: 3 }, null)).toBe(false);
  });

  test('compares inode, size and mtime', () => {
    const hints = { ino: '1', size: 2, mtimeMs: 3 };

    expect(sameStatHints(hints, { ...hints })).toBe(true);
    expect(sameStatHints(hints, { ...hints, mtimeMs: 4 })).toBe(false);
  });
});

describe('the executable bit', () => {
  test('a file mode with any execute permission declares the bit on macOS and Linux', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      expect(executableBitOf(0o755, platform)).toBe(true);
      expect(executableBitOf(0o744, platform)).toBe(true);
      expect(executableBitOf(0o701, platform)).toBe(true);
      expect(executableBitOf(0o644, platform)).toBe(false);
      expect(executableBitOf(0o600, platform)).toBe(false);
    }
  });

  test('Windows declares no bit, so an edit made there keeps the stored one', () => {
    expect(executableBitOf(0o755, 'win32')).toBeUndefined();
    expect(executableBitOf(0o666, 'win32')).toBeUndefined();
  });

  test('a carried bit grants execute to the owner and to whoever may already read the file, and keeps the other permission bits', () => {
    expect(carriedMode(0o644, true)).toBe(0o755);
    expect(carriedMode(0o640, true)).toBe(0o750);
    expect(carriedMode(0o600, true)).toBe(0o700);
    expect(carriedMode(0o664, true)).toBe(0o775);
    expect(carriedMode(0o4755, true)).toBe(0o4755);
    expect(carriedMode(0o200, true)).toBe(0o300);
  });

  test('a cleared bit removes every execute permission and keeps the rest', () => {
    expect(carriedMode(0o755, false)).toBe(0o644);
    expect(carriedMode(0o711, false)).toBe(0o600);
    expect(carriedMode(0o644, false)).toBe(0o644);
  });

  test('a record that carries no bit leaves the local mode as it is', () => {
    expect(carriedMode(0o755, undefined)).toBe(0o755);
    expect(carriedMode(0o600, undefined)).toBe(0o600);
  });
});

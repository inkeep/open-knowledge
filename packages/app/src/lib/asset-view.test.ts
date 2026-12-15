import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { describe, expect, test } from 'vitest';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import {
  assetVersionViewOf,
  assetViewOf,
  listedAssetView,
  viewerExtensionOf,
  viewerExtensionOfPath,
} from './asset-view';

const KIB = 1024;

describe('the view a listed file offers', () => {
  test.each([
    ['deck.zip', 'zip'],
    ['report.docx', 'docx'],
    ['sheet.xlsx', 'xlsx'],
    ['bundle.7z', '7z'],
    ['blob.bin', 'generic'],
  ])(
    '%s sniffed as %s is not offered as text, so its body is never fetched as text',
    (path, assetClass) => {
      expect(listedAssetView({ path, assetClass, size: 600 * KIB })).toEqual({ kind: 'card' });
    },
  );

  test('a file sniffed as text with no media kind of its own opens as text', () => {
    expect(listedAssetView({ path: 'notes.dat', assetClass: 'text', size: 600 * KIB })).toEqual({
      kind: 'text',
    });
  });

  test('an empty file named with a textual type is still offered as text', () => {
    expect(
      listedAssetView({ path: 'notes.dat', extension: 'dat', assetClass: 'json', size: 0 }),
    ).toEqual({ kind: 'card-offering-text' });
  });

  test('an animated PNG the cloud typed as apng is still drawn when its kind comes from its name', () => {
    expect(listedAssetView({ path: 'anim.png', assetClass: 'apng', size: 600 * KIB })).toEqual({
      kind: 'image',
    });
  });

  test('an image in a skill folder, classed before its bytes were read, is still drawn from its name', () => {
    expect(
      listedAssetView({ path: 'skills/demo/diagram.png', assetClass: 'skillfile', size: 4 * KIB }),
    ).toEqual({ kind: 'image' });
  });

  test('an SVG in a skill folder, classed before its bytes were read, is not drawn, since it is served untyped', () => {
    expect(
      listedAssetView({ path: 'skills/demo/diagram.svg', assetClass: 'skillfile', size: 4 * KIB }),
    ).toEqual({ kind: 'card' });
  });

  test('a file named as an image whose bytes sniffed as a PDF opens the PDF view', () => {
    expect(listedAssetView({ path: 'scan.png', assetClass: 'pdf', size: 600 * KIB })).toEqual({
      kind: 'pdf',
    });
  });

  test('a file named as an image whose bytes sniffed as nothing known is not drawn', () => {
    expect(listedAssetView({ path: 'photo.png', assetClass: 'generic', size: 600 * KIB })).toEqual({
      kind: 'card',
    });
  });

  test('a file whose class was never sniffed is offered as text up to the text limit', () => {
    expect(listedAssetView({ path: 'blob.dat', assetClass: undefined, size: 600 * KIB })).toEqual({
      kind: 'card-offering-text',
    });
  });
});

describe('the view a stored file opens with once its class is listed', () => {
  test.each([null, 'image', 'pdf', 'text', 'video'] as const)(
    'a skill-folder PNG draws as an image whatever kind its entry point guessed (%s)',
    (mediaKind) => {
      expect(
        assetViewOf({
          mediaKind,
          name: 'skills/demo/LOGO.PNG',
          assetClass: 'skillfile',
          byteLength: 4 * KIB,
        }),
      ).toEqual({ kind: 'image' });
    },
  );

  test.each([null, 'image'] as const)(
    'a skill-folder SVG shows the file card whatever kind its entry point guessed (%s), since it is served untyped',
    (mediaKind) => {
      expect(
        assetViewOf({
          mediaKind,
          name: 'skills/demo/logo.svg',
          assetClass: 'skillfile',
          byteLength: 4 * KIB,
        }),
      ).toEqual({ kind: 'card' });
    },
  );

  test.each([
    ['icon.bmp', 'bmp'],
    ['favicon.ico', 'ico'],
    ['anim.apng', 'apng'],
  ])('%s stored as %s draws as an image', (path, assetClass) => {
    expect(listedAssetView({ path, assetClass, size: 4 * KIB })).toEqual({ kind: 'image' });
  });

  test.each([
    ['photo.png', 'heic'],
    ['photo.heif', 'heif'],
    ['scan.tiff', 'tiff'],
  ])('%s stored as %s shows the file card, since Chromium cannot decode it', (path, assetClass) => {
    expect(listedAssetView({ path, assetClass, size: 4 * KIB })).toEqual({ kind: 'card' });
    expect(
      assetViewOf({ mediaKind: 'image', name: path, assetClass, byteLength: 4 * KIB }),
    ).toEqual({ kind: 'card' });
  });

  test('a file whose class is not listed yet opens with the kind its entry point gave', () => {
    expect(
      assetViewOf({
        mediaKind: 'image',
        name: 'icon.bmp',
        assetClass: undefined,
        byteLength: 4 * KIB,
      }),
    ).toEqual({ kind: 'image' });
    expect(
      assetViewOf({
        mediaKind: null,
        name: 'photo.png',
        assetClass: undefined,
        byteLength: 4 * KIB,
      }),
    ).toEqual({ kind: 'card-offering-text' });
  });
});

function versionRead(
  held: Pick<AssetVersion, 'name' | 'contentType' | 'assetClass'>,
): AssetVersion {
  return {
    brainId: FIXTURE_BRAIN_ID,
    assetId: 'ast_01jxk2m3n4p5q6r7s8t9v0w1x2',
    version: 'v1',
    etag: `"sha256-${'a'.repeat(64)}"`,
    size: 4 * KIB,
    source: 'upload',
    createdAt: '2026-11-01T09:00:00.000Z',
    current: false,
    restoredFrom: null,
    ...held,
  };
}

describe('the view a past version of a stored file previews with', () => {
  test.each([
    {
      name: 'LOGO.PNG',
      contentType: 'application/octet-stream',
      assetClass: 'skillfile',
      kind: 'image',
    },
    {
      name: 'logo.svg',
      contentType: 'application/octet-stream',
      assetClass: 'skillfile',
      kind: 'card',
    },
    { name: 'scan.tiff', contentType: 'image/tiff', assetClass: 'tiff', kind: 'card' },
    { name: 'photo.heic', contentType: 'image/heic', assetClass: 'heic', kind: 'card' },
    { name: 'photo.heif', contentType: 'image/heif', assetClass: 'heif', kind: 'card' },
    { name: 'anim.apng', contentType: 'image/apng', assetClass: 'apng', kind: 'image' },
    { name: 'diagram.mmd', contentType: 'text/plain', assetClass: 'text', kind: 'mermaid' },
    { name: 'paper.pdf', contentType: 'application/pdf', assetClass: 'pdf', kind: 'pdf' },
    {
      name: 'blob.bin',
      contentType: 'application/octet-stream',
      assetClass: 'generic',
      kind: 'card',
    },
  ])(
    'a version of $name stored as $assetClass and typed $contentType previews as $kind',
    ({ name, contentType, assetClass, kind }) => {
      expect(assetVersionViewOf(versionRead({ name, contentType, assetClass }), false)).toEqual({
        kind,
      });
    },
  );
});

describe('the extension a file viewer reads from a file name', () => {
  test.each([
    ['.yaml', 'yaml'],
    ['settings.json', 'json'],
    ['archive.tar.gz', 'gz'],
    ['blob', ''],
    ['notes.', ''],
    ['notes.txt ', 'txt '],
  ])('%j reads as %j', (fileName, extension) => {
    expect(viewerExtensionOf(fileName)).toBe(extension);
  });
});

describe('the extension a file viewer reads from a file path', () => {
  test.each([
    ['pdf', ''],
    ['folder/mmd', ''],
    ['v1.2/notes', ''],
    ['a/report.pdf', 'pdf'],
    ['docs/diagram.mmd', 'mmd'],
  ])('%j reads as %j', (path, extension) => {
    expect(viewerExtensionOfPath(path)).toBe(extension);
  });
});

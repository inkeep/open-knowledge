import { describe, expect, test } from 'vitest';
import { storedAssetMediaKind } from './asset-type.ts';
import type { InlineAssetMediaKind } from './constants/upload.ts';

interface Row {
  readonly name: string;
  readonly assetClass: string | undefined;
  readonly mediaKind: InlineAssetMediaKind | null;
}

function rows(
  assetClass: string | undefined,
  mediaKind: InlineAssetMediaKind | null,
  names: readonly string[],
): Row[] {
  return names.map((name) => ({ name, assetClass, mediaKind }));
}

describe('the media kind a stored file previews as', () => {
  test.each(
    rows('skillfile', 'image', [
      'skills/demo/LOGO.PNG',
      'photo.jpg',
      'anim.gif',
      'pic.webp',
      'pic.avif',
      'anim.apng',
      'icon.bmp',
      'favicon.ico',
    ]),
  )('a skill-folder raster $name draws as an image', ({ name, assetClass, mediaKind }) => {
    expect(storedAssetMediaKind({ assetClass, name })).toBe(mediaKind);
  });

  test.each(rows('skillfile', null, ['skills/demo/diagram.svg', 'LOGO.SVG']))(
    'a skill-folder SVG $name shows the file card, since it is served untyped',
    ({ name, assetClass, mediaKind }) => {
      expect(storedAssetMediaKind({ assetClass, name })).toBe(mediaKind);
    },
  );

  test.each([
    ...rows('apng', 'image', ['anim.png', 'anim.apng', 'blob.dat']),
    ...rows('bmp', 'image', ['icon.bmp', 'blob.dat']),
    ...rows('ico', 'image', ['favicon.ico', 'blob.dat']),
  ])(
    '$name stored as $assetClass draws as an image whatever its name',
    ({ name, assetClass, mediaKind }) => {
      expect(storedAssetMediaKind({ assetClass, name })).toBe(mediaKind);
    },
  );

  test.each([
    ...rows('heic', null, ['photo.heic', 'photo.png']),
    ...rows('heif', null, ['photo.heif', 'photo.png']),
    ...rows('tiff', null, ['scan.tiff', 'scan.tif', 'photo.png']),
    ...rows('skillfile', null, ['photo.heic', 'photo.heif', 'scan.tif', 'scan.tiff']),
  ])(
    '$name stored as $assetClass shows the file card, since Chromium cannot decode it',
    ({ name, assetClass, mediaKind }) => {
      expect(storedAssetMediaKind({ assetClass, name })).toBe(mediaKind);
    },
  );

  test.each([
    ...rows('png', 'image', ['photo.png', 'photo.jpg']),
    ...rows('jpg', 'image', ['photo.jpg']),
    ...rows('jpeg', 'image', ['photo.jpeg']),
    ...rows('gif', 'image', ['anim.gif']),
    ...rows('webp', 'image', ['pic.webp']),
    ...rows('avif', 'image', ['pic.avif']),
    ...rows('svg', 'image', ['icon.svg']),
  ])('$name stored as $assetClass draws as an image', ({ name, assetClass, mediaKind }) => {
    expect(storedAssetMediaKind({ assetClass, name })).toBe(mediaKind);
  });

  test.each([
    ...rows('text', 'mermaid', ['diagram.mmd', 'docs/flow.mermaid']),
    ...rows('text', 'text', ['notes.txt', 'Makefile', 'photo.png', 'src/a.ts']),
  ])('a text file $name previews as $mediaKind by its name', ({ name, assetClass, mediaKind }) => {
    expect(storedAssetMediaKind({ assetClass, name })).toBe(mediaKind);
  });

  test.each([
    ...rows('pdf', 'pdf', ['paper.pdf', 'scan.png']),
    ...rows('mp4', 'video', ['demo.mp4']),
    ...rows('mp3', 'audio', ['clip.mp3']),
  ])('$name stored as $assetClass previews as $mediaKind', ({ name, assetClass, mediaKind }) => {
    expect(storedAssetMediaKind({ assetClass, name })).toBe(mediaKind);
  });

  test.each(rows('generic', null, ['blob.bin', 'photo.png', 'notes.txt', 'tool.exe']))(
    '$name of no known kind shows the file card whatever its name',
    ({ name, assetClass, mediaKind }) => {
      expect(storedAssetMediaKind({ assetClass, name })).toBe(mediaKind);
    },
  );

  test.each([
    ...rows('json', null, ['notes.dat']),
    ...rows('json', 'text', ['config.json']),
    ...rows('skillfile', null, ['skills/demo/run.sh']),
    ...rows('zip', null, ['deck.zip']),
    ...rows('docx', null, ['report.docx']),
  ])('$name stored as $assetClass previews as $mediaKind', ({ name, assetClass, mediaKind }) => {
    expect(storedAssetMediaKind({ assetClass, name })).toBe(mediaKind);
  });

  test.each([
    ...rows('skillfile', 'pdf', ['skills/demo/guide.pdf']),
    ...rows('skillfile', 'video', ['skills/demo/demo.mp4']),
    ...rows('skillfile', 'audio', ['skills/demo/clip.mp3']),
  ])(
    'a skill-folder $name opens in the $mediaKind view its name gives',
    ({ name, assetClass, mediaKind }) => {
      expect(storedAssetMediaKind({ assetClass, name })).toBe(mediaKind);
    },
  );

  test.each([
    ...rows(undefined, 'image', ['photo.png', 'icon.bmp', 'favicon.ico', 'anim.apng']),
    ...rows(undefined, null, ['blob.dat', 'photo.heic']),
    ...rows(undefined, 'mermaid', ['diagram.mmd']),
    ...rows(undefined, 'pdf', ['paper.pdf']),
  ])(
    '$name previews by its name as $mediaKind until its stored class is known, a BMP, ICO or APNG name drawing as an image like other drawable rasters',
    ({ name, assetClass, mediaKind }) => {
      expect(storedAssetMediaKind({ assetClass, name })).toBe(mediaKind);
    },
  );
});

import {
  ALLOWED_AUDIO_MIME_TYPES,
  ALLOWED_IMAGE_MIME_TYPES,
  ALLOWED_PDF_MIME_TYPES,
  ALLOWED_VIDEO_MIME_TYPES,
} from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import { filterAssetsByAccept } from './filter-assets-by-accept.ts';
import { validateMediaUrl } from './validate-media-url.ts';

const NO_CLASSES: ReadonlyMap<string, string> = new Map();

const STORED_CLASSES: ReadonlyMap<string, string> = new Map([
  ['media/photo.png', 'png'],
  ['media/photo.PNG', 'png'],
  ['media/anim-as.png', 'apng'],
  ['media/icon.bmp', 'bmp'],
  ['media/favicon.ico', 'ico'],
  ['media/anim.apng', 'apng'],
  ['media/png-named.bmp', 'png'],
  ['media/photo.heic', 'heic'],
  ['media/scan.tiff', 'tiff'],
  ['skills/s/logo.png', 'skillfile'],
  ['skills/s/logo.PNG', 'skillfile'],
  ['skills/s/icon.svg', 'skillfile'],
  ['skills/s/icon.bmp', 'skillfile'],
  ['skills/s/favicon.ico', 'skillfile'],
  ['skills/s/anim.apng', 'skillfile'],
]);

const STORED_MEDIA_CLASSES: ReadonlyMap<string, string> = new Map([
  ['media/clip.mp4', 'mp4'],
  ['media/voice.m4a', 'mp4'],
  ['media/song.mp3', 'mp3'],
  ['media/track.mp4', 'mp3'],
]);

const PATHS = [
  'assets/photo.png',
  'assets/photo.jpg',
  'assets/clip.mp4',
  'assets/clip.webm',
  'assets/song.mp3',
  'assets/song.wav',
  'docs/handbook.pdf',
  'docs/notes.txt',
  'assets/icon.svg',
  'docs/spec.docx',
];

describe('filterAssetsByAccept', () => {
  test('image accept → only image extensions, svg included', () => {
    const out = filterAssetsByAccept(PATHS, ALLOWED_IMAGE_MIME_TYPES, NO_CLASSES);
    expect(out.sort()).toEqual(['assets/icon.svg', 'assets/photo.jpg', 'assets/photo.png'].sort());
  });

  test('video accept → only video extensions (mp4/webm)', () => {
    const out = filterAssetsByAccept(PATHS, ALLOWED_VIDEO_MIME_TYPES, NO_CLASSES);
    expect(out.sort()).toEqual(['assets/clip.mp4', 'assets/clip.webm'].sort());
  });

  test('audio accept → only audio extensions (mp3/wav)', () => {
    const out = filterAssetsByAccept(PATHS, ALLOWED_AUDIO_MIME_TYPES, NO_CLASSES);
    expect(out.sort()).toEqual(['assets/song.mp3', 'assets/song.wav'].sort());
  });

  test('pdf accept → only pdf', () => {
    const out = filterAssetsByAccept(PATHS, ALLOWED_PDF_MIME_TYPES, NO_CLASSES);
    expect(out).toEqual(['docs/handbook.pdf']);
  });

  test('wildcard ["*/*"] → every path (File descriptor case)', () => {
    const out = filterAssetsByAccept(PATHS, ['*/*'], NO_CLASSES);
    expect(out.sort()).toEqual([...PATHS].sort());
  });

  test('mixed accept (image + video) → union of kinds', () => {
    const out = filterAssetsByAccept(
      PATHS,
      [...ALLOWED_IMAGE_MIME_TYPES, ...ALLOWED_VIDEO_MIME_TYPES],
      NO_CLASSES,
    );
    expect(out.sort()).toEqual(
      [
        'assets/clip.mp4',
        'assets/clip.webm',
        'assets/icon.svg',
        'assets/photo.jpg',
        'assets/photo.png',
      ].sort(),
    );
  });

  test('wildcard mixed into a list → short-circuits to all', () => {
    const out = filterAssetsByAccept(PATHS, ['image/png', '*/*'], NO_CLASSES);
    expect(out.sort()).toEqual([...PATHS].sort());
  });

  test('unknown MIME types → silently drop those entries from the kind set', () => {
    expect(filterAssetsByAccept(PATHS, ['application/x-custom'], NO_CLASSES)).toEqual([]);
  });

  test('mixed known + unknown MIME → known kinds still match', () => {
    expect(
      filterAssetsByAccept(PATHS, ['image/png', 'application/x-custom'], NO_CLASSES).sort(),
    ).toEqual(['assets/icon.svg', 'assets/photo.jpg', 'assets/photo.png'].sort());
  });

  test('empty accept list → empty result (no kinds wanted)', () => {
    expect(filterAssetsByAccept(PATHS, [], NO_CLASSES)).toEqual([]);
  });

  test('preserves input order (no implicit sort)', () => {
    const ordered = ['z.png', 'a.png', 'm.png'];
    expect(filterAssetsByAccept(ordered, ALLOWED_IMAGE_MIME_TYPES, NO_CLASSES)).toEqual([
      'z.png',
      'a.png',
      'm.png',
    ]);
  });

  test('files with no extension are skipped', () => {
    expect(
      filterAssetsByAccept(['README', 'LICENSE'], ALLOWED_IMAGE_MIME_TYPES, NO_CLASSES),
    ).toEqual([]);
  });

  test('case-insensitive extension matching', () => {
    expect(
      filterAssetsByAccept(['assets/PHOTO.PNG'], ALLOWED_IMAGE_MIME_TYPES, NO_CLASSES),
    ).toEqual(['assets/PHOTO.PNG']);
  });

  test('image accept with stored classes → only drawable files the image src field accepts', () => {
    const out = filterAssetsByAccept(
      STORED_CLASSES.keys(),
      ALLOWED_IMAGE_MIME_TYPES,
      STORED_CLASSES,
    );
    const rejectedByField = out.filter((path) => !validateMediaUrl(`/${path}`, 'image').valid);
    expect(rejectedByField).toEqual([]);
    expect(out).toEqual([
      'media/photo.png',
      'media/photo.PNG',
      'media/anim-as.png',
      'skills/s/logo.png',
      'skills/s/logo.PNG',
    ]);
  });

  test('a path that reads as a URL scheme is judged as the /-prefixed value the src field gets', () => {
    const schemeLike: ReadonlyMap<string, string> = new Map([
      ['notes:v2/photo', 'png'],
      ['data:x/photo.png', 'png'],
    ]);
    const out = filterAssetsByAccept(schemeLike.keys(), ALLOWED_IMAGE_MIME_TYPES, schemeLike);
    expect(validateMediaUrl('/notes:v2/photo', 'image').valid).toBe(false);
    expect(validateMediaUrl('/data:x/photo.png', 'image').valid).toBe(true);
    expect(out).toEqual(['data:x/photo.png']);
  });

  test('a file whose name holds # or ? is offered, as the src field gets its name percent-encoded', () => {
    const named = ['media/take #2.png', 'media/what?.png'];
    expect(filterAssetsByAccept(named, ALLOWED_IMAGE_MIME_TYPES, NO_CLASSES)).toEqual(named);
  });

  test('video accept with stored classes → only files the video src field accepts', () => {
    const out = filterAssetsByAccept(
      STORED_MEDIA_CLASSES.keys(),
      ALLOWED_VIDEO_MIME_TYPES,
      STORED_MEDIA_CLASSES,
    );
    expect(out.filter((path) => !validateMediaUrl(`/${path}`, 'video').valid)).toEqual([]);
    expect(out).toEqual(['media/clip.mp4']);
  });

  test('audio accept with stored classes → only files the audio src field accepts', () => {
    const out = filterAssetsByAccept(
      STORED_MEDIA_CLASSES.keys(),
      ALLOWED_AUDIO_MIME_TYPES,
      STORED_MEDIA_CLASSES,
    );
    expect(out.filter((path) => !validateMediaUrl(`/${path}`, 'audio').valid)).toEqual([]);
    expect(out).toEqual(['media/song.mp3']);
  });
});

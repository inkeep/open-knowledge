import fc from 'fast-check';
import { mimes } from 'mrmime';
import { describe, expect, test } from 'vitest';
import {
  CLOUD_ASSET_EXTENSIONS,
  GENERIC_ASSET_CLASS,
  isPublicAssetClass,
  SKILL_FILE_ASSET_EXT,
  TEXT_ASSET_CLASS,
} from './asset-type.ts';
import { CODE_FILE_EXTENSIONS, EXECUTABLE_BLOCKLIST_EXTENSIONS } from './constants/upload.ts';

type KindCategory =
  | 'image'
  | 'svg'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'office'
  | 'archive'
  | 'font'
  | 'text-data'
  | 'text'
  | 'generic'
  | 'skill-file';

const PUBLIC_CATEGORIES: ReadonlySet<KindCategory> = new Set(['image', 'video', 'audio', 'pdf']);

const KIND_CATEGORIES: Readonly<Record<string, KindCategory>> = {
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  avif: 'image',
  apng: 'image',
  heic: 'image',
  heif: 'image',
  tiff: 'image',
  bmp: 'image',
  ico: 'image',
  svg: 'svg',
  mp4: 'video',
  webm: 'video',
  mov: 'video',
  m4v: 'video',
  mkv: 'video',
  avi: 'video',
  flv: 'video',
  wmv: 'video',
  mpeg: 'video',
  mpg: 'video',
  mp3: 'audio',
  wav: 'audio',
  ogg: 'audio',
  m4a: 'audio',
  flac: 'audio',
  aac: 'audio',
  opus: 'audio',
  pdf: 'pdf',
  docx: 'office',
  xlsx: 'office',
  pptx: 'office',
  doc: 'office',
  xls: 'office',
  ppt: 'office',
  odt: 'office',
  ods: 'office',
  odp: 'office',
  pages: 'office',
  numbers: 'office',
  key: 'office',
  epub: 'office',
  mobi: 'office',
  zip: 'archive',
  '7z': 'archive',
  tar: 'archive',
  gz: 'archive',
  rar: 'archive',
  woff: 'font',
  woff2: 'font',
  ttf: 'font',
  otf: 'font',
  eot: 'font',
  csv: 'text-data',
  tsv: 'text-data',
  txt: 'text-data',
  rtf: 'text-data',
  json: 'text-data',
  yaml: 'text-data',
  yml: 'text-data',
  xml: 'text-data',
  toml: 'text-data',
  lock: 'text-data',
  gpx: 'text-data',
  [TEXT_ASSET_CLASS]: 'text',
  [GENERIC_ASSET_CLASS]: 'generic',
  [SKILL_FILE_ASSET_EXT]: 'skill-file',
};

const PUBLIC_KINDS: ReadonlySet<string> = new Set(
  Object.entries(KIND_CATEGORIES)
    .filter(([, category]) => PUBLIC_CATEGORIES.has(category))
    .map(([kind]) => kind),
);

const storedClasses = [
  ...CLOUD_ASSET_EXTENSIONS,
  TEXT_ASSET_CLASS,
  GENERIC_ASSET_CLASS,
  SKILL_FILE_ASSET_EXT,
];

const knownExtensions = [
  ...new Set([
    ...Object.keys(mimes),
    ...EXECUTABLE_BLOCKLIST_EXTENSIONS,
    ...CODE_FILE_EXTENSIONS,
    ...storedClasses,
  ]),
];

describe('public closed list', () => {
  test.each([
    ['png', true],
    ['mp4', true],
    ['pdf', true],
    ['docx', false],
    ['zip', false],
    ['exe', false],
    ['sh', false],
    ['js', false],
    ['html', false],
    ['svg', false],
    ['xml', false],
    [TEXT_ASSET_CLASS, false],
    [GENERIC_ASSET_CLASS, false],
    [SKILL_FILE_ASSET_EXT, false],
  ] as const)('a stored %s file is public: %s', (assetClass, isPublic) => {
    expect(isPublicAssetClass(assetClass)).toBe(isPublic);
  });

  test('every image kind the cloud stores other than SVG, and every media and PDF kind, is public', () => {
    const publicStored = storedClasses.filter((kind) => isPublicAssetClass(kind));
    expect(publicStored.sort()).toEqual([...PUBLIC_KINDS].sort());
  });

  test.each(storedClasses.filter((kind) => !PUBLIC_KINDS.has(kind)))(
    'a stored %s file stays member-only',
    (assetClass) => {
      expect(isPublicAssetClass(assetClass)).toBe(false);
    },
  );

  test('an extension the cloud does not list as public is member-only, including image kinds it may admit later', () => {
    const publicKnown = knownExtensions.filter((ext) => isPublicAssetClass(ext));
    expect(publicKnown.sort()).toEqual([...PUBLIC_KINDS].sort());
    expect(knownExtensions).toEqual(
      expect.arrayContaining(['jxl', 'svgz', 'heics', 'exe', 'html']),
    );
  });

  test('any other token is member-only', () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.stringMatching(/^[a-z0-9]{1,16}$/)), (token) => {
        fc.pre(!PUBLIC_KINDS.has(token));
        expect(isPublicAssetClass(token)).toBe(false);
      }),
    );
  });

  test.each(
    [...PUBLIC_KINDS].flatMap((kind) => [kind.toUpperCase(), `.${kind}`, ` ${kind}`, `${kind} `]),
  )('the class token must match exactly: %j is member-only', (token) => {
    expect(isPublicAssetClass(token)).toBe(false);
  });
});

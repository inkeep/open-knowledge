import { describe, expect, test } from 'vitest';
import { assetClassOfBytes, isNonTextAssetClass, isTextKind } from './asset-type.ts';

const HOLDS_TEXT = [
  'text',
  'skillfile',
  'svg',
  'txt',
  'csv',
  'tsv',
  'json',
  'yaml',
  'yml',
  'xml',
  'toml',
  'lock',
  'gpx',
  'rtf',
];

const TEXT_STORED_UNDER_A_BINARY_TYPE = [
  ['bmp', 'BMI,weight,height\n1,70,180\n'],
  ['gif', 'GIF format notes\n'],
  ['mp3', 'ID3 tag notes here and more text\n'],
  ['flac', 'fLaC hello\n'],
  ['mp4', '....ftypmp42 hello world'],
  ['wav', 'RIFF1234WAVE notes'],
  ['webp', 'RIFF1234WEBPVP8 notes'],
  ['zip', 'PK\u0003\u0004hello world zip notes here and more and more text to fill'],
  ['flv', 'FLV\u0001 notes\n'],
  ['woff', 'wOFFOTTO notes here\n'],
  ['rar', 'Rar!\u001a\u0007\u0001 notes\n'],
  ['tar', `${'a'.repeat(257)}ustar  ${'b'.repeat(300)}`],
  ['mobi', `${'a'.repeat(60)}BOOKMOBI${'b'.repeat(40)}`],
] as const;

const ascii = (text: string): number[] => [...new TextEncoder().encode(text)];

const NON_TEXT_HEADS: readonly (readonly [string, readonly number[]])[] = [
  [
    'png',
    [
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0,
      1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0x90, 0x77, 0x53, 0xde,
    ],
  ],
  ['jpg', [0xff, 0xd8, 0xff, 0xe0]],
  ['tiff', [0x49, 0x49, 0x2a, 0x00, 8, 0, 0, 0]],
  ['ico', [0x00, 0x00, 0x01, 0x00, 1, 0]],
  ['ttf', [0x00, 0x01, 0x00, 0x00, 0x00]],
  ['otf', [0x4f, 0x54, 0x54, 0x4f, 0x00]],
  ['mpg', [0x00, 0x00, 0x01, 0xba, 0x44]],
  ['aac', [0xff, 0xf1, 0x50, 0x80]],
  ['gz', [0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0, 3]],
  ['7z', [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]],
  ['webm', [0x1a, 0x45, 0xdf, 0xa3, 0x87, 0x42, 0x82, 0x84, ...ascii('webm')]],
  ['mkv', [0x1a, 0x45, 0xdf, 0xa3, 0x8b, 0x42, 0x82, 0x88, ...ascii('matroska')]],
];

describe('isNonTextAssetClass', () => {
  test.each(HOLDS_TEXT)('%s may hold text, so its bytes are still probed', (assetClass) => {
    expect(isNonTextAssetClass(assetClass)).toBe(false);
  });

  test('generic never holds text, since storage found its bytes were not text', () => {
    expect(isNonTextAssetClass('generic')).toBe(true);
  });

  test.each(TEXT_STORED_UNDER_A_BINARY_TYPE)(
    'a text upload storage files as %s is still probed',
    async (assetClass, text) => {
      const bytes = new TextEncoder().encode(text);

      expect(isTextKind(bytes)).toBe(true);
      expect(await assetClassOfBytes(bytes)).toBe(assetClass);
      expect(isNonTextAssetClass(assetClass)).toBe(false);
    },
  );

  test.each(NON_TEXT_HEADS)(
    '%s skips the probe, and storage gives it only from bytes that are not text',
    async (assetClass, head) => {
      const bytes = Uint8Array.from([...head, ...ascii(' notes'.repeat(40))]);

      expect(await assetClassOfBytes(bytes)).toBe(assetClass);
      expect(isTextKind(bytes)).toBe(false);
      expect(isNonTextAssetClass(assetClass)).toBe(true);
    },
  );

  test('a PDF skips the probe even though its header is text', async () => {
    const bytes = new TextEncoder().encode('%PDF-1.4 notes\n');

    expect(await assetClassOfBytes(bytes)).toBe('pdf');
    expect(isNonTextAssetClass('pdf')).toBe(true);
  });
});

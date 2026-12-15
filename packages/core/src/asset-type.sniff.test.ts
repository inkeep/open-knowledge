import { gzipSync } from 'node:zlib';
import { expect, test } from 'vitest';
import { cloudAssetExtFor, cloudAssetExtFromSniff, SNIFF_HEAD_BYTES } from './asset-type.ts';

function tarBytes(): Uint8Array {
  const header = new Uint8Array(512);
  const ascii = (text: string, offset: number) =>
    header.set(new TextEncoder().encode(text), offset);
  const body = new TextEncoder().encode('hello\n');
  ascii('readme.txt', 0);
  ascii('0000644\0', 100);
  ascii('0000000\0', 108);
  ascii('0000000\0', 116);
  ascii(`${body.byteLength.toString(8).padStart(11, '0')}\0`, 124);
  ascii('00000000000\0', 136);
  ascii('        ', 148);
  ascii('0', 156);
  ascii('ustar\0', 257);
  ascii('00', 263);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  ascii(`${checksum.toString(8).padStart(6, '0')}\0 `, 148);
  const tar = new Uint8Array(512 * 4);
  tar.set(header, 0);
  tar.set(body, 512);
  return tar;
}

function tiffWithLateDirectory(byteOrder: 'II' | 'MM'): Uint8Array {
  const directoryOffset = SNIFF_HEAD_BYTES * 2;
  const bytes = new Uint8Array(directoryOffset + 6);
  const view = new DataView(bytes.buffer);
  const little = byteOrder === 'II';
  bytes.set(new TextEncoder().encode(byteOrder), 0);
  view.setUint16(2, 42, little);
  view.setUint32(4, directoryOffset, little);
  return bytes;
}

test('a gzipped tarball is admitted under the gz kind the cloud stores', async () => {
  expect(await cloudAssetExtFor('upload', gzipSync(tarBytes()))).toBe('gz');
});

test('plain gzip and an uncompressed tarball keep their own kinds', async () => {
  expect(await cloudAssetExtFor('upload', gzipSync('plain text'))).toBe('gz');
  expect(await cloudAssetExtFor('upload', tarBytes())).toBe('tar');
});

test.each(['II', 'MM'] as const)(
  'a %s TIFF whose directory sits past the sniff window is still a tiff',
  async (order) => {
    expect(await cloudAssetExtFor('upload', tiffWithLateDirectory(order))).toBe('tiff');
  },
);

test('the tiff signature fallback applies only when the sniffer named nothing', () => {
  const head = tiffWithLateDirectory('II').subarray(0, SNIFF_HEAD_BYTES);
  expect(cloudAssetExtFromSniff(undefined, head)).toBe('tiff');
  expect(cloudAssetExtFromSniff('cr2', head)).toBeUndefined();
});

test.each([
  ['text named like an image', new TextEncoder().encode('This is text pretending to be a PNG.\n')],
  ['a legacy Office container', new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])],
  ['an empty file', new Uint8Array(0)],
])('%s names no admitted kind', async (_label, bytes) => {
  expect(await cloudAssetExtFor('upload', bytes)).toBeUndefined();
});

test('sandboxed html is never an admitted kind even when named directly', () => {
  expect(cloudAssetExtFromSniff('html', new Uint8Array(0))).toBeUndefined();
});

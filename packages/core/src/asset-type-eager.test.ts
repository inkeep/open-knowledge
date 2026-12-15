import { describe, expect, test } from 'vitest';
import { cloudAssetClassFor as lazyCloudAssetClassFor } from './asset-type.ts';
import { cloudAssetClassFor } from './asset-type-eager.ts';

const utf8 = (text: string) => new TextEncoder().encode(text);

const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89,
]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
const EXE = Uint8Array.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0x04, 0x00, 0, 0]);
const NO_BYTES = new Uint8Array();

describe('the eagerly loaded class sniff names the class the server chooses', () => {
  test.each([
    { label: 'a JPEG named like a PNG', name: 'photo.png', bytes: JPEG, expected: 'jpg' },
    { label: 'a PNG', name: 'logo.png', bytes: PNG, expected: 'png' },
    {
      label: 'a shell script',
      name: 'run.sh',
      bytes: utf8('#!/bin/sh\necho hi\n'),
      expected: 'text',
    },
    { label: 'JSON', name: 'data.json', bytes: utf8('{"a":1}\n'), expected: 'text' },
    { label: 'a Makefile', name: 'Makefile', bytes: utf8('all:\n\techo hi\n'), expected: 'text' },
    {
      label: 'text named like a PNG',
      name: 'notes.png',
      bytes: utf8('just some notes'),
      expected: 'text',
    },
    { label: 'an executable', name: 'tool.exe', bytes: EXE, expected: 'generic' },
    {
      label: 'an empty PNG, typed by its name',
      name: 'empty.png',
      bytes: NO_BYTES,
      expected: 'png',
    },
    {
      label: 'an empty Python file, with no listed kind',
      name: '__init__.py',
      bytes: NO_BYTES,
      expected: 'text',
    },
  ])('$label is classed $expected', async ({ name, bytes, expected }) => {
    expect(await cloudAssetClassFor(name, bytes)).toBe(expected);
    expect(await lazyCloudAssetClassFor(name, bytes)).toBe(expected);
  });
});

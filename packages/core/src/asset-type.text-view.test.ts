import { describe, expect, test } from 'vitest';
import { assetTextViewOf, TEXT_KIND_PROBE_BYTES } from './asset-type.ts';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const latin1 = (text: string): Uint8Array => Uint8Array.from(text, (char) => char.charCodeAt(0));

function asciiWith(length: number, overrides: Readonly<Record<number, number>>): Uint8Array {
  const bytes = new Uint8Array(length).fill(0x61);
  for (const [offset, byte] of Object.entries(overrides)) bytes[Number(offset)] = byte;
  return bytes;
}

describe('the text view of a file', () => {
  test('UTF-8 text reads as the text it holds', () => {
    const source = 'export const answer = 42; // héllo — 世界\n';
    expect(assetTextViewOf(utf8(source))).toEqual({ kind: 'text', text: source });
  });

  test('an empty file reads as empty text', () => {
    expect(assetTextViewOf(new Uint8Array(0))).toEqual({ kind: 'text', text: '' });
  });

  test('a leading byte-order mark stays in the text', () => {
    expect(assetTextViewOf(utf8('\uFEFFname,size\n'))).toEqual({
      kind: 'text',
      text: '\uFEFFname,size\n',
    });
  });

  test('a NUL in the first 8000 bytes makes the file not text', () => {
    expect(assetTextViewOf(asciiWith(9000, { 7999: 0x00 }))).toEqual({ kind: 'not-text' });
  });

  test('a Latin-1 file is not text', () => {
    expect(assetTextViewOf(latin1('Grüße aus Köln\n'))).toEqual({ kind: 'not-text' });
  });

  test('a multibyte character cut at byte 8000 reads whole', () => {
    const source = `${'a'.repeat(TEXT_KIND_PROBE_BYTES - 2)}€ tail\n`;
    expect(assetTextViewOf(utf8(source))).toEqual({ kind: 'text', text: source });
  });

  test('an invalid byte past the first 8000 bytes reads as a replacement character', () => {
    const view = assetTextViewOf(asciiWith(8100, { 8050: 0xff }));
    expect(view.kind).toBe('text');
    expect(view.kind === 'text' ? view.text.indexOf('\uFFFD') : -1).toBe(8050);
  });

  test('a NUL past the first 8000 bytes stays in the text', () => {
    const view = assetTextViewOf(asciiWith(8100, { 8050: 0x00 }));
    expect(view.kind === 'text' ? view.text.indexOf('\u0000') : -1).toBe(8050);
  });
});

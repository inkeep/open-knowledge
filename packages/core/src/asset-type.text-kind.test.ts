import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import { decodeWholeFileUtf8, isTextKind, TEXT_KIND_PROBE_BYTES } from './asset-type.ts';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const latin1 = (text: string): Uint8Array => Uint8Array.from(text, (char) => char.charCodeAt(0));

function asciiWith(length: number, overrides: Readonly<Record<number, number>>): Uint8Array {
  const bytes = new Uint8Array(length).fill(0x61);
  for (const [offset, byte] of Object.entries(overrides)) bytes[Number(offset)] = byte;
  return bytes;
}

const nonNulCodePoint = fc
  .oneof(fc.integer({ min: 1, max: 0xd7ff }), fc.integer({ min: 0xe000, max: 0x10ffff }))
  .map((codePoint) => String.fromCodePoint(codePoint));

const nonNulText = (maxLength: number) => fc.string({ unit: nonNulCodePoint, maxLength });

describe('text kind', () => {
  test('a file of plain UTF-8 text with no NUL is text', () => {
    expect(isTextKind(utf8('#!/bin/sh\necho "héllo — 世界"\n'))).toBe(true);
  });

  test('the probe covers the first 8000 bytes', () => {
    expect(TEXT_KIND_PROBE_BYTES).toBe(8000);
  });

  test('an empty file is text', () => {
    expect(isTextKind(new Uint8Array(0))).toBe(true);
  });

  test('a file with a leading byte-order mark is text', () => {
    expect(isTextKind(utf8('\uFEFF{"name": "ok"}\n'))).toBe(true);
  });

  test('a Latin-1 file is not text', () => {
    expect(isTextKind(latin1('Grüße aus Köln\n'))).toBe(false);
  });

  test('a NUL at the last probed byte makes the file not text', () => {
    expect(isTextKind(asciiWith(9000, { 7999: 0x00 }))).toBe(false);
  });

  test('a NUL only at byte 8000 or later leaves the file text', () => {
    expect(isTextKind(asciiWith(9000, { 8000: 0x00, 8500: 0x00 }))).toBe(true);
  });

  test('a multibyte character cut at byte 8000 leaves the file text', () => {
    const bytes = utf8(`${'a'.repeat(TEXT_KIND_PROBE_BYTES - 2)}€ tail`);
    expect(bytes.subarray(TEXT_KIND_PROBE_BYTES - 2, TEXT_KIND_PROBE_BYTES + 1)).toEqual(
      Uint8Array.of(0xe2, 0x82, 0xac),
    );
    expect(isTextKind(bytes)).toBe(true);
  });

  test('a probe of exactly 8000 bytes that stops inside a character is text', () => {
    const head = utf8(`${'a'.repeat(TEXT_KIND_PROBE_BYTES - 1)}😀`).subarray(
      0,
      TEXT_KIND_PROBE_BYTES,
    );
    expect(isTextKind(head)).toBe(true);
  });

  test('a short file that ends inside a character is not text', () => {
    expect(isTextKind(utf8('price: €').subarray(0, 9))).toBe(false);
  });

  test('a sequence already invalid before the 8000-byte boundary is not text', () => {
    expect(isTextKind(asciiWith(9000, { 7998: 0xe0, 7999: 0x80 }))).toBe(false);
  });

  test.each([
    ['a lone continuation byte', [0x80]],
    ['an overlong encoding of "/"', [0xc0, 0xaf]],
    ['an encoded surrogate half', [0xed, 0xa0, 0x80]],
    ['a code point above U+10FFFF', [0xf4, 0x90, 0x80, 0x80]],
    ['an 0xFF byte', [0xff]],
  ])('%s inside the probe makes the file not text', (_label, sequence) => {
    const bytes = new Uint8Array([...utf8('ok '), ...sequence, ...utf8(' ok')]);
    expect(isTextKind(bytes)).toBe(false);
  });

  test('any NUL-free UTF-8 is text wherever its characters fall against the boundary', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: TEXT_KIND_PROBE_BYTES - 8, max: TEXT_KIND_PROBE_BYTES }),
        nonNulText(12),
        nonNulText(40),
        (padding, edge, tail) => {
          expect(isTextKind(utf8(`${'a'.repeat(padding)}${edge}${tail}`))).toBe(true);
        },
      ),
      { numRuns: 300 },
    );
  });

  test('a NUL inside the probe always makes the file not text, and one after it never does', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 8999 }), (offset) => {
        expect(isTextKind(asciiWith(9000, { [offset]: 0x00 }))).toBe(
          offset >= TEXT_KIND_PROBE_BYTES,
        );
      }),
      { numRuns: 300 },
    );
  });

  test('an invalid byte inside the probe always makes the file not text, and one after it never does', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 8999 }), (offset) => {
        expect(isTextKind(asciiWith(9000, { [offset]: 0xff }))).toBe(
          offset >= TEXT_KIND_PROBE_BYTES,
        );
      }),
      { numRuns: 300 },
    );
  });
});

describe('whole-file UTF-8 decode', () => {
  test('a UTF-8 file decodes to its text', () => {
    expect(decodeWholeFileUtf8(utf8('line one\r\nline two — ✓\n'))).toBe(
      'line one\r\nline two — ✓\n',
    );
  });

  test('a leading byte-order mark is kept in the decoded text', () => {
    expect(decodeWholeFileUtf8(Uint8Array.of(0xef, 0xbb, 0xbf, 0x23, 0x20, 0x41))).toBe(
      '\uFEFF# A',
    );
  });

  test('an empty file decodes to empty text', () => {
    expect(decodeWholeFileUtf8(new Uint8Array(0))).toBe('');
  });

  test('a Latin-1 file fails the decode', () => {
    expect(decodeWholeFileUtf8(latin1('# Café notes\n'))).toBeUndefined();
  });

  test('one invalid byte past offset 8000 fails the decode though the file is text', () => {
    const bytes = asciiWith(9000, { 8500: 0xff });
    expect(isTextKind(bytes)).toBe(true);
    expect(decodeWholeFileUtf8(bytes)).toBeUndefined();
  });

  test('a file that ends inside a character fails the decode', () => {
    const bytes = utf8(`${'a'.repeat(TEXT_KIND_PROBE_BYTES - 1)}😀`).subarray(
      0,
      TEXT_KIND_PROBE_BYTES,
    );
    expect(decodeWholeFileUtf8(bytes)).toBeUndefined();
  });

  test('every well-formed text round-trips through its UTF-8 bytes, byte-order mark included', () => {
    fc.assert(
      fc.property(fc.boolean(), fc.string({ unit: 'grapheme', maxLength: 200 }), (bom, text) => {
        const source = bom ? `\uFEFF${text}` : text;
        expect(decodeWholeFileUtf8(utf8(source))).toBe(source);
      }),
      { numRuns: 300 },
    );
  });
});

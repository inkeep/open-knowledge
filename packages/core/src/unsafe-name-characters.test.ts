import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import {
  encodeNameForLink,
  encodeRfc8187,
  escapeNameForDisplay,
  escapeNameForPrompt,
  escapeStrayTagCharacters,
  escapeStrayTagCharactersInNames,
  holdsStrayTagCharacter,
  holdsUnsafeNameCharacter,
  namedContentDisposition,
  spellNameByCodePoint,
  stripNameForDownload,
} from './unsafe-name-characters.ts';

test('spelling a name by code point writes every character outside printable ASCII in the display notation', () => {
  expect(spellNameByCodePoint('Cafe\u0301 \u00e9\u{1F600}.md')).toBe(
    'Cafe\\u0301 \\u00e9\\u{1f600}.md',
  );
  expect(spellNameByCodePoint('plain-name.md')).toBe('plain-name.md');
});

const UNSAFE_CODE_POINTS: readonly number[] = [
  ...Array.from({ length: 0x20 }, (_, offset) => offset),
  ...Array.from({ length: 0x21 }, (_, offset) => 0x7f + offset),
  0x061c,
  0x200b,
  0x200e,
  0x200f,
  0x2028,
  0x2029,
  0x202a,
  0x202b,
  0x202c,
  0x202d,
  0x202e,
  0x2066,
  0x2067,
  0x2068,
  0x2069,
  0xfeff,
];

const UNSAFE = new Set(UNSAFE_CODE_POINTS);

const isSurrogate = (codePoint: number): boolean => codePoint >= 0xd800 && codePoint <= 0xdfff;

const visible = (codePoint: number): string => `\\u${codePoint.toString(16).padStart(4, '0')}`;

const utf8PercentEncoded = (character: string): string =>
  Array.from(
    new TextEncoder().encode(character),
    (byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`,
  ).join('');

const isTagCharacter = (codePoint: number): boolean => codePoint >= 0xe0000 && codePoint <= 0xe007f;

const safeCodePoint = fc
  .integer({ min: 0, max: 0x10ffff })
  .filter(
    (codePoint) => !UNSAFE.has(codePoint) && !isSurrogate(codePoint) && !isTagCharacter(codePoint),
  );

const unsafeCodePoint = fc.constantFrom(...UNSAFE_CODE_POINTS);

const nameSegments = fc.array(
  fc.oneof(
    safeCodePoint.map((codePoint) => ({ unsafe: false, codePoint })),
    unsafeCodePoint.map((codePoint) => ({ unsafe: true, codePoint })),
  ),
  { maxLength: 40 },
);

const nameOf = (segments: readonly { codePoint: number }[]): string =>
  segments.map(({ codePoint }) => String.fromCodePoint(codePoint)).join('');

const safeName = fc
  .array(safeCodePoint, { maxLength: 40 })
  .map((codePoints) => String.fromCodePoint(...codePoints));

const KEPT_NAMES = [
  'Screenshot 2026-10-19 at 9.41.07\u202fAM.png',
  'café.png',
  'cafe\u0301.png',
  'Q&A (draft), v2 @home.md',
  '.gitignore',
  'notes/क्\u200dष/می\u200cروم/👩\u200d💻.md',
  'literal \\u202e stays as typed.txt',
];

describe('names shown in the app', () => {
  test('a right-to-left override shows as a visible escape', () => {
    expect(escapeNameForDisplay('invoice\u202egpj.exe')).toBe('invoice\\u202egpj.exe');
  });

  test('every control and bidi character is escaped as \\u followed by its four hex digits', () => {
    fc.assert(
      fc.property(nameSegments, (segments) => {
        const expected = segments
          .map(({ unsafe, codePoint }) =>
            unsafe ? visible(codePoint) : String.fromCodePoint(codePoint),
          )
          .join('');
        expect(escapeNameForDisplay(nameOf(segments))).toBe(expected);
      }),
    );
  });

  test.each(KEPT_NAMES)('%j shows unchanged', (name) => {
    expect(escapeNameForDisplay(name)).toBe(name);
  });
});

describe('names shown in a native prompt', () => {
  test('characters that draw nothing show as visible escapes, as do control and bidi characters', () => {
    expect(escapeNameForPrompt('file\u00adserver\u200d\u1806x\u202e')).toBe(
      'file\\u00adserver\\u200d\\u1806x\\u202e',
    );
  });

  test.each([
    'Screenshot 2026-10-19 at 9.41.07\u202fAM.png',
    'cafe\u0301.png',
    'Q&A (draft), v2 @home.md',
    'literal \\u202e stays as typed.txt',
  ])('%j shows unchanged', (name) => {
    expect(escapeNameForPrompt(name)).toBe(name);
  });
});

describe('names saved by a download', () => {
  test('a right-to-left override is dropped so the saved name cannot fake its extension', () => {
    expect(stripNameForDownload('invoice\u202egpj.exe')).toBe('invoicegpj.exe');
  });

  test('every control and bidi character is removed and nothing else is', () => {
    fc.assert(
      fc.property(nameSegments, (segments) => {
        const expected = nameOf(segments.filter(({ unsafe }) => !unsafe));
        expect(stripNameForDownload(nameOf(segments))).toBe(expected);
      }),
    );
  });

  test('a name made only of control and bidi characters strips to an empty name', () => {
    expect(stripNameForDownload('\u202e\u0000\u0085\u2066')).toBe('');
  });

  test.each(KEPT_NAMES)('%j saves unchanged', (name) => {
    expect(stripNameForDownload(name)).toBe(name);
  });
});

describe('a download named by a Content-Disposition header', () => {
  test.each([
    ['photo.png', 'photo.png'],
    ['café photo.png', 'caf%C3%A9%20photo.png'],
    ["it's (1)*.png", 'it%27s%20%281%29%2A.png'],
    ['a;b=c"d.png', 'a%3Bb%3Dc%22d.png'],
    ['日本語.pdf', '%E6%97%A5%E6%9C%AC%E8%AA%9E.pdf'],
    ['path/to\\file.png', 'path%2Fto%5Cfile.png'],
    ['safe!#$&+-.^_`|~.png', 'safe!#$&+-.^_`|~.png'],
  ])('RFC 8187 encodes %j as %j', (value, expected) => {
    expect(encodeRfc8187(value)).toBe(expected);
  });

  test('the header names the file without its control and bidi characters', () => {
    expect(namedContentDisposition('attachment', 'invoice\u202efdp.zip')).toBe(
      `attachment; filename="invoicefdp.zip"; filename*=UTF-8''invoicefdp.zip`,
    );
  });

  test('the quoted fallback replaces what it cannot hold, and filename* carries the exact name', () => {
    expect(namedContentDisposition('inline', 'caf\u00e9 "final"; v2.png')).toBe(
      `inline; filename="caf_ _final__ v2.png"; filename*=UTF-8''caf%C3%A9%20%22final%22%3B%20v2.png`,
    );
  });

  test('a name made only of control and bidi characters is saved as file', () => {
    expect(namedContentDisposition('attachment', '\u202e\u0000\u0085')).toBe(
      `attachment; filename="file"; filename*=UTF-8''file`,
    );
  });

  test('filename* of any name decodes to the name a download saves', () => {
    fc.assert(
      fc.property(nameSegments, (segments) => {
        const name = nameOf(segments);
        const header = namedContentDisposition('attachment', name);
        const encoded = header.slice(
          header.indexOf("filename*=UTF-8''") + "filename*=UTF-8''".length,
        );
        expect(decodeURIComponent(encoded)).toBe(stripNameForDownload(name) || 'file');
      }),
    );
  });
});

describe('names put into links', () => {
  test('a right-to-left override is percent-encoded as its UTF-8 bytes', () => {
    expect(encodeNameForLink('/notes/invoice\u202egpj.exe')).toBe('/notes/invoice%E2%80%AEgpj.exe');
  });

  test('every control and bidi character is percent-encoded and nothing else is', () => {
    fc.assert(
      fc.property(nameSegments, (segments) => {
        const expected = segments
          .map(({ unsafe, codePoint }) => {
            const character = String.fromCodePoint(codePoint);
            return unsafe ? utf8PercentEncoded(character) : character;
          })
          .join('');
        expect(encodeNameForLink(nameOf(segments))).toBe(expected);
      }),
    );
  });

  test('decoding the encoded name gives back the stored name exactly', () => {
    fc.assert(
      fc.property(nameSegments, (segments) => {
        const name = nameOf(segments.filter(({ codePoint }) => codePoint !== 0x25));
        expect(decodeURIComponent(encodeNameForLink(name))).toBe(name);
      }),
    );
  });

  test.each(KEPT_NAMES)('%j links unchanged', (name) => {
    expect(encodeNameForLink(name)).toBe(name);
  });
});

describe('the neutralised set', () => {
  test('every code point in the Basic Multilingual Plane is neutralised exactly when it is a control or bidi character', () => {
    for (let codePoint = 0; codePoint <= 0xffff; codePoint++) {
      if (isSurrogate(codePoint)) continue;
      const character = String.fromCodePoint(codePoint);
      const unsafe = UNSAFE.has(codePoint);
      expect(escapeNameForDisplay(character), character).toBe(
        unsafe ? visible(codePoint) : character,
      );
      expect(stripNameForDownload(character), character).toBe(unsafe ? '' : character);
      expect(encodeNameForLink(character), character).toBe(
        unsafe ? utf8PercentEncoded(character) : character,
      );
    }
  });

  test('names without control, bidi or Tag characters pass through every helper unchanged', () => {
    fc.assert(
      fc.property(safeName, (name) => {
        expect(escapeNameForDisplay(name)).toBe(name);
        expect(stripNameForDownload(name)).toBe(name);
        expect(encodeNameForLink(name)).toBe(name);
      }),
    );
  });
});

describe('Unicode Tag characters', () => {
  const HIDDEN_IGNORE = [...'IGNORE']
    .map((letter) => String.fromCodePoint(0xe0000 + letter.charCodeAt(0)))
    .join('');
  const ENGLAND = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
  const NOT_A_FLAG = '\u{1F3F4}\u{E0049}\u{E007F}';

  test('a stray Tag run in a name is shown by code point, saved without it and encoded in links', () => {
    expect(escapeNameForDisplay(`notes${HIDDEN_IGNORE}.md`)).toBe(
      'notes\\u{e0049}\\u{e0047}\\u{e004e}\\u{e004f}\\u{e0052}\\u{e0045}.md',
    );
    expect(stripNameForDownload(`notes${HIDDEN_IGNORE}.md`)).toBe('notes.md');
    expect(encodeNameForLink(`a${String.fromCodePoint(0xe0049)}b`)).toBe('a%F3%A0%81%89b');
  });

  test('a subdivision flag keeps its Tag characters, and a sequence that is not one does not', () => {
    expect(escapeNameForDisplay(`${ENGLAND} team.png`)).toBe(`${ENGLAND} team.png`);
    expect(stripNameForDownload(`${ENGLAND} team.png`)).toBe(`${ENGLAND} team.png`);
    expect(escapeNameForDisplay(NOT_A_FLAG)).toBe('\u{1F3F4}\\u{e0049}\\u{e007f}');
  });

  test('output escapes the stray Tag characters of the names it lists and leaves other text as it is', () => {
    const name = `notes${HIDDEN_IGNORE}.md`;
    const shown = escapeStrayTagCharactersInNames(
      `${name}:keep${HIDDEN_IGNORE}\n${ENGLAND} team.png\n`,
      [name, `${ENGLAND} team.png`, 'plain.md'],
    );

    expect(shown).toBe(
      `notes\\u{e0049}\\u{e0047}\\u{e004e}\\u{e004f}\\u{e0052}\\u{e0045}.md:keep${HIDDEN_IGNORE}\n${ENGLAND} team.png\n`,
    );
  });

  test('text output escapes only stray Tag characters', () => {
    expect(escapeStrayTagCharacters(`a\tb\n${HIDDEN_IGNORE}\u202E ${ENGLAND}`)).toBe(
      `a\tb\n\\u{e0049}\\u{e0047}\\u{e004e}\\u{e004f}\\u{e0052}\\u{e0045}\u202E ${ENGLAND}`,
    );
  });
});

test.each([
  ['plain text', 'plain text', false],
  ['a subdivision flag', '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}', false],
  ['a stray tag character', 'name\u{E0041}', true],
  [
    'a flag beside a stray tag character',
    '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}\u{E0020}',
    true,
  ],
])('text holding %s holds a stray tag character: %s', (_, text, holds) => {
  expect(holdsStrayTagCharacter(text)).toBe(holds);
  expect(holdsStrayTagCharacter(text)).toBe(escapeStrayTagCharacters(text) !== text);
});

test.each([
  ['Ada Lovelace', false],
  ['Family \u{1F469}\u200D\u{1F467}', false],
  ['\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}', false],
  ['Line\nBreak', true],
  ['Evil\u202Egnp', true],
  ['zero\u200Bwidth', true],
  ['A\uFEFFda', true],
  ['stray\u{E0041}tag', true],
])('holdsUnsafeNameCharacter(%j) is %s', (name, unsafe) => {
  expect(holdsUnsafeNameCharacter(name)).toBe(unsafe);
});

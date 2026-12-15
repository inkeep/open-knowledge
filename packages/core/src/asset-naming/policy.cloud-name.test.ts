import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import {
  checkCloudAssetName,
  foldAssetName,
  isStorableAssetName,
  proposeCloudAssetName,
  resolveCloudAssetName,
  STORED_ASSET_NAME_MAX_BYTES,
  takesPasteName,
} from './policy.ts';

const FIXED_CLOCK = new Date('2026-10-19T14:03:07.412Z');
const PASTE_STAMP = 'pasted-20261019-140307';

function stored(
  filename: string,
  options: { sniffedExt?: string; pasted?: boolean; taken?: readonly string[] } = {},
) {
  return resolveCloudAssetName({
    filename,
    now: FIXED_CLOCK,
    takenFolds: new Set((options.taken ?? []).map(foldAssetName)),
    ...(options.sniffedExt === undefined ? {} : { sniffedExt: options.sniffedExt }),
    ...(options.pasted === true ? { intake: 'clipboard_paste' as const } : {}),
  });
}

const utf8Length = (name: string) => new TextEncoder().encode(name).byteLength;

describe('a cloud file keeps the name it was given', () => {
  test.each([
    ['a leading dot', '.gitignore', 'png'],
    ['a dotted folder file', '.env.example', 'text'],
    ['punctuation', 'Q&A (draft), v2 @home.png', 'png'],
    ['a narrow no-break space', 'Screenshot 2026-10-19 at 10.00.00\u202fAM.png', 'png'],
    ['an extension the bytes contradict', 'photo.png', 'jpg'],
    ['characters the local naming replaces', 'report: final?.pdf', 'pdf'],
    ['leading and doubled dots', '..hidden..name.png', 'png'],
    ['a trailing dot', 'notes.', 'text'],
    ['a backslash', 'c\\d.pdf', 'pdf'],
    ['a control character', 'a\u0007b.pdf', 'pdf'],
    ['a C1 control character', 'a\u0085b.txt', 'text'],
    ['a right-to-left override', 'invoice\u202efdp.exe', 'generic'],
    ['a decomposed accent', 'cafe\u0301.png', 'png'],
    ['no extension', 'Makefile', 'text'],
  ])('a name with %s is stored as given', (_label, filename, sniffedExt) => {
    expect(stored(filename, { sniffedExt })).toEqual({
      ok: true,
      name: filename,
      fold: foldAssetName(filename),
    });
  });

  test.each(['image.png', 'Clipboard 1.png', 'Untitled design.png', 'upload'])(
    'a generic clipboard name %s is kept when the client does not say it was pasted',
    (filename) => {
      expect(stored(filename, { sniffedExt: 'png' })).toMatchObject({ ok: true, name: filename });
    },
  );

  test('any name macOS can hold and the floors admit is stored unchanged', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary', minLength: 1, maxLength: 60 }), (filename) => {
        fc.pre(
          filename !== '.' &&
            filename !== '..' &&
            !filename.includes('/') &&
            !filename.includes('\u0000') &&
            filename === filename.trimEnd() &&
            !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(filename) &&
            utf8Length(filename) <= 255,
        );
        expect(stored(filename)).toEqual({
          ok: true,
          name: filename,
          fold: foldAssetName(filename),
        });
      }),
    );
  });
});

describe('the paste name applies only to a clipboard paste', () => {
  test.each([
    ['a clipboard image', 'image.png', 'png', `${PASTE_STAMP}.png`],
    ['a clipboard image whose bytes are another type', 'image.png', 'jpg', `${PASTE_STAMP}.jpg`],
    ['a clipboard name', 'Clipboard 1.png', 'webp', `${PASTE_STAMP}.webp`],
    ['an untitled export', 'Untitled.mp4', 'mp4', `${PASTE_STAMP}.mp4`],
    ['an empty name', '', 'png', `${PASTE_STAMP}.png`],
    ['a text paste', 'Untitled.txt', 'text', `${PASTE_STAMP}.txt`],
    ['a pasted file of no recognised type', 'Untitled', 'generic', `${PASTE_STAMP}`],
  ])('%s that was pasted gets the paste stamp', (_label, filename, sniffedExt, expected) => {
    expect(stored(filename, { sniffedExt, pasted: true })).toMatchObject({
      ok: true,
      name: expected,
    });
  });

  test.each(['Screenshot 2026-10-19 at 10.00.00\u202fAM.png', 'report: final?.pdf', '.gitignore'])(
    'a pasted file with its own name %s keeps it',
    (filename) => {
      expect(stored(filename, { sniffedExt: 'png', pasted: true })).toMatchObject({
        ok: true,
        name: filename,
      });
    },
  );

  test('a skill companion keeps a clipboard-looking name even when it says it was pasted', () => {
    expect(stored('image.png', { sniffedExt: 'skillfile', pasted: true })).toMatchObject({
      ok: true,
      name: 'image.png',
    });
  });

  test('only the pasted generic name opts out of reusing a same-named file', () => {
    const request = { filename: 'image.png', sniffedExt: 'png', now: FIXED_CLOCK };
    expect(takesPasteName({ ...request, intake: 'clipboard_paste' })).toBe(true);
    expect(takesPasteName(request)).toBe(false);
    expect(takesPasteName({ ...request, filename: 'beach.png', intake: 'clipboard_paste' })).toBe(
      false,
    );
    expect(proposeCloudAssetName(request)).toBe('image.png');
  });
});

describe('the cloud refuses only names no file system can hold', () => {
  const atLimit = `${'a'.repeat(STORED_ASSET_NAME_MAX_BYTES - 4)}.png`;

  test.each([
    ['an empty name', ''],
    ['a dot', '.'],
    ['two dots', '..'],
    ['a slash', 'a/b.png'],
    ['a NUL', 'a\u0000b.png'],
    ['a lone surrogate', '\ud800.png'],
    ['a name one byte over the limit', `a${atLimit}`],
    ['a multibyte name over the limit', `${'\u00e9'.repeat(126)}.png`],
  ])('%s is refused as an invalid name', (_label, filename) => {
    expect(stored(filename, { sniffedExt: 'png' })).toEqual({ ok: false, reason: 'invalid-name' });
    expect(isStorableAssetName(filename)).toBe(false);
  });

  test('a name exactly at the byte limit is stored', () => {
    expect(utf8Length(atLimit)).toBe(STORED_ASSET_NAME_MAX_BYTES);
    expect(stored(atLimit, { sniffedExt: 'png' })).toMatchObject({ ok: true, name: atLimit });
  });
});

describe('a name macOS can hold is stored as given, whatever Windows would make of it', () => {
  test.each([
    ['a Windows device name', 'CON.png'],
    ['a Windows device name with no extension', 'aux'],
    ['a lower-case device name', 'lpt1.txt'],
    ['a trailing space', 'notes '],
    ['a trailing space after the extension', 'a.png '],
    ['a trailing tab', 'notes\t'],
    ['a trailing line feed', 'notes\n'],
    ['a trailing no-break space', 'notes\u00a0'],
    ['a trailing narrow no-break space', 'notes\u202f'],
    ['a DEL character', 'a\u007fb.png'],
    ['a backslash and a trailing space', 'a\\b.png '],
  ])('%s is stored as given', (_label, filename) => {
    expect(checkCloudAssetName({ filename, now: FIXED_CLOCK })).toEqual({
      ok: true,
      name: filename,
    });
    expect(stored(filename)).toEqual({ ok: true, name: filename, fold: foldAssetName(filename) });
  });

  test('the only refusal a cloud name can get is the path-safety refusal', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary', maxLength: 24 }), (filename) => {
        expect(checkCloudAssetName({ filename, now: FIXED_CLOCK })).toEqual(
          isStorableAssetName(filename)
            ? { ok: true, name: filename }
            : { ok: false, reason: 'invalid-name' },
        );
      }),
    );
  });
});

describe('a taken cloud name', () => {
  test('gets a numbered suffix after the stem', () => {
    expect(stored('Q&A (draft).png', { taken: ['Q&A (draft).png'] })).toMatchObject({
      ok: true,
      name: 'Q&A (draft)-1.png',
    });
  });

  test('a suffix that would push the name past the byte limit is never offered', () => {
    const atLimit = `${'a'.repeat(STORED_ASSET_NAME_MAX_BYTES - 4)}.png`;
    expect(stored(atLimit, { taken: [atLimit] })).toEqual({
      ok: false,
      reason: 'collision-exhausted',
    });
  });
});

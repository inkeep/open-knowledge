import { describe, expect, test } from 'vitest';
import { uploadRefusal, uploadRefusalOfNameReason, uploadRefusalOfProblem } from './refusal.ts';

const GIB = 1024 ** 3;
const TOO_LARGE = 'urn:openknowledge:error:file-too-large';
const QUOTA = 'urn:openknowledge:error:storage-quota-exceeded';
const RATE = 'urn:openknowledge:error:rate-limited';
const NAME_REFUSED = 'urn:openknowledge:error:asset-name-refused';

describe('uploadRefusalOfProblem', () => {
  test('a file over the cap names the file, the cap the server sent and a smaller file as the next step', () => {
    expect(
      uploadRefusalOfProblem('clip.mov', { type: TOO_LARGE, limitBytes: 5 * GIB }, 64),
    ).toEqual({
      cause: 'too-large',
      fileName: 'clip.mov',
      limitBytes: 5 * GIB,
      nextStep: 'use-smaller-file',
    });
  });

  test('a file over the cap with no cap in the answer names the cap the server advertised', () => {
    expect(uploadRefusalOfProblem('clip.mov', { type: TOO_LARGE }, 2 * GIB)).toEqual({
      cause: 'too-large',
      fileName: 'clip.mov',
      limitBytes: 2 * GIB,
      nextStep: 'use-smaller-file',
    });
  });

  test('a file over the cap with no cap known anywhere carries no limit rather than a made-up one', () => {
    expect(uploadRefusalOfProblem('clip.mov', { type: TOO_LARGE })).toEqual({
      cause: 'too-large',
      fileName: 'clip.mov',
      nextStep: 'use-smaller-file',
    });
  });

  test.each([
    ['a string', '5368709120'],
    ['a negative number', -1],
    ['a fraction', 1.5],
    ['infinity', Number.POSITIVE_INFINITY],
  ])('a cap sent as %s is not a cap, so the advertised one is named', (_shape, limitBytes) => {
    expect(uploadRefusalOfProblem('clip.mov', { type: TOO_LARGE, limitBytes }, 3 * GIB)).toEqual({
      cause: 'too-large',
      fileName: 'clip.mov',
      limitBytes: 3 * GIB,
      nextStep: 'use-smaller-file',
    });
  });

  test('a file the project has no room for names the project storage limit, never the file cap', () => {
    expect(
      uploadRefusalOfProblem(
        'backup.zip',
        { type: QUOTA, limitBytes: 100_000_000_000, usedBytes: 99_000_000_000 },
        5 * GIB,
      ),
    ).toEqual({
      cause: 'quota',
      fileName: 'backup.zip',
      limitBytes: 100_000_000_000,
      nextStep: 'free-storage',
    });
    expect(uploadRefusalOfProblem('backup.zip', { type: QUOTA }, 5 * GIB)).toEqual({
      cause: 'quota',
      fileName: 'backup.zip',
      nextStep: 'free-storage',
    });
  });

  test('a rate refusal names the file and waiting as the next step, with no limit', () => {
    expect(uploadRefusalOfProblem('a.png', { type: RATE, limitBytes: 10 }, 64)).toEqual({
      cause: 'rate',
      fileName: 'a.png',
      nextStep: 'try-again-later',
    });
  });

  test.each([['a reason this client has never heard of'], [undefined], [42]])(
    'a name refusal for %s is still a name refusal with renaming as the next step',
    (reason) => {
      expect(
        uploadRefusalOfProblem('photo.png', { type: NAME_REFUSED, nameReason: reason }),
      ).toEqual({
        cause: 'name',
        fileName: 'photo.png',
        nameReason: 'other',
        nextStep: 'rename-file',
      });
    },
  );

  test('a case clash that does not say what it clashes with is a plain name refusal', () => {
    expect(
      uploadRefusalOfProblem('photo.png', { type: NAME_REFUSED, nameReason: 'case_clash' }),
    ).toEqual({
      cause: 'name',
      fileName: 'photo.png',
      nameReason: 'other',
      nextStep: 'rename-file',
    });
  });

  test.each([
    ['secret_path', '.env', 'secret-path', 'keep-on-computer'],
    ['reserved_path', '.git/config', 'reserved-path', 'choose-other-folder'],
    ['ignored_path', '._photo.png', 'ignored-path', 'add-original-file'],
  ] as const)(
    'a published %s refusal is a path refusal with its own next step and no limit',
    (nameReason, fileName, pathReason, nextStep) => {
      expect(
        uploadRefusalOfProblem(
          fileName,
          { type: NAME_REFUSED, nameReason, limitBytes: 5 * GIB },
          5 * GIB,
        ),
      ).toEqual({
        cause: 'path',
        fileName,
        pathReason,
        nextStep,
      });
    },
  );

  test('a published case_clash names the file and the file it clashes with, with renaming as the next step', () => {
    expect(
      uploadRefusalOfProblem(
        'photo.png',
        { type: NAME_REFUSED, nameReason: 'case_clash', clashesWith: 'img/Photo.png' },
        5 * GIB,
      ),
    ).toEqual({
      cause: 'case-clash',
      fileName: 'photo.png',
      clashesWith: 'img/Photo.png',
      nextStep: 'rename-file',
    });
  });

  test.each([
    ['invalid_name', 'invalid-name'],
    ['collision_exhausted', 'collision-exhausted'],
    ['reserved_device_name', 'reserved-name'],
    ['trailing_space', 'trailing-space'],
  ] as const)(
    'a published %s refusal is a name refusal with that reason and no limit',
    (nameReason, readReason) => {
      expect(
        uploadRefusalOfProblem(
          'photo.png',
          { type: NAME_REFUSED, nameReason, limitBytes: 5 * GIB },
          5 * GIB,
        ),
      ).toEqual({
        cause: 'name',
        fileName: 'photo.png',
        nameReason: readReason,
        nextStep: 'rename-file',
      });
    },
  );

  test.each([['name_taken'], ['a_reason_added_later']])(
    'a published %s refusal is the generic name refusal',
    (nameReason) => {
      expect(uploadRefusalOfProblem('photo.png', { type: NAME_REFUSED, nameReason })).toEqual({
        cause: 'name',
        fileName: 'photo.png',
        nameReason: 'other',
        nextStep: 'rename-file',
      });
    },
  );

  test('an older answer that puts a published name reason in reason is read the same way', () => {
    expect(
      uploadRefusalOfProblem('CON.png', { type: NAME_REFUSED, reason: 'reserved_device_name' }),
    ).toEqual({
      cause: 'name',
      fileName: 'CON.png',
      nameReason: 'reserved-name',
      nextStep: 'rename-file',
    });
  });

  test.each([
    ['reserved-path'],
    ['secret-path'],
    ['ignored-path'],
    ['folder-ignored'],
    ['invalid-name'],
    ['case-clash'],
    ['name-taken'],
    ['collision-exhausted'],
    ['too-large'],
    ['reserved-name'],
    ['trailing-space'],
  ])('an earlier spelling %s is read as a reason this client does not know', (nameReason) => {
    expect(
      uploadRefusalOfProblem('photo.png', {
        type: NAME_REFUSED,
        nameReason,
        clashesWith: 'img/Photo.png',
      }),
    ).toEqual({
      cause: 'name',
      fileName: 'photo.png',
      nameReason: 'other',
      nextStep: 'rename-file',
    });
  });

  test('an older answer that puts an earlier spelling in reason is read as an unknown reason', () => {
    expect(
      uploadRefusalOfProblem('CON.png', { type: NAME_REFUSED, reason: 'reserved-name' }),
    ).toEqual({
      cause: 'name',
      fileName: 'CON.png',
      nameReason: 'other',
      nextStep: 'rename-file',
    });
  });

  test.each([
    ['urn:openknowledge:error:unsupported-asset-type'],
    ['urn:openknowledge:error:brain-action-permission'],
    ['urn:openknowledge:error:storage-full'],
    ['urn:openknowledge:error:name-collision'],
  ])('%s is not a refusal this contract describes', (type) => {
    expect(uploadRefusalOfProblem('a.png', { type, limitBytes: 10 }, 64)).toBeUndefined();
  });
});

describe('uploadRefusalOfNameReason', () => {
  test('a reserved path refused before any request is a path refusal', () => {
    expect(uploadRefusalOfNameReason('.ok/x.png', 'reserved-path')).toEqual({
      cause: 'path',
      fileName: '.ok/x.png',
      pathReason: 'reserved-path',
      nextStep: 'choose-other-folder',
    });
  });

  test('a trailing space refused before any request is a name refusal', () => {
    expect(uploadRefusalOfNameReason('a .png', 'trailing-space')).toEqual({
      cause: 'name',
      fileName: 'a .png',
      nameReason: 'trailing-space',
      nextStep: 'rename-file',
    });
  });

  test.each([
    ['secret-path', '.env', 'keep-on-computer'],
    ['ignored-path', '._photo.png', 'add-original-file'],
    ['folder-ignored', 'debug.log', 'change-ignore-rules'],
  ] as const)(
    'a %s drop refused on this computer is a path refusal with its own next step',
    (reason, fileName, nextStep) => {
      expect(uploadRefusalOfNameReason(fileName, reason)).toEqual({
        cause: 'path',
        fileName,
        pathReason: reason,
        nextStep,
      });
    },
  );

  test.each([
    ['reserved-name', 'CON.png'],
    ['invalid-name', '..'],
    ['collision-exhausted', 'photo.png'],
  ] as const)(
    'a %s drop refused on this computer is a name refusal with that reason',
    (reason, fileName) => {
      expect(uploadRefusalOfNameReason(fileName, reason)).toEqual({
        cause: 'name',
        fileName,
        nameReason: reason,
        nextStep: 'rename-file',
      });
    },
  );

  test('a case clash refused on this computer names the file it clashes with', () => {
    expect(uploadRefusalOfNameReason('photo.png', 'case-clash', 'img/Photo.png')).toEqual({
      cause: 'case-clash',
      fileName: 'photo.png',
      clashesWith: 'img/Photo.png',
      nextStep: 'rename-file',
    });
  });
});

describe('uploadRefusal', () => {
  test('a file refused before create for the advertised cap carries that cap and a smaller file as the next step', () => {
    expect(uploadRefusal({ cause: 'too-large', fileName: 'huge.jpg', limitBytes: 64 })).toEqual({
      cause: 'too-large',
      fileName: 'huge.jpg',
      limitBytes: 64,
      nextStep: 'use-smaller-file',
    });
  });

  test('every cause gets the next step its refusal calls for', () => {
    expect(
      [
        uploadRefusal({ cause: 'too-large', fileName: 'a' }),
        uploadRefusal({ cause: 'quota', fileName: 'a' }),
        uploadRefusal({ cause: 'rate', fileName: 'a' }),
        uploadRefusal({ cause: 'name', fileName: 'a', nameReason: 'other' }),
        uploadRefusal({ cause: 'path', fileName: 'a', pathReason: 'secret-path' }),
        uploadRefusal({ cause: 'path', fileName: 'a', pathReason: 'reserved-path' }),
        uploadRefusal({ cause: 'path', fileName: 'a', pathReason: 'ignored-path' }),
        uploadRefusal({ cause: 'path', fileName: 'a', pathReason: 'folder-ignored' }),
        uploadRefusal({ cause: 'case-clash', fileName: 'a', clashesWith: 'A' }),
      ].map((refusal) => refusal.nextStep),
    ).toEqual([
      'use-smaller-file',
      'free-storage',
      'try-again-later',
      'rename-file',
      'keep-on-computer',
      'choose-other-folder',
      'add-original-file',
      'change-ignore-rules',
      'rename-file',
    ]);
  });
});

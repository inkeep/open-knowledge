import { identityKey } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import {
  ASSET_COLLISION_SUFFIX_LIMIT,
  assetCollisionCandidates,
  foldAssetName,
  foldCatalogName,
  type HostNameRules,
  hasTrailingSpace,
  hostNameRulesOf,
  isGenericPasteName,
  isReservedDeviceNameOn,
  isWindowsReservedDeviceName,
  pasteStem,
  proposeAssetName,
  resolveAssetFolder,
  resolveAssetName,
} from './policy.ts';

const FIXED_CLOCK = new Date('2026-09-19T14:03:07.412Z');

function nameRequest(
  filename: string,
  taken: readonly string[] = [],
  sniffedExt?: string,
  hostNameRules: HostNameRules = 'posix',
): Parameters<typeof resolveAssetName>[0] {
  return {
    filename,
    now: FIXED_CLOCK,
    takenFolds: new Set(taken.map(foldAssetName)),
    hostNameRules,
    ...(sniffedExt === undefined ? {} : { sniffedExt }),
  };
}

describe('asset name folding', () => {
  test('folds case so two case-variant siblings share one index term', () => {
    expect(foldAssetName('Photo.PNG')).toBe(foldAssetName('photo.png'));
  });

  test('folds non-ASCII case, which SQL lower() on the Durable Object runtime does not', () => {
    expect(foldAssetName('CAFÉ.png')).toBe(foldAssetName('café.png'));
    expect('CAFÉ.png'.toLowerCase()).toBe('café.png');
  });

  test('normalizes to NFC so a decomposed name and its composed twin collide', () => {
    const decomposed = 'café.png';
    const composed = 'café.png';
    expect(decomposed).not.toBe(composed);
    expect(foldAssetName(decomposed)).toBe(foldAssetName(composed));
  });
});

describe('naming guards', () => {
  test('names a Windows reserved device name, stem only and case-insensitively', () => {
    expect(isWindowsReservedDeviceName('CON.png')).toBe(true);
    expect(isWindowsReservedDeviceName('nul')).toBe(true);
    expect(isWindowsReservedDeviceName('com9.jpg')).toBe(true);
    expect(isWindowsReservedDeviceName('lpt1.tar.gz')).toBe(true);
    expect(isWindowsReservedDeviceName('COM¹.png')).toBe(true);
    expect(isWindowsReservedDeviceName('lpt³.txt')).toBe(true);
    expect(isWindowsReservedDeviceName('COM0.png')).toBe(true);
    expect(isWindowsReservedDeviceName('LPT0')).toBe(true);
    expect(isWindowsReservedDeviceName('CON .txt')).toBe(true);
    expect(isWindowsReservedDeviceName('CONIN$.txt')).toBe(true);
    expect(isWindowsReservedDeviceName('conout$')).toBe(true);
  });

  test('leaves an ordinary name alone, so the guard above is not matching everything', () => {
    expect(isWindowsReservedDeviceName('console.png')).toBe(false);
    expect(isWindowsReservedDeviceName('com10.png')).toBe(false);
    expect(isWindowsReservedDeviceName('COM⁴.png')).toBe(false);
    expect(isWindowsReservedDeviceName('my CON.txt')).toBe(false);
    expect(isWindowsReservedDeviceName('report.md')).toBe(false);
  });

  test('reads Windows rules from a win32 host and POSIX rules from every other host', () => {
    expect(hostNameRulesOf('win32')).toBe('windows');
    expect(hostNameRulesOf('darwin')).toBe('posix');
    expect(hostNameRulesOf('linux')).toBe('posix');
  });

  test('keeps the Windows-only device names for Windows hosts, so a Mac keeps names it can hold', () => {
    for (const name of ['COM0.txt', 'LPT0', 'COM¹.png', 'lpt³.txt', 'CONIN$.txt', 'con .txt']) {
      expect(isReservedDeviceNameOn(name, 'windows')).toBe(true);
      expect(isReservedDeviceNameOn(name, 'posix')).toBe(false);
    }
    for (const name of ['COM0.txt', 'LPT0', 'COM¹.png', 'con .txt']) {
      expect(resolveAssetName(nameRequest(name, [], undefined, 'windows'))).toEqual({
        ok: false,
        reason: 'reserved-name',
      });
      expect(resolveAssetName(nameRequest(name))).toMatchObject({ ok: true, name });
    }
  });

  test('refuses the device names every host already refused on both hosts', () => {
    for (const name of ['CON.png', 'nul', 'com9.jpg', 'LPT1.tar.gz']) {
      expect(isReservedDeviceNameOn(name, 'windows')).toBe(true);
      expect(isReservedDeviceNameOn(name, 'posix')).toBe(true);
    }
  });

  test('sees a trailing space, which local accepts today and can then never serve', () => {
    expect(hasTrailingSpace('name.png ')).toBe(true);
    expect(hasTrailingSpace('name.png')).toBe(false);
  });

  test('refuses a reserved device name and a trailing space with their own reasons', () => {
    expect(resolveAssetName(nameRequest('CON.png'))).toEqual({
      ok: false,
      reason: 'reserved-name',
    });
    expect(resolveAssetName(nameRequest('name.png '))).toEqual({
      ok: false,
      reason: 'trailing-space',
    });
  });
});

describe('collision walk', () => {
  test('keeps the name when nothing occupies it', () => {
    expect(resolveAssetName(nameRequest('beach-sunset.png'))).toEqual({
      ok: true,
      name: 'beach-sunset.png',
      fold: 'beach-sunset.png',
    });
  });

  test('walks the suffix past a case-variant sibling', () => {
    const resolved = resolveAssetName(nameRequest('Photo.png', ['photo.png']));
    expect(resolved).toMatchObject({ ok: true, name: 'Photo-1.png' });
  });

  test('walks the suffix past a non-ASCII case-variant sibling', () => {
    const resolved = resolveAssetName(nameRequest('CAFÉ.png', ['café.png']));
    expect(resolved).toMatchObject({ ok: true, name: 'CAFÉ-1.png' });
  });

  test("walks the suffix past a document's on-disk name in the same folder", () => {
    const resolved = resolveAssetName(nameRequest('report.md', ['report.md']));
    expect(resolved).toMatchObject({ ok: true, name: 'report-1.md' });
  });

  test('walks past a retired path, so a re-upload cannot rebind stale links', () => {
    const resolved = resolveAssetName(nameRequest('photo.png', ['photo.png']));
    expect(resolved).toMatchObject({ ok: true, name: 'photo-1.png' });
  });

  test('refuses once the bounded walk is exhausted', () => {
    const taken = ['photo.png', ...assetCollisionCandidates('photo.png')];
    expect(resolveAssetName(nameRequest('photo.png', taken))).toEqual({
      ok: false,
      reason: 'collision-exhausted',
    });
  });

  test('offers the base name plus exactly the bounded suffix range', () => {
    const candidates = assetCollisionCandidates('photo.png');
    expect(candidates).toHaveLength(ASSET_COLLISION_SUFFIX_LIMIT + 1);
    expect(candidates[0]).toBe('photo.png');
    expect(candidates[1]).toBe('photo-1.png');
    expect(candidates.at(-1)).toBe('photo-99.png');
  });

  test('suffixes an extensionless name without inventing a dot', () => {
    expect(assetCollisionCandidates('upload')[1]).toBe('upload-1');
  });
});

describe('generic paste stems', () => {
  test('recognizes the clipboard names local recognizes', () => {
    expect(isGenericPasteName('image.png')).toBe(true);
    expect(isGenericPasteName('Clipboard 2026-09-19.png')).toBe(true);
    expect(isGenericPasteName('Untitled.jpg')).toBe(true);
    expect(isGenericPasteName('upload')).toBe(true);
    expect(isGenericPasteName('')).toBe(true);
  });

  test('leaves a name the user chose alone', () => {
    expect(isGenericPasteName('beach-sunset.png')).toBe(false);
  });

  test('pins the stem byte-exactly against an injected clock', () => {
    expect(pasteStem(FIXED_CLOCK, 'png')).toBe('pasted-20260919-140307.png');
  });

  test('drops the dot when the sniff names no extension', () => {
    expect(pasteStem(FIXED_CLOCK, '')).toBe('pasted-20260919-140307');
  });

  test('prefers the sniffed extension over the one the clipboard declared', () => {
    expect(proposeAssetName({ ...nameRequest('image.png'), sniffedExt: 'webp' })).toBe(
      'pasted-20260919-140307.webp',
    );
  });

  test('falls back to the declared extension when nothing was sniffed', () => {
    expect(proposeAssetName(nameRequest('image.png'))).toBe('pasted-20260919-140307.png');
  });

  test.each(['text', 'generic'])(
    'keeps the declared extension when the bytes are the typeless %s class',
    (sniffedExt) => {
      expect(proposeAssetName({ ...nameRequest('Untitled.txt'), sniffedExt })).toBe(
        'pasted-20260919-140307.txt',
      );
      expect(proposeAssetName({ ...nameRequest('Clipboard'), sniffedExt })).toBe(
        'pasted-20260919-140307',
      );
    },
  );
});

describe('placement resolution', () => {
  const parentDocName = 'notes/trips/report';

  test('places beside the parent document for the default mode', () => {
    expect(resolveAssetFolder({ attachmentFolderPath: './', parentDocName })).toBe('notes/trips');
    expect(resolveAssetFolder({ attachmentFolderPath: '', parentDocName })).toBe('notes/trips');
  });

  test('places at the content root', () => {
    expect(resolveAssetFolder({ attachmentFolderPath: '/', parentDocName })).toBe('');
  });

  test('places in a subfolder beside the parent document', () => {
    expect(resolveAssetFolder({ attachmentFolderPath: './files', parentDocName })).toBe(
      'notes/trips/files',
    );
  });

  test('places in a fixed folder', () => {
    expect(resolveAssetFolder({ attachmentFolderPath: 'attachments', parentDocName })).toBe(
      'attachments',
    );
  });

  test('places beside a root document without inventing a leading slash', () => {
    expect(resolveAssetFolder({ attachmentFolderPath: './', parentDocName: 'report' })).toBe('');
    expect(resolveAssetFolder({ attachmentFolderPath: './files', parentDocName: 'report' })).toBe(
      'files',
    );
  });

  test('a drop target overrides every mode, as it does locally', () => {
    for (const attachmentFolderPath of ['./', '/', './files', 'attachments']) {
      expect(
        resolveAssetFolder({ attachmentFolderPath, parentDocName, dropTargetFolder: 'inbox' }),
      ).toBe('inbox');
    }
  });

  test('a drop onto the content root is honoured rather than read as absent', () => {
    expect(
      resolveAssetFolder({
        attachmentFolderPath: 'attachments',
        parentDocName,
        dropTargetFolder: '',
      }),
    ).toBe('');
  });
});

describe('catalog folds agree with the editor target identity', () => {
  const tokens = [
    'e\u0301',
    '\u00e9',
    'E\u0301',
    '\u00c9',
    'A\u030a',
    '\u00c5',
    '\u212b',
    '\u00e5',
    '\u212a',
    'K',
    'k',
    '\ufb01',
    'fi',
    'FI',
    '\u00df',
    'SS',
    'ss',
    '\u0130',
    'I',
    'i',
    '\u0131',
    'n\u0303',
    '\u00d1',
    '.png',
  ];
  const segments = [...tokens, ...tokens.flatMap((first) => tokens.map((next) => first + next))];

  function expectFoldAgreesWithIdentity(
    identity: (name: string) => string,
    fold: (name: string) => string,
    names: readonly string[],
  ) {
    const foldByIdentity = new Map<string, string>();
    for (const name of names) {
      const key = identity(name);
      const folded = fold(name);
      const seen = foldByIdentity.get(key);
      if (seen === undefined) foldByIdentity.set(key, folded);
      else expect(folded, JSON.stringify(name)).toBe(seen);
    }
  }

  const catalogPath = (leafFold: (segment: string) => string) => (path: string) => {
    const parts = path.split('/');
    const leaf = parts.pop() ?? '';
    return [...parts.map(foldCatalogName), leafFold(leaf)].join('/');
  };

  test('document and folder names the editor treats as one name fold to one catalog name', () => {
    expectFoldAgreesWithIdentity(
      (name) => identityKey('document', name),
      foldCatalogName,
      segments,
    );
    expectFoldAgreesWithIdentity((name) => identityKey('folder', name), foldCatalogName, segments);
  });

  test('file names the editor treats as one file fold to one asset catalog key', () => {
    expectFoldAgreesWithIdentity((name) => identityKey('file', name), foldAssetName, segments);
    const paths = tokens.flatMap((folder) => tokens.map((leaf) => `${folder}/${leaf}.png`));
    expectFoldAgreesWithIdentity(
      (path) => identityKey('file', path),
      catalogPath(foldAssetName),
      paths,
    );
    expectFoldAgreesWithIdentity(
      (path) => identityKey('document', path),
      catalogPath(foldCatalogName),
      paths,
    );
  });
});

import { describe, expect, test } from 'vitest';
import { foldAssetName } from '../storage/asset-naming-policy.ts';
import {
  DuplicateNameExhaustedError,
  nextAvailableDuplicateAssetPath,
  nextAvailableDuplicateDocName,
} from './duplicate-name.ts';

const takenAmong =
  (paths: readonly string[]) =>
  (candidate: string): boolean =>
    paths.includes(candidate);

describe('asset copy names', () => {
  test('the first copy puts " copy" between the stem and the extension', () => {
    expect(nextAvailableDuplicateAssetPath('img/john.png', takenAmong(['img/john.png']))).toBe(
      'img/john copy.png',
    );
  });

  test('later copies number from 2 in the same folder', () => {
    expect(nextAvailableDuplicateAssetPath('img/john.png', takenAmong(['img/john copy.png']))).toBe(
      'img/john copy 2.png',
    );
    expect(
      nextAvailableDuplicateAssetPath(
        'img/john.png',
        takenAmong(['img/john copy.png', 'img/john copy 2.png']),
      ),
    ).toBe('img/john copy 3.png');
  });

  test('an asset at the content root gets a root-level copy', () => {
    expect(nextAvailableDuplicateAssetPath('john.png', takenAmong([]))).toBe('john copy.png');
  });

  test('a caller comparing folds treats a case variant as occupying the copy name', () => {
    const occupied = new Set([foldAssetName('John Copy.PNG')]);
    const isTaken = (candidate: string): boolean =>
      occupied.has(foldAssetName(candidate.slice(candidate.lastIndexOf('/') + 1)));
    expect(nextAvailableDuplicateAssetPath('img/john.png', isTaken)).toBe('img/john copy 2.png');
  });

  test('a dotfile has no extension, so the suffix goes at the end', () => {
    expect(nextAvailableDuplicateAssetPath('cfg/.env', takenAmong([]))).toBe('cfg/.env copy');
  });

  test('a name without a dot takes the suffix at the end', () => {
    expect(nextAvailableDuplicateAssetPath('README', takenAmong(['README copy']))).toBe(
      'README copy 2',
    );
  });

  test('a multi-dot name keeps its earlier dots in the stem', () => {
    expect(nextAvailableDuplicateAssetPath('a.b.png', takenAmong([]))).toBe('a.b copy.png');
  });

  test('a folder name with a dot does not count as the extension', () => {
    expect(nextAvailableDuplicateAssetPath('v1.2/logo', takenAmong([]))).toBe('v1.2/logo copy');
  });

  test('every candidate taken throws an exhaustion error naming the source path', () => {
    let thrown: unknown;
    try {
      nextAvailableDuplicateAssetPath('img/john.png', () => true);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(DuplicateNameExhaustedError);
    expect((thrown as DuplicateNameExhaustedError).sourcePath).toBe('img/john.png');
  });

  test('the last of 10000 candidates is still offered before exhaustion', () => {
    const lastCandidate = 'img/john copy 10000.png';
    expect(
      nextAvailableDuplicateAssetPath('img/john.png', (candidate) => candidate !== lastCandidate),
    ).toBe(lastCandidate);
  });
});

describe('document copy names', () => {
  test('an extension-less docName still takes " copy" at the end', () => {
    expect(nextAvailableDuplicateDocName('notes/a', () => false)).toEqual({
      docName: 'notes/a copy',
      attempt: 1,
    });
  });

  test('mints the first copy when the oracle reports nothing taken', () => {
    const result = nextAvailableDuplicateDocName('Guide', () => false);
    expect(result).toEqual({ docName: 'Guide copy', attempt: 1 });
  });

  test('skips store-resident names the oracle reports taken with no disk file', () => {
    const result = nextAvailableDuplicateDocName(
      'Guide',
      takenAmong(['Guide copy', 'Guide copy 2']),
    );
    expect(result).toEqual({ docName: 'Guide copy 3', attempt: 3 });
  });

  test('mints within the source folder', () => {
    const result = nextAvailableDuplicateDocName('notes/Guide', takenAmong(['notes/Guide copy']));
    expect(result).toEqual({ docName: 'notes/Guide copy 2', attempt: 2 });
  });
});

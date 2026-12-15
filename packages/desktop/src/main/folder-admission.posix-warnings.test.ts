import { describe, expect, test, vi } from 'vitest';
import { validateFolderPick } from '../../../server/src/folder-admission.ts';

vi.hoisted(() => {
  vi.resetModules();
});

vi.mock('node:path', async (importOriginal) => {
  const path = await importOriginal<typeof import('node:path')>();
  return { ...path, ...path.posix, default: path.posix };
});

const HOME = '/Users/test';

describe('validateFolderPick — /Volumes warnings', () => {
  test('mount root /Volumes/External returns volumes-mount warning', () => {
    const result = validateFolderPick('/Volumes/External', { homeDir: HOME });
    expect(result.warnings).toEqual([{ kind: 'volumes-mount' }]);
  });

  test('descendant of mount /Volumes/External/notes returns volumes-mount warning', () => {
    const result = validateFolderPick('/Volumes/External/notes', { homeDir: HOME });
    expect(result.warnings).toEqual([{ kind: 'volumes-mount' }]);
  });

  test('exact /Volumes carries no warning, since admission refuses it as a system folder', () => {
    const result = validateFolderPick('/Volumes', { homeDir: HOME });
    expect(result.warnings).toEqual([]);
  });

  test('/Volumes-likeprefix does NOT trigger (must be /Volumes/ separator)', () => {
    const result = validateFolderPick('/Volumes-typo', { homeDir: HOME });
    expect(result.warnings).toEqual([]);
  });
});

describe('validateFolderPick — purity + path normalization', () => {
  test('embedded ".." resolved before comparison', () => {
    const result = validateFolderPick('/Volumes/External/sub/../', { homeDir: HOME });
    expect(result.warnings).toEqual([{ kind: 'volumes-mount' }]);
  });
});

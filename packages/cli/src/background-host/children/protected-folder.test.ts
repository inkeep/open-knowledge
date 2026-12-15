import { describe, expect, test } from 'vitest';
import {
  folderPermissionNotice,
  type ProtectedFolder,
  protectedFolderOf,
} from './protected-folder.ts';

const home = '/Users/alex';
const mac = { platform: 'darwin', userHome: home } as const;

describe('which folders of a Mac macOS protects', () => {
  test.each([
    [`${home}/Documents/notes`, { kind: 'home-folder', name: 'Documents' }],
    [`${home}/Documents`, { kind: 'home-folder', name: 'Documents' }],
    [`${home}/Desktop/notes`, { kind: 'home-folder', name: 'Desktop' }],
    [`${home}/Downloads/projects/notes`, { kind: 'home-folder', name: 'Downloads' }],
    [`${home}/Library/Mobile Documents/com~apple~CloudDocs/notes`, { kind: 'icloud-drive' }],
    [
      `${home}/Library/Mobile Documents/iCloud~md~obsidian/Documents/vault`,
      { kind: 'icloud-drive' },
    ],
    ['/Volumes/Archive/notes', { kind: 'volume', name: 'Archive' }],
    ['/Volumes/Team Share', { kind: 'volume', name: 'Team Share' }],
  ] satisfies [string, ProtectedFolder][])(
    '%s is kept under a folder macOS protects',
    (folder, expected) => {
      expect(protectedFolderOf(folder, mac)).toEqual(expected);
    },
  );

  test.each([
    `${home}/Projects/notes`,
    `${home}/DocumentsArchive/notes`,
    `${home}/work/Documents`,
    `${home}/.openknowledge-cloud/brains/notes`,
    `${home}/Library/Application Support/notes`,
  ])('%s is not', (folder) => {
    expect(protectedFolderOf(folder, mac)).toBeNull();
  });

  test.each(['linux', 'win32'] as const)('on %s no folder counts', (platform) => {
    expect(protectedFolderOf(`${home}/Documents/notes`, { platform, userHome: home })).toBeNull();
  });
});

test.each([
  [{ kind: 'home-folder', name: 'Documents' }, 'Documents'],
  [{ kind: 'home-folder', name: 'Desktop' }, 'Desktop'],
  [{ kind: 'icloud-drive' }, 'iCloud Drive'],
  [{ kind: 'volume', name: 'Archive' }, 'Archive'],
] satisfies [ProtectedFolder, string][])(
  'the folder-permission message names %j',
  (folder, name) => {
    expect(folderPermissionNotice(folder)).toContain(name);
  },
);

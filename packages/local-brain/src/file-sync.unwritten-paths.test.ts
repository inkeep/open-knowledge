import { expect, test } from 'vitest';
import { unwrittenPaths } from './file-sync.ts';
import type { EntriesLeft, PublicationFailure } from './publication-failure.ts';

function heldOnOldFolder(holding?: EntriesLeft) {
  return {
    settled: 0,
    conflicts: [],
    heldFolders: [
      {
        folderId: 'folder-moved',
        relPath: 'moved',
        reason: 'publication-failed' as const,
        failure: {
          message: 'Folder rename conflicts with local files',
          needs: {
            kind: 'old-folder-on-disk' as const,
            relPath: 'sub',
            ...(holding === undefined ? {} : { holding }),
          },
        },
      },
    ],
  };
}

test.each([
  [undefined, 'the folder sub is still on disk next to moved'],
  [
    { names: ['notes.txt'], count: 1 },
    'the folder sub is still on disk next to moved, holding notes.txt',
  ],
  [
    { names: ['.DS_Store', 'a.md', 'kept/'], count: 5 },
    'the folder sub is still on disk next to moved, holding .DS_Store, a.md, kept/ and 2 more',
  ],
])('a folder waiting on its old folder names what is left in it: %j', (holding, found) => {
  expect(unwrittenPaths(heldOnOldFolder(holding))).toEqual({
    retried: [],
    awaitingDiskChange: [`moved/ (Folder rename conflicts with local files; ${found})`],
  });
});

function waitingFolder(relPath: string, failure: PublicationFailure) {
  return {
    settled: 0,
    conflicts: [],
    heldFolders: [
      {
        folderId: `folder-${relPath}`,
        relPath,
        reason: 'publication-failed' as const,
        failure,
      },
    ],
  };
}

const STILL_MOVING = 'Folder rename waits for items still moving out of its old folder';

test.each([
  [{ names: ['c.md'], count: 1 }, ['moved'], 'c.md in sub is still moving to moved'],
  [
    { names: ['a.md', 'img.png', 'x/'], count: 5 },
    ['', 'moved', 'moved/x'],
    'a.md, img.png, x/ and 2 more in sub are still moving to the top of the brain, moved and moved/x',
  ],
  [
    { names: ['c‮.md'], count: 1 },
    ['mo\u0007ved'],
    'c\\u202e.md in sub is still moving to mo\\u0007ved',
  ],
])(
  'a folder waiting on items still moving out of its old folder is retried on every pass, naming them and where they are moving: %j',
  (holding, movingTo, found) => {
    expect(
      unwrittenPaths(
        waitingFolder('moved', {
          code: 'FOLDER_CONTENT_MOVING',
          message: STILL_MOVING,
          waitsOn: { kind: 'content-moving', relPath: 'sub', holding, movingTo },
        }),
      ),
    ).toEqual({ retried: [`moved/ (${STILL_MOVING}; ${found})`], awaitingDiskChange: [] });
  },
);

test('a folder waiting on another folder still moving out of its new name is retried on every pass, naming that folder', () => {
  const message = 'Folder rename waits for another folder to move away from its new name';
  expect(
    unwrittenPaths(
      waitingFolder('moved', {
        code: 'FOLDER_TARGET_TAKEN',
        message,
        waitsOn: { kind: 'folder-moving-away', movingTo: 'h‮h' },
      }),
    ),
  ).toEqual({
    retried: [`moved/ (${message}; the folder h\\u202eh is still moving out of moved)`],
    awaitingDiskChange: [],
  });
});

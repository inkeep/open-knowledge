import { NO_REPLACE_PUBLICATION_UNSUPPORTED } from '@inkeep/openknowledge-daemon';
import { expect, test } from 'vitest';
import {
  classifyFileFailure,
  FailureMemory,
  FolderContentStillMoving,
  FolderRenameConflict,
  FolderRenameTargetTaken,
} from './publication-failure.ts';

const nodeFailure = (code: string, message: string) =>
  Object.assign(new Error(`${code}: ${message}, rename 'a.md' -> 'b.md'`), {
    code,
    syscall: 'rename',
  });

const nativeFailure = (message: string) =>
  Object.assign(new Error(message), { code: 'GenericFailure' });

test.each(['ENOSPC', 'EDQUOT', 'EROFS', 'EMFILE', 'ENFILE'])(
  'a %s error from Node stops the whole pass',
  (code) => {
    expect(classifyFileFailure(nodeFailure(code, 'volume or process limit'), 'darwin')).toEqual({
      stops: 'pass',
    });
  },
);

test.each([
  { code: 'EBUSY', message: 'resource busy or locked' },
  { code: 'EPERM', message: 'operation not permitted' },
  { code: 'EACCES', message: 'permission denied' },
  { code: 'EIO', message: 'i/o error' },
])('a $code error from Node holds only its page, retried on later passes', ({ code, message }) => {
  const error = nodeFailure(code, message);
  expect(classifyFileFailure(error, 'linux')).toEqual({
    stops: 'page',
    failure: { code, message: error.message },
  });
});

test.each([
  { code: 'EISDIR', needs: { kind: 'folder-at-path' } },
  { code: 'ENOTDIR', needs: { kind: 'file-in-path' } },
  { code: 'ELOOP', needs: { kind: 'link-loop' } },
])('a $code error from Node holds its page until the path changes on disk', ({ code, needs }) => {
  const error = nodeFailure(code, 'path refused');
  expect(classifyFileFailure(error, 'darwin')).toEqual({
    stops: 'page',
    failure: { code, message: error.message, needs },
  });
});

test.each([
  { platform: 'darwin', message: 'No space left on device (os error 28)' },
  { platform: 'linux', message: 'No space left on device (os error 28)' },
  { platform: 'win32', message: 'There is not enough space on the disk. (os error 112)' },
  { platform: 'win32', message: 'The disk is full. (os error 39)' },
] as const)(
  'a full disk the native addon reports on $platform as "$message" stops the whole pass',
  ({ platform, message }) => {
    expect(classifyFileFailure(nativeFailure(message), platform)).toEqual({ stops: 'pass' });
  },
);

test.each([
  { platform: 'darwin', message: 'Resource busy (os error 16)', needs: undefined },
  { platform: 'linux', message: 'Is a directory (os error 21)', needs: { kind: 'folder-at-path' } },
  { platform: 'win32', message: 'The printer is out of paper. (os error 28)', needs: undefined },
  {
    platform: 'win32',
    message:
      'The process cannot access the file because it is being used by another process. (os error 32)',
    needs: undefined,
  },
] as const)(
  'an operating system error the native addon reports on $platform as "$message" holds only its page',
  ({ platform, message, needs }) => {
    expect(classifyFileFailure(nativeFailure(message), platform)).toEqual({
      stops: 'page',
      failure: { code: 'GenericFailure', message, ...(needs === undefined ? {} : { needs }) },
    });
  },
);

test.each(['darwin', 'linux'] as const)(
  'a link the native addon reports on %s as refused by the drive holds only its page',
  (platform) => {
    const error = Object.assign(new Error('Operation not permitted (os error 1)'), {
      code: NO_REPLACE_PUBLICATION_UNSUPPORTED,
    });
    expect(classifyFileFailure(error, platform)).toEqual({
      stops: 'page',
      failure: { code: NO_REPLACE_PUBLICATION_UNSUPPORTED, message: error.message },
    });
  },
);

test.each([
  nativeFailure('Publication must stay in one directory'),
  nativeFailure('Invalid publication path'),
  Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' }),
  new Error('Projection publication ownership changed'),
  'not an error',
])('%s is not a file failure, so it stops the pass as it is', (error) => {
  expect(classifyFileFailure(error, 'darwin')).toBeUndefined();
});

test('a folder rename that finds both folders on disk holds the folder until the old one is gone', () => {
  expect(classifyFileFailure(new FolderRenameConflict('sub'), 'darwin')).toEqual({
    stops: 'page',
    failure: {
      message: 'Folder rename conflicts with local files',
      needs: { kind: 'old-folder-on-disk', relPath: 'sub' },
    },
  });
});

test('a folder rename whose old folder still holds entries names the first three and counts them all', () => {
  const left = ['.DS_Store', 'a.md', 'kept/', 'notes.txt', 'z.png'];
  expect(classifyFileFailure(new FolderRenameConflict('sub', left), 'darwin')).toEqual({
    stops: 'page',
    failure: {
      message: 'Folder rename conflicts with local files',
      needs: {
        kind: 'old-folder-on-disk',
        relPath: 'sub',
        holding: { names: ['.DS_Store', 'a.md', 'kept/'], count: 5 },
      },
    },
  });
});

test('a folder rename waiting on items still moving out of its old folder names the first three, counts them all and says where they are moving', () => {
  const moving = ['a.md', 'img.png', 'x/', 'x/a.md'];
  expect(
    classifyFileFailure(
      new FolderContentStillMoving('sub', moving, ['moved', 'moved/x']),
      'darwin',
    ),
  ).toEqual({
    stops: 'page',
    failure: {
      code: 'FOLDER_CONTENT_MOVING',
      message: 'Folder rename waits for items still moving out of its old folder',
      waitsOn: {
        kind: 'content-moving',
        relPath: 'sub',
        holding: { names: ['a.md', 'img.png', 'x/'], count: 4 },
        movingTo: ['moved', 'moved/x'],
      },
    },
  });
});

test('a folder rename waiting on another folder still moving out of its new name names where that folder lives, and its error carries that folder for the log', () => {
  const error = new FolderRenameTargetTaken('folder-hh', 'hh');
  expect({ folderId: error.folderId, livePath: error.livePath }).toEqual({
    folderId: 'folder-hh',
    livePath: 'hh',
  });
  expect(classifyFileFailure(error, 'darwin')).toEqual({
    stops: 'page',
    failure: {
      code: 'FOLDER_TARGET_TAKEN',
      message: 'Folder rename waits for another folder to move away from its new name',
      waitsOn: { kind: 'folder-moving-away', movingTo: 'hh' },
    },
  });
});

test('a folder whose hold moves between waiting on its old folder, on items still moving and on another folder at its new name is logged at each change', () => {
  const warned: string[] = [];
  const memory = new FailureMemory((_key, { failure }) => warned.push(failure.message));
  const remember = (error: Error) => {
    const classified = classifyFileFailure(error, 'darwin');
    if (classified?.stops !== 'page') throw new Error('expected a page failure');
    memory.record('folder-moved', { relPath: 'moved', failure: classified.failure }, error);
  };

  remember(new FolderRenameConflict('sub', ['.DS_Store']));
  remember(new FolderRenameConflict('sub', ['.DS_Store', 'notes.txt']));
  remember(new FolderContentStillMoving('sub', ['c.md'], ['moved']));
  remember(new FolderRenameTargetTaken('folder-hh', 'hh'));
  remember(new FolderRenameConflict('sub'));

  expect(warned).toEqual([
    'Folder rename conflicts with local files',
    'Folder rename waits for items still moving out of its old folder',
    'Folder rename waits for another folder to move away from its new name',
    'Folder rename conflicts with local files',
  ]);
});

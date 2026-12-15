import { expect, test } from 'vitest';
import { folderName } from './this-mac-folder-path';

test.each([
  { platform: 'darwin', folder: '/Users/ana/Field Notes/', name: 'Field Notes' },
  { platform: 'win32', folder: 'C:\\Users\\ana\\Field Notes\\', name: 'Field Notes' },
  { platform: 'darwin', folder: '/Users/ana/notes\\drafts', name: 'notes\\drafts' },
  { platform: 'linux', folder: '/home/ana/notes\\drafts', name: 'notes\\drafts' },
])('names $folder on $platform by its last segment, $name', ({ platform, folder, name }) => {
  expect(folderName(folder, platform)).toBe(name);
});

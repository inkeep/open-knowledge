import { basename } from 'node:path';
import { describe, expect, test } from 'vitest';
import { bindingStateDir } from './state-dir.ts';

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const EARLIER_ADDRESS = `https://cloud.example.com/projects/${BRAIN_ID}`;
const ADDRESS = `https://cloud.example.com/brains/${BRAIN_ID}`;

describe('bindingStateDir', () => {
  test.skipIf(process.platform === 'win32')(
    'a binding addressed under /brains/ keeps the sync state folder earlier builds created under /projects/',
    () => {
      expect(basename(bindingStateDir(ADDRESS, '/srv/notes'))).toBe(
        'ecc006158bdc1a824d5c940d2426879d8d08634f327e48288c0bb30729cc2b02',
      );
      expect(bindingStateDir(EARLIER_ADDRESS, '/srv/notes')).toBe(
        bindingStateDir(ADDRESS, '/srv/notes'),
      );
    },
  );

  test('another brain or another folder gets its own sync state folder', () => {
    const other = `https://cloud.example.com/brains/${BRAIN_ID.replace('3f', '4f')}`;
    expect(bindingStateDir(other, '/srv/notes')).not.toBe(bindingStateDir(ADDRESS, '/srv/notes'));
    expect(bindingStateDir(ADDRESS, '/srv/other')).not.toBe(bindingStateDir(ADDRESS, '/srv/notes'));
  });
});

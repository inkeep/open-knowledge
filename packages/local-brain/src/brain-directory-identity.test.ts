import { expect, test } from 'vitest';
import {
  type BrainDirectoryIdentity,
  compareBrainDirectories,
  compareRecordedDirectory,
} from './brain-directory-identity.ts';

test('Windows distinguishes file ids within a volume and equal file ids on different volumes', () => {
  const recorded = {
    path: 'X:\\notes',
    inode: '281474976710694',
    device: '916964862',
    volumeUuid: null,
    birth: null,
  };
  function compare(
    reading: Partial<BrainDirectoryIdentity>,
    record: Partial<BrainDirectoryIdentity> = {},
  ) {
    return compareBrainDirectories({
      recorded: { ...recorded, ...record },
      current: { ...recorded, ...record, ...reading },
      platform: 'win32',
    });
  }
  expect(compare({ path: 'W:\\notes' })).toBe('same');
  expect(compare({ device: '1823172104' })).toBe('different');
  expect(compare({ inode: '281474976710695' })).toBe('different');
  expect(
    compare({ inode: '6192449487782830' }, { inode: '5910974511072174', device: '480120585' }),
  ).toBe('different');
  expect(compare({ device: '0' })).toBe('cannot-tell');
  expect(compare({ path: 'W:\\notes' }, { device: '0' })).toBe('cannot-tell');
  expect(compare({ inode: '281474976710695' }, { device: '0' })).toBe('cannot-tell');
});

test('macOS compares volume UUIDs and uses the recorded place only when the record lacks a UUID', () => {
  const folder = {
    path: '/Volumes/notes',
    inode: '17',
    device: '16777232',
    volumeUuid: '1627167c-9838-4817-836c-5dc5f7b0471d',
    birth: null,
  };
  function compare(
    record: Partial<BrainDirectoryIdentity>,
    reading: Partial<BrainDirectoryIdentity>,
  ) {
    return compareBrainDirectories({
      recorded: { ...folder, ...record },
      current: { ...folder, ...reading },
      platform: 'darwin',
    });
  }
  const withoutUuid = { ...folder, volumeUuid: null };
  expect(compareRecordedDirectory({ recorded: folder, current: folder, platform: 'darwin' })).toBe(
    'full-match',
  );
  expect(
    compareRecordedDirectory({ recorded: withoutUuid, current: folder, platform: 'darwin' }),
  ).toBe('same-without-second-part');
  expect(
    compareRecordedDirectory({ recorded: folder, current: withoutUuid, platform: 'darwin' }),
  ).toBe('cannot-tell');
  expect(compare({}, { path: '/Volumes/moved', device: '16777237' })).toBe('same');
  expect(compare({}, { volumeUuid: '8063d998-b3ce-4e77-9074-7558271abf24' })).toBe('different');
  expect(compare({}, { inode: '18' })).toBe('different');
  expect(compare({ volumeUuid: null }, { inode: '18' })).toBe('different');
  expect(compare({ volumeUuid: null }, { path: '/Volumes/moved', inode: '18' })).toBe(
    'cannot-tell',
  );
  expect(compare({}, { volumeUuid: null })).toBe('cannot-tell');
  expect(compare({}, { inode: '18', volumeUuid: null })).toBe('cannot-tell');
  for (const volumeUuid of [null, folder.volumeUuid]) {
    expect(compare({ volumeUuid: null }, { volumeUuid })).toBe('same');
    expect(compare({ volumeUuid: null }, { path: '/Volumes/moved', volumeUuid })).toBe(
      'cannot-tell',
    );
  }
});

test('Linux distinguishes a remade directory from an inconclusive file id or creation time', () => {
  const folder = {
    path: '/mnt/notes',
    inode: '229',
    device: '49',
    birth: '1794873171276560500',
    volumeUuid: null,
  };
  const later = '1794873171277560500';
  function compare(
    record: Partial<BrainDirectoryIdentity>,
    reading: Partial<BrainDirectoryIdentity>,
    birthsKept = true,
  ) {
    return compareBrainDirectories({
      recorded: { ...folder, ...record },
      current: { ...folder, ...reading },
      platform: 'linux',
      readsBirthTimesNow: () => birthsKept,
    });
  }
  expect(compare({}, { path: '/mnt/moved', device: '50' })).toBe('same');
  expect(compare({}, { birth: later })).toBe('different');
  expect(compare({}, { inode: '231', birth: later })).toBe('different');
  expect(compare({}, { birth: null })).toBe('cannot-tell');
  expect(compare({}, { inode: '231', birth: null })).toBe('cannot-tell');
  expect(compare({}, { inode: '231' })).toBe('cannot-tell');
  expect(compare({ birth: null }, { inode: '231' })).toBe('cannot-tell');
  expect(compare({}, {}, false)).toBe('cannot-tell');
  expect(compare({}, { inode: '231', birth: later }, false)).toBe('cannot-tell');
  expect(compare({ birth: null }, {})).toBe('same');
  expect(compare({ birth: null }, { path: '/mnt/moved' })).toBe('cannot-tell');
});

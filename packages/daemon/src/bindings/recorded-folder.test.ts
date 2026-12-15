import { describe, expect, test } from 'vitest';
import { type FsIdentity, sameFolderAnywhere, sameFolderAtPath } from '../fs-identity.ts';

const apfsNotes: FsIdentity = {
  dev: '16777239',
  ino: '16',
  birth: '1795064335022972552',
  volume: 'cf6bd895-e89c-4ec5-b53b-c8fd63e8bada',
};

const fat32Notes: FsIdentity = {
  dev: '16777237',
  ino: '3',
  birth: '1795064412000000000',
  volume: '5f4c9626-9a83-361e-9534-207febf73355',
};

describe('a folder found at a new path is the recorded one only on evidence that survives a replug', () => {
  test.each([
    [
      'the same volume, attached again under another device number',
      'darwin',
      apfsNotes,
      { ...apfsNotes, dev: '16777243' },
      true,
    ],
    [
      'a ditto copy on another volume that kept the creation time and drew the same inode',
      'darwin',
      apfsNotes,
      { ...apfsNotes, volume: 'c0d6148d-8a1e-43e1-a242-9a2c9fc6cfd4' },
      false,
    ],
    [
      'a folder made in the same second on another FAT32 stick that reused the device number and slot',
      'darwin',
      fat32Notes,
      { ...fat32Notes, volume: 'e4997f0a-46fe-3f5b-a39d-33bec9da3ae2' },
      false,
    ],
    [
      'the folder deleted and made again on the same volume',
      'darwin',
      apfsNotes,
      { ...apfsNotes, ino: '17', birth: '1795064349719702049' },
      false,
    ],
    [
      'a folder on another exFAT stick that reused the device number and slot',
      'darwin',
      { ...fat32Notes, ino: '6', birth: '1795064368570000000' },
      {
        ...fat32Notes,
        ino: '6',
        birth: '1795064383200000000',
        volume: 'c3b7a464-9b96-3d70-8bff-f5f5337a8571',
      },
      false,
    ],
    [
      'a record an earlier version kept without a creation time',
      'darwin',
      { dev: apfsNotes.dev, ino: apfsNotes.ino },
      apfsNotes,
      false,
    ],
    [
      'a record kept without its volume',
      'darwin',
      { dev: apfsNotes.dev, ino: apfsNotes.ino, birth: apfsNotes.birth },
      apfsNotes,
      false,
    ],
    [
      'the same volume serial, inode and creation time on Windows',
      'win32',
      { dev: '2753839874', ino: '562949953421400', birth: '1795064335022972500' },
      { dev: '2753839874', ino: '562949953421400', birth: '1795064335022972500' },
      true,
    ],
    [
      'another volume serial on Windows',
      'win32',
      { dev: '2753839874', ino: '562949953421400', birth: '1795064335022972500' },
      { dev: '1170359296', ino: '562949953421400', birth: '1795064335022972500' },
      false,
    ],
    [
      'a Linux record without a creation time',
      'linux',
      { dev: '2049', ino: '131074' },
      { dev: '2049', ino: '131074' },
      false,
    ],
    [
      'a Linux folder with the same device, inode and creation time',
      'linux',
      { dev: '2049', ino: '131074', birth: '1795064335022972552' },
      { dev: '2049', ino: '131074', birth: '1795064335022972552' },
      true,
    ],
  ] as const)('%s', (_case, platform, recorded, found, same) => {
    expect(sameFolderAnywhere(recorded, found, platform)).toBe(same);
  });
});

describe('a folder found at its recorded path is the recorded one when the device and inode match, or when the identity that survives a replug matches', () => {
  test.each([
    [
      'the same device and inode, as an earlier version recorded them',
      'darwin',
      { dev: apfsNotes.dev, ino: apfsNotes.ino },
      { ...apfsNotes },
      true,
    ],
    [
      'the same volume attached again under another device number',
      'darwin',
      apfsNotes,
      { ...apfsNotes, dev: '16777243' },
      true,
    ],
    [
      'another volume under another device number, with the same inode and creation time',
      'darwin',
      apfsNotes,
      { ...apfsNotes, dev: '16777243', volume: 'c0d6148d-8a1e-43e1-a242-9a2c9fc6cfd4' },
      false,
    ],
    [
      'a record an earlier version kept without a creation time, under another device number',
      'darwin',
      { dev: apfsNotes.dev, ino: apfsNotes.ino },
      { ...apfsNotes, dev: '16777243' },
      false,
    ],
    [
      'the same device and inode but another creation time',
      'darwin',
      apfsNotes,
      { ...apfsNotes, birth: '1795064349719702049' },
      false,
    ],
    [
      'another device number on Linux, where a replug is told apart only by the device',
      'linux',
      { dev: '2049', ino: '131074', birth: '1795064335022972552' },
      { dev: '2065', ino: '131074', birth: '1795064335022972552' },
      false,
    ],
  ] as const)('%s', (_case, platform, recorded, found, same) => {
    expect(sameFolderAtPath(recorded, found, platform)).toBe(same);
  });
});

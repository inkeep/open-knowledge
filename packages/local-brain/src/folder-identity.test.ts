import { lstatSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { brainFolderIdentity, folderIdentityOf, holdsRecordedFolder } from './folder-identity.ts';

const stampedTimes = vi.hoisted(() => new Map<string, { birthtimeNs: bigint; ctimeNs: bigint }>());

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    lstatSync: ((...args: unknown[]) => {
      const stat = Reflect.apply(fs.lstatSync, fs, args);
      const times = typeof args[0] === 'string' && stampedTimes.get(args[0]);
      if (times && stat) Object.assign(stat, times);
      return stat;
    }) as typeof fs.lstatSync,
  };
});

const root = { dev: 7n, birthtimeNs: 100n, ctimeNs: 900n };
const original = { dev: 7n, ino: 153120n, birthtimeNs: 200n, ctimeNs: 300n };
const recreated = { dev: 7n, ino: 153120n, birthtimeNs: 800n, ctimeNs: 800n };

test('on Linux an empty folder recreated on the inode a mapped folder freed is not that folder', () => {
  const recorded = folderIdentityOf(original, root, 'linux');

  expect(recorded).toEqual({ device: '7', inode: '153120', birth: '200' });
  expect(holdsRecordedFolder(folderIdentityOf(recreated, root, 'linux'), recorded)).toBe(false);
});

test('on Linux a folder renamed on disk keeps its inode and birth time, so it is still the mapped folder', () => {
  const recorded = folderIdentityOf(original, root, 'linux');
  const moved = { ...original, ctimeNs: 950n };

  expect(holdsRecordedFolder(folderIdentityOf(moved, root, 'linux'), recorded)).toBe(true);
});

test('a birth time is kept only when the folder or the brain root on its device shows one earlier than its last change', () => {
  const unchangedRoot = { ...root, birthtimeNs: 900n };
  const otherDeviceRoot = { ...root, dev: 8n };

  expect(folderIdentityOf(recreated, root, 'linux').birth).toBe('800');
  expect(folderIdentityOf(recreated, unchangedRoot, 'linux').birth).toBeNull();
  expect(folderIdentityOf(recreated, otherDeviceRoot, 'linux').birth).toBeNull();
  expect(folderIdentityOf({ ...recreated, ctimeNs: 850n }, unchangedRoot, 'linux').birth).toBe(
    '800',
  );
});

test('where Node reports the change time as the birth time, no birth time is kept, so the folder is still the mapped folder once real birth times are reported', () => {
  const asReported = { ...original, birthtimeNs: original.ctimeNs };
  const rootAsReported = { ...root, birthtimeNs: root.ctimeNs };
  const recorded = folderIdentityOf(asReported, rootAsReported, 'linux');

  expect(recorded).toEqual({ device: '7', inode: '153120', birth: null });
  const entryAdded = { ...original, ctimeNs: 700n };
  expect(folderIdentityOf(entryAdded, root, 'linux').birth).toBe('200');
  expect(holdsRecordedFolder(folderIdentityOf(entryAdded, root, 'linux'), recorded)).toBe(true);
});

test('a mapping recorded without a birth time, or a filesystem that keeps none, compares device and inode alone', () => {
  const unrecorded = { device: '7', inode: '153120', birth: null };
  expect(holdsRecordedFolder(folderIdentityOf(recreated, root, 'linux'), unrecorded)).toBe(true);

  const noBirth = { ...recreated, birthtimeNs: 0n };
  expect(folderIdentityOf(noBirth, root, 'linux').birth).toBeNull();
  const recorded = folderIdentityOf(original, root, 'linux');
  expect(holdsRecordedFolder(folderIdentityOf(noBirth, root, 'linux'), recorded)).toBe(true);
  expect(
    holdsRecordedFolder(folderIdentityOf({ ...original, ino: 153121n }, root, 'linux'), recorded),
  ).toBe(false);
  expect(holdsRecordedFolder(undefined, recorded)).toBe(false);
});

test('on macOS and Windows a folder is its device and inode, as before', () => {
  for (const platform of ['darwin', 'win32'] as const) {
    const recorded = folderIdentityOf(original, root, platform);
    expect(recorded).toEqual({ device: '7', inode: '153120', birth: null });
    expect(holdsRecordedFolder(folderIdentityOf(recreated, root, platform), recorded)).toBe(true);
    expect(
      holdsRecordedFolder(
        folderIdentityOf(recreated, root, platform),
        folderIdentityOf(original, root, 'linux'),
      ),
    ).toBe(true);
  }
});

test('on Linux a folder in a brain made inside a new folder keeps its birth time when a directory further up its drive shows one, so a replacement on its inode is not that folder', () => {
  const top = mkdtempSync(join(tmpdir(), 'ok-folder-identity-'));
  onTestFinished(() => {
    stampedTimes.clear();
    rmSync(top, { recursive: true, force: true });
  });
  const brain = join(top, 'parent', 'brain');
  const folder = join(brain, 'notes');
  mkdirSync(folder, { recursive: true });
  stampedTimes.set(top, { birthtimeNs: 100n, ctimeNs: 900n });
  stampedTimes.set(dirname(brain), { birthtimeNs: 900n, ctimeNs: 900n });
  stampedTimes.set(brain, { birthtimeNs: 900n, ctimeNs: 900n });
  stampedTimes.set(folder, { birthtimeNs: 800n, ctimeNs: 800n });

  const recorded = brainFolderIdentity(
    lstatSync(folder, { bigint: true }),
    brain,
    undefined,
    'linux',
  );
  expect(recorded.birth).toBe('800');

  stampedTimes.set(folder, { birthtimeNs: 850n, ctimeNs: 850n });
  const replacement = brainFolderIdentity(
    lstatSync(folder, { bigint: true }),
    brain,
    undefined,
    'linux',
  );
  expect(replacement.inode).toBe(recorded.inode);
  expect(holdsRecordedFolder(replacement, recorded)).toBe(false);
});

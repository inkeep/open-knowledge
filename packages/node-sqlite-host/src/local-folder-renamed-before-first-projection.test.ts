import { mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import {
  listing,
  makeFolderHostSandbox,
  moveFolder,
  rootFolders,
} from './folder-host-rig.test-helper.ts';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

async function startHoldingTaken(
  files: Readonly<Record<string, string>>,
  writeBinary: Readonly<Record<string, Buffer>> = {},
) {
  const sandbox = await makeFolderHostSandbox(files, 'ok-renamed-before-projection-');
  onTestFinished(() => sandbox.close());
  for (const [relPath, bytes] of Object.entries(writeBinary))
    writeFileSync(join(sandbox.folder, relPath), bytes);
  const state = {
    holdingTaken: false,
    heldTakenAsked: false,
    arriveDuringProjection: undefined as (() => void) | undefined,
  };
  const host = await sandbox.start({
    holdPublication: (relPath) => {
      if (relPath === 'seed' && state.arriveDuringProjection !== undefined) {
        const arrive = state.arriveDuringProjection;
        state.arriveDuringProjection = undefined;
        arrive();
      }
      if (relPath !== 'taken' || !state.holdingTaken) return false;
      state.heldTakenAsked = true;
      return true;
    },
  });
  await host.opening;
  await host.localBrain.files.reconcile();
  return { sandbox, host, files: host.localBrain.files, state };
}

async function renameWhileHeldThenRelease(
  rig: Awaited<ReturnType<typeof startHoldingTaken>>,
): Promise<void> {
  expect(await rootFolders(rig.host)).toContain('taken');
  await moveFolder(rig.host, 'taken', 'renamed');
  expect(rig.state.heldTakenAsked).toBe(true);
  rig.state.holdingTaken = false;
  await rig.files.reconcile();
  await rig.files.reconcile();
}

async function onDiskAfterRename(rig: Awaited<ReturnType<typeof startHoldingTaken>>) {
  return {
    oldFolder: listing(join(rig.sandbox.folder, 'taken')),
    newFolder: listing(join(rig.sandbox.folder, 'renamed')),
    folders: await rootFolders(rig.host),
  };
}

const takenInByIntake = [
  {
    name: 'an empty folder',
    entry: undefined,
    place: () => {},
  },
  {
    name: 'a folder holding only an attachment',
    entry: 'image.png',
    place: (folder: string) => writeFileSync(join(folder, 'taken', 'image.png'), PNG),
  },
  {
    name: 'a folder holding only a link to a page',
    entry: 'link.md',
    place: (folder: string) => symlinkSync('../page.md', join(folder, 'taken', 'link.md')),
  },
] as const;

for (const { name, entry, place } of takenInByIntake) {
  test(`${name} made on disk and renamed in the app before a pass projects it moves on disk without leaving its old folder behind`, async () => {
    const rig = await startHoldingTaken({ 'page.md': 'Page.\n' });
    mkdirSync(join(rig.sandbox.folder, 'taken'));
    place(rig.sandbox.folder);
    rig.state.holdingTaken = true;
    await rig.files.reconcile();

    await renameWhileHeldThenRelease(rig);

    expect(await onDiskAfterRename(rig)).toEqual({
      oldFolder: 'absent',
      newFolder: entry === undefined ? [] : [entry],
      folders: ['renamed'],
    });
  });
}

const broughtInByAssetLane = [
  {
    name: 'a new attachment',
    binary: {},
    arrive: (folder: string) => {
      mkdirSync(join(folder, 'taken'));
      writeFileSync(join(folder, 'taken', 'image.png'), PNG);
    },
  },
  {
    name: 'an attachment moved in from elsewhere',
    binary: { 'image.png': PNG },
    arrive: (folder: string) => {
      mkdirSync(join(folder, 'taken'));
      renameSync(join(folder, 'image.png'), join(folder, 'taken', 'image.png'));
    },
  },
] as const;

for (const { name, binary, arrive } of broughtInByAssetLane) {
  test(`a folder ${name} brings in after intake has walked the disk, renamed in the app before a pass projects it, moves on disk without leaving its old folder behind`, async () => {
    const rig = await startHoldingTaken({ 'page.md': 'Page.\n', 'seed/s.md': 'Seed.\n' }, binary);
    rig.state.arriveDuringProjection = () => arrive(rig.sandbox.folder);
    await rig.files.reconcile();
    rig.state.holdingTaken = true;
    expect(rig.state.arriveDuringProjection).toBeUndefined();
    await rig.files.reconcile();

    await renameWhileHeldThenRelease(rig);

    expect(await onDiskAfterRename(rig)).toEqual({
      oldFolder: 'absent',
      newFolder: ['image.png'],
      folders: ['renamed', 'seed'],
    });
  });
}

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  type DiscoverBrainOptions,
  discoverBrain,
  folderState,
  REJECTION_REASON_COPY,
  unsafeFolderLocation,
} from './folder-admission.ts';

let tmpRoot: string;

beforeEach(() => {
  tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'ok-folder-state-')));
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe('folderState', () => {
  test("returns 'free' when the path does not exist", () => {
    expect(folderState(join(tmpRoot, 'absent'))).toBe('free');
  });

  test("returns 'exists-empty' for an empty directory", () => {
    const dir = join(tmpRoot, 'empty');
    mkdirSync(dir);
    expect(folderState(dir)).toBe('exists-empty');
  });

  test("returns 'exists-nonempty' for a directory with entries", () => {
    const dir = join(tmpRoot, 'nonempty');
    mkdirSync(dir);
    writeFileSync(join(dir, 'README.md'), 'hi');
    expect(folderState(dir)).toBe('exists-nonempty');
  });

  test("treats a regular file at the path as 'exists-nonempty'", () => {
    const f = join(tmpRoot, 'a-file');
    writeFileSync(f, 'hi');
    expect(folderState(f)).toBe('exists-nonempty');
  });
});

describe('discoverBrain refuses mounted volumes and app bundles', () => {
  let home: string;
  let mounts: Set<string>;
  const options = (overrides: Partial<DiscoverBrainOptions> = {}): DiscoverBrainOptions => ({
    homeDir: home,
    dirSizeProbe: null,
    isVolumeRoot: (dir) => mounts.has(dir),
    platform: 'darwin',
    ...overrides,
  });
  const folder = (...segments: string[]): string => {
    const dir = join(tmpRoot, ...segments);
    mkdirSync(dir, { recursive: true });
    return dir;
  };

  beforeEach(() => {
    home = folder('people', 'someone');
    mounts = new Set();
  });

  test('the top of a mounted volume is refused', async () => {
    const volume = folder('mounts', 'Installer');
    mounts.add(volume);

    expect(await discoverBrain(volume, options())).toEqual({
      kind: 'rejected',
      reason: 'volume-root',
    });
  });

  test('a folder inside a mounted volume can still become a brain', async () => {
    const volume = folder('mounts', 'External');
    const notes = folder('mounts', 'External', 'notes');
    mounts.add(volume);

    expect(await discoverBrain(notes, options())).toMatchObject({
      kind: 'fresh',
      projectDir: notes,
    });
  });

  test('a volume mounted inside the home folder is refused like any other volume', async () => {
    const volume = folder('people', 'someone', 'Encrypted');
    mounts.add(volume);

    expect(await discoverBrain(volume, options())).toEqual({
      kind: 'rejected',
      reason: 'volume-root',
    });
  });

  test('a link to the top of a volume is refused by where it leads', async () => {
    const volume = folder('mounts', 'Disk');
    mounts.add(volume);
    const link = join(tmpRoot, 'mounts', 'Disk-link');
    symlinkSync(volume, link);

    expect(await discoverBrain(link, options())).toEqual({
      kind: 'rejected',
      reason: 'volume-root',
    });
  });

  test('home, the top of a drive and system folders keep their own reasons on a volume', async () => {
    mounts.add(home);
    const drive = folder('drive');
    mounts.add(drive);

    expect(await discoverBrain(home, options())).toEqual({
      kind: 'rejected',
      reason: 'home-directory',
    });
    expect(
      await discoverBrain(drive, options({ isFilesystemRoot: (dir) => dir === drive })),
    ).toEqual({ kind: 'rejected', reason: 'filesystem-root' });
    expect(await discoverBrain(join(tmpRoot, 'people'), options())).toEqual({
      kind: 'rejected',
      reason: 'system-directory',
    });
  });

  test.each([
    ['an app', ['Applications', 'Notes.app']],
    ['a folder inside an app', ['Applications', 'Notes.app', 'Contents', 'Resources']],
    ['an app spelled in capitals', ['Apps', 'TOOL.APP']],
    ['an app inside a mounted installer', ['mounts', 'Installer', 'OpenKnowledge.app']],
  ])('on macOS %s is refused', async (_label, segments) => {
    const picked = folder(...segments);

    expect(await discoverBrain(picked, options())).toEqual({
      kind: 'rejected',
      reason: 'app-bundle',
    });
  });

  test('a link into an app is refused by where it leads', async () => {
    const inside = folder('Applications', 'Notes.app', 'Contents');
    const link = join(tmpRoot, 'Applications', 'notes-link');
    symlinkSync(inside, link);

    expect(await discoverBrain(link, options())).toEqual({
      kind: 'rejected',
      reason: 'app-bundle',
    });
  });

  test.each([['notes.application'], ['my.apps'], ['.app'], ['app']])(
    'on macOS a folder named %s is not an app',
    async (name) => {
      const picked = folder('work', name);

      expect(await discoverBrain(picked, options())).toMatchObject({ kind: 'fresh' });
    },
  );

  test.each([['linux'], ['win32']] as const)(
    'on %s a folder whose name ends in .app is an ordinary folder',
    async (platform) => {
      const picked = folder('work', 'Notes.app');

      expect(await discoverBrain(picked, options({ platform }))).toMatchObject({
        kind: 'fresh',
        projectDir: picked,
      });
    },
  );
});

describe('unsafeFolderLocation', () => {
  test('refuses everything in the Windows AppData folder of the home folder', () => {
    const classify = (dir: string) =>
      unsafeFolderLocation(dir, {
        homeDir: 'C:\\Users\\Alex',
        platform: 'win32',
        isVolumeRoot: () => false,
      });
    expect(
      [
        'C:\\Users\\Alex\\AppData',
        'C:\\Users\\Alex\\AppData\\Roaming',
        'C:\\Users\\Alex\\AppData\\Local',
        'C:\\Users\\Alex\\AppData\\LocalLow\\Editor',
        'c:/users/ALEX/appdata/ROAMING/Editor',
        'C:\\USERS\\alex\\APPDATA\\local\\Editor',
        'C:\\Users\\Alex\\Notes',
        'C:\\Users\\Alex\\Notes\\AppData\\Roaming',
        'C:\\Users\\Alex\\AppData\\Packages\\Notes',
        'C:\\Users\\Alex\\AppDataNotes',
      ].map(classify),
    ).toEqual([
      'settings-folder',
      'settings-folder',
      'settings-folder',
      'settings-folder',
      'settings-folder',
      'settings-folder',
      null,
      null,
      'settings-folder',
      null,
    ]);
  });

  test('names the unsafe kind of a folder and nothing for an ordinary folder', () => {
    const home = join(tmpRoot, 'people', 'someone');
    const volume = join(tmpRoot, 'mounts', 'USB');
    const app = join(tmpRoot, 'Applications', 'Notes.app');
    const notes = join(home, 'notes');
    for (const dir of [notes, volume, app]) mkdirSync(dir, { recursive: true });
    const probes = {
      homeDir: home,
      isVolumeRoot: (dir: string) => dir === volume,
      platform: 'darwin' as const,
    };

    expect(
      [home, join(tmpRoot, 'people'), volume, app, notes].map((dir) =>
        unsafeFolderLocation(dir, probes),
      ),
    ).toEqual(['home-directory', 'system-directory', 'volume-root', 'app-bundle', null]);
  });

  test.each([
    ['the macOS Trash', ['.Trash', 'Field notes']],
    ['a folder inside a trashed folder', ['.Trash', 'Field notes', 'drafts']],
    ['the Linux Trash', ['.local', 'share', 'Trash', 'files', 'Field notes']],
    ['a volume Trash on macOS', ['..', '..', 'mounts', 'USB', '.Trashes', '501', 'Field notes']],
    ['a volume Trash on Linux', ['..', '..', 'mounts', 'USB', '.Trash-1000', 'files', 'notes']],
    ['the Windows Recycle Bin', ['..', '..', '$Recycle.Bin', 'S-1-5-21', 'Field notes']],
  ])('a folder in %s is refused as being in the Trash', (_where, parts) => {
    const home = join(tmpRoot, 'people', 'someone');
    const dir = join(home, ...parts);
    mkdirSync(dir, { recursive: true });

    expect(
      unsafeFolderLocation(dir, { homeDir: home, isVolumeRoot: () => false, platform: 'darwin' }),
    ).toBe('trash');
  });

  test.each([
    ['a key folder', ['.ssh']],
    ['a folder inside a credentials folder', ['.aws', 'notes']],
    ['the GnuPG folder', ['.gnupg']],
    ['the Kubernetes folder', ['.kube', 'cache']],
    ['the Docker folder', ['.docker']],
    ['the Azure folder', ['.azure']],
    ['a key folder spelled in other case', ['.SSH']],
    ['an app settings folder', ['.config', 'gh']],
    ['the macOS Library', ['Library']],
    ['a folder inside the macOS Library', ['Library', 'Application Support', 'notes']],
  ])('%s under the home folder is refused as a settings folder', (_what, parts) => {
    const home = join(tmpRoot, 'people', 'someone');
    const dir = join(home, ...parts);
    mkdirSync(dir, { recursive: true });

    expect(
      unsafeFolderLocation(dir, { homeDir: home, isVolumeRoot: () => false, platform: 'darwin' }),
    ).toBe('settings-folder');
  });

  test.each(Object.values(DESKTOP_PRODUCTS).map(({ userHomeDirName }) => userHomeDirName))(
    'a folder an agent chat makes inside OpenKnowledge’s own %s folder is refused as a settings folder',
    (userHomeDirName) => {
      const home = join(tmpRoot, 'people', 'someone');
      const dir = join(
        home,
        userHomeDirName,
        'agents',
        'home',
        'place',
        'sessions',
        'thread',
        'notes',
      );
      mkdirSync(dir, { recursive: true });

      expect(
        unsafeFolderLocation(dir, { homeDir: home, isVolumeRoot: () => false, platform: 'darwin' }),
      ).toBe('settings-folder');
    },
  );

  test.each(
    [
      ...Object.values(DESKTOP_PRODUCTS),
      { userHomeDirName: '.openknowledge-internal-0011223344556677' },
    ].flatMap(({ userHomeDirName }) => [
      [userHomeDirName, 'an existing'],
      [userHomeDirName, 'a missing'],
    ]),
  )(
    'when %s is a link to a folder elsewhere, %s folder named through that folder is refused as a settings folder',
    (userHomeDirName, existence) => {
      const home = join(tmpRoot, 'people', 'someone');
      const linkedRoot = join(tmpRoot, 'elsewhere', userHomeDirName);
      const scratch = join(linkedRoot, 'agents', 'home', 'place', 'sessions', 'thread');
      mkdirSync(home, { recursive: true });
      mkdirSync(scratch, { recursive: true });
      symlinkSync(linkedRoot, join(home, userHomeDirName));
      const dir = join(scratch, 'notes');
      if (existence === 'an existing') mkdirSync(dir);

      expect(
        unsafeFolderLocation(dir, { homeDir: home, isVolumeRoot: () => false, platform: 'darwin' }),
      ).toBe('settings-folder');
    },
  );

  test('a link to a settings folder is judged by where it leads', () => {
    const home = join(tmpRoot, 'people', 'someone');
    const keys = join(home, '.ssh');
    mkdirSync(keys, { recursive: true });
    const link = join(tmpRoot, 'elsewhere', 'keys');
    mkdirSync(join(tmpRoot, 'elsewhere'), { recursive: true });
    symlinkSync(keys, link);

    expect(
      unsafeFolderLocation(link, { homeDir: home, isVolumeRoot: () => false, platform: 'darwin' }),
    ).toBe('settings-folder');
  });

  test.each([
    ['iCloud Drive', ['Library', 'Mobile Documents', 'com~apple~CloudDocs', 'notes']],
    ['a cloud storage provider', ['Library', 'CloudStorage', 'Dropbox', 'notes']],
    ['a folder whose name only starts like a settings folder', ['.configs', 'notes']],
    ['a settings folder name deeper in the home folder', ['notes', '.config']],
  ])('%s is an ordinary folder', (_what, parts) => {
    const home = join(tmpRoot, 'people', 'someone');
    const dir = join(home, ...parts);
    mkdirSync(dir, { recursive: true });

    expect(
      unsafeFolderLocation(dir, { homeDir: home, isVolumeRoot: () => false, platform: 'darwin' }),
    ).toBeNull();
  });

  test.each([
    ['linux', ['Library', 'notes']],
    ['win32', ['Library', 'notes']],
    ['linux', ['.SSH']],
    ['linux', ['AppData', 'Local']],
    ['darwin', ['AppData', 'Roaming']],
  ] as const)('on %s, %j under the home folder is an ordinary folder', (platform, parts) => {
    const home = join(tmpRoot, 'people', 'someone');
    const dir = join(home, ...parts);
    mkdirSync(dir, { recursive: true });

    expect(
      unsafeFolderLocation(dir, { homeDir: home, isVolumeRoot: () => false, platform }),
    ).toBeNull();
  });

  test.each(['linux', 'win32'] as const)('on %s, a key folder is still refused', (platform) => {
    const home = join(tmpRoot, 'people', 'someone');
    const dir = join(home, '.ssh');
    mkdirSync(dir, { recursive: true });

    expect(unsafeFolderLocation(dir, { homeDir: home, isVolumeRoot: () => false, platform })).toBe(
      'settings-folder',
    );
  });

  test('discovery refuses a settings folder before looking for a brain', async () => {
    const home = join(tmpRoot, 'people', 'someone');
    const dir = join(home, '.ssh');
    mkdirSync(dir, { recursive: true });

    expect(
      await discoverBrain(dir, {
        dirSizeProbe: null,
        homeDir: home,
        isVolumeRoot: () => false,
        platform: 'darwin',
      }),
    ).toEqual({ kind: 'rejected', reason: 'settings-folder' });
    expect(REJECTION_REASON_COPY['settings-folder']).toMatch(/settings or keys/);
  });

  test('a folder that only has Trash in its name is an ordinary folder', () => {
    const home = join(tmpRoot, 'people', 'someone');
    const dir = join(home, 'notes', 'Trash talk', '.trash-notes');
    mkdirSync(dir, { recursive: true });

    expect(
      unsafeFolderLocation(dir, { homeDir: home, isVolumeRoot: () => false, platform: 'darwin' }),
    ).toBeNull();
  });
});

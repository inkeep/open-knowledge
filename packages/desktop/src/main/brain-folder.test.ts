import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  type BrainRef,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { describe, expect, test } from 'vitest';
import { createShownBrainFolders } from './brain-folder.ts';
import type { ShellWindowId } from './window-states/window-states.ts';

const HOME = '/Users/someone';
const SYNCED_FOLDER = '/Users/someone/Synced Brain';
const LOCAL_FOLDER = '/Users/someone/Notes';
const SERVER = parseCloudServer('https://cloud.example');
const SYNCED_ID = parseCloudBrainId('11111111-1111-4111-8111-111111111111');
const UNSYNCED_ID = parseCloudBrainId('22222222-2222-4222-8222-222222222222');
const LOCAL_ID = parseDeviceBrainId('33333333-3333-4333-8333-333333333333');
const STARTING_ID = parseDeviceBrainId('44444444-4444-4444-8444-444444444444');
if (
  SERVER === undefined ||
  SYNCED_ID === undefined ||
  UNSYNCED_ID === undefined ||
  LOCAL_ID === undefined ||
  STARTING_ID === undefined
) {
  throw new Error('fixture identities must parse');
}
const SYNCED_URL = cloudBrainBaseUrl(SERVER, SYNCED_ID);
const UNSYNCED_URL = cloudBrainBaseUrl(SERVER, UNSYNCED_ID);

const cloudBrain = (brainId: typeof SYNCED_ID): BrainRef => ({
  host: 'cloud',
  account: { server: SERVER, accountId: 'account-1' },
  workspaceId: 'ws-1',
  brainId,
});

const SYNCED_WINDOW = 1 as ShellWindowId;
const UNSYNCED_WINDOW = 2 as ShellWindowId;
const LOCAL_WINDOW = 3 as ShellWindowId;
const STARTING_WINDOW = 4 as ShellWindowId;
const HOME_WINDOW = 5 as ShellWindowId;
const SIGNED_OUT_WINDOW = 6 as ShellWindowId;

const shown = new Map<ShellWindowId, BrainRef>([
  [SYNCED_WINDOW, cloudBrain(SYNCED_ID)],
  [UNSYNCED_WINDOW, cloudBrain(UNSYNCED_ID)],
  [LOCAL_WINDOW, { host: 'device', brainId: LOCAL_ID }],
  [STARTING_WINDOW, { host: 'device', brainId: STARTING_ID }],
]);

function cloudFoldersBinding(bound: ReadonlyMap<string, string>) {
  return {
    getState: (projectUrl: string) => {
      const folder = bound.get(projectUrl);
      return folder === undefined ? null : { folder };
    },
  };
}

function shownFolders(
  terminalAvailable = true,
  bound: ReadonlyMap<string, string> = new Map([[SYNCED_URL, SYNCED_FOLDER]]),
) {
  return createShownBrainFolders({
    shownBrain: (window) => shown.get(window) ?? null,
    showsHome: (window) => window === HOME_WINDOW,
    localFolder: (brain) => (brain === LOCAL_ID ? LOCAL_FOLDER : null),
    cloudFolders: () => cloudFoldersBinding(bound),
    terminalAvailable: () => terminalAvailable,
    home: () => HOME,
  });
}

describe('where a main window opens a terminal', () => {
  test('a Cloud brain without folder sync opens terminals in the home directory, which is not the brain folder', () => {
    const folders = shownFolders();
    expect(folders.terminalRoot(UNSYNCED_WINDOW)).toEqual({ kind: 'home', folder: HOME });
    expect(folders.shownBrainFolder(UNSYNCED_WINDOW)?.folder).toBeNull();
  });

  test('a Cloud brain with folder sync and a local brain open terminals in their own folder', () => {
    const folders = shownFolders();
    expect(folders.terminalRoot(SYNCED_WINDOW)).toEqual({
      kind: 'brain-folder',
      folder: SYNCED_FOLDER,
    });
    expect(folders.terminalRoot(LOCAL_WINDOW)).toEqual({
      kind: 'brain-folder',
      folder: LOCAL_FOLDER,
    });
  });

  test('turning folder sync on or off in an open brain moves where its next terminal opens', () => {
    const bound = new Map([[SYNCED_URL, SYNCED_FOLDER]]);
    const folders = shownFolders(true, bound);
    expect(folders.terminalRoot(UNSYNCED_WINDOW)).toEqual({ kind: 'home', folder: HOME });
    bound.set(UNSYNCED_URL, '/Users/someone/Now Synced');
    expect(folders.terminalRoot(UNSYNCED_WINDOW)).toEqual({
      kind: 'brain-folder',
      folder: '/Users/someone/Now Synced',
    });
    bound.delete(UNSYNCED_URL);
    expect(folders.terminalRoot(UNSYNCED_WINDOW)).toEqual({ kind: 'home', folder: HOME });
  });

  test('Home opens terminals in the home directory', () => {
    expect(shownFolders().terminalRoot(HOME_WINDOW)).toEqual({ kind: 'home', folder: HOME });
  });

  test('a local brain whose folder is not known yet, and a window showing neither a brain nor Home, have no terminal', () => {
    const folders = shownFolders();
    expect(folders.terminalRoot(STARTING_WINDOW)).toBeNull();
    expect(folders.terminalRoot(SIGNED_OUT_WINDOW)).toBeNull();
  });

  test('Home has no terminal where a terminal cannot run', () => {
    expect(shownFolders(false).terminalRoot(HOME_WINDOW)).toBeNull();
  });

  test('no window has a terminal where a terminal cannot run', () => {
    const folders = shownFolders(false);
    for (const window of [SYNCED_WINDOW, UNSYNCED_WINDOW, LOCAL_WINDOW]) {
      expect(folders.terminalRoot(window)).toBeNull();
    }
  });
});

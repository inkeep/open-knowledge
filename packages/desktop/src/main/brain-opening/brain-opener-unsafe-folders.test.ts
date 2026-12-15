import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StartBrainServerRequest } from '@inkeep/openknowledge-core/server';
import type { BrainOpenEvent } from '@inkeep/openknowledge-core/shell-bridge';
import { type FolderOwnerLookup, lookupFolderOwner } from '@inkeep/openknowledge-local-brain';
import { REJECTION_REASON_COPY, unsafeFolderLocation } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { BrainServerClient } from '../background/client/brain-server.ts';
import type { AccountStatus } from '../landing/account-relay.ts';
import type { ShellWindowId } from '../window-states/window-states.ts';
import { watchBackgroundRuns } from './background-runs.ts';
import { createBrainOpener } from './brain-opener.ts';
import { createOpenedServers } from './opened-servers.ts';
import { createStartWaits } from './start-waits.ts';

const WINDOW = 1 as ShellWindowId;
const LOCAL_BRAIN_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

const FOLDER_RULES_PLATFORM: NodeJS.Platform = process.platform === 'win32' ? 'win32' : 'darwin';

let root: string;
let home: string;
let volume: string;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-open-unsafe-folder-')));
  home = join(root, 'people', 'someone');
  volume = join(root, 'mounts', 'Installer');
  for (const dir of [
    join(home, 'notes'),
    volume,
    join(root, 'Applications', 'Notes.app'),
    join(root, '.Trash', 'Field notes'),
    join(home, '.ssh'),
  ])
    mkdirSync(dir, { recursive: true });
  writeFileSync(join(volume, 'Install OpenKnowledge.pkg'), 'installer');
  writeFileSync(join(home, 'notes', 'welcome.md'), '# Welcome\n');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function openerPicking(
  picked: string,
  owner: (asked: string) => FolderOwnerLookup = (asked) => ({ kind: 'untied', asked }),
  unsafeLocation: (folder: string) => ReturnType<typeof unsafeFolderLocation> = (folder) =>
    unsafeFolderLocation(folder, {
      homeDir: home,
      isVolumeRoot: (dir) => dir === volume,
      platform: FOLDER_RULES_PLATFORM,
    }),
  signedIn: AccountStatus = 'signed-out',
) {
  const started: StartBrainServerRequest[] = [];
  const events: BrainOpenEvent[] = [];
  const logged: object[] = [];
  const status = { status: () => 'running' as const, onStatus: () => () => undefined };
  const unused = async (): Promise<never> => {
    throw new Error('this test only starts brains');
  };
  const brainServers: Pick<BrainServerClient, 'start' | 'leave' | 'cancel' | 'locate'> = {
    start: async (request) => {
      started.push(request);
      return {
        kind: 'failed',
        failure: { kind: 'project-open-refused', message: 'stopped by the test' },
      };
    },
    leave: unused,
    cancel: unused,
    locate: unused,
  };
  const serverOptions = () => ({ terminalAuthAvailable: false });
  const opener = createBrainOpener({
    waits: createStartWaits({
      brainServers,
      runs: watchBackgroundRuns(status),
      serverOptions,
      afterOlderServer: async () => undefined,
    }),
    servers: createOpenedServers(),
    brainServers,
    serverOptions,
    sendEvent: (_window, event) => events.push(event),
    lookupFolderOwner: async (folder) =>
      existsSync(folder)
        ? owner(realpathSync(folder))
        : lookupFolderOwner(folder, { stateRoot: join(root, 'state') }),
    unsafeLocation,
    pickFolder: async () => picked,
    confirmReimport: async () => false,
    signedIn: async () => signedIn,
    prepareFolder: async () => {
      throw new Error('this test creates no brain');
    },
    furnishNewBrain: async () => undefined,
    revealFolder: () => false,
    forgetBrain: () => undefined,
    logger: {
      info: (fields: object) => logged.push(fields),
      warn: (fields: object) => logged.push(fields),
    },
  });
  return { opener, started, events, logged };
}

describe('Open Folder turns away a place that cannot be a brain before anything starts there', () => {
  const turnedAway = async (
    _label: string,
    folderOf: () => string,
    reason: keyof typeof REJECTION_REASON_COPY,
  ) => {
    const picked = folderOf();
    const before = readdirSync(picked);
    const { opener, started, events } = openerPicking(picked);

    const answer = await opener.openFolder(WINDOW, { waiterId: 'open-folder' });

    expect(answer).toEqual({
      kind: 'failed',
      failure: { kind: 'cannot-open', message: REJECTION_REASON_COPY[reason] },
    });
    expect(started).toEqual([]);
    expect(events).toEqual([]);
    expect(readdirSync(picked)).toEqual(before);
  };

  test.each([
    ['the home folder', () => home, 'home-directory'],
    ['a system folder', () => join(root, 'people'), 'system-directory'],
    ['the top of a mounted disk image', () => volume, 'volume-root'],
    ['a folder in the Trash', () => join(root, '.Trash', 'Field notes'), 'trash'],
    ['a folder of keys', () => join(home, '.ssh'), 'settings-folder'],
  ] as const)('%s', turnedAway);

  test
    .skipIf(process.platform === 'win32')
    .each([['an app', () => join(root, 'Applications', 'Notes.app'), 'app-bundle']] as const)(
    '%s',
    turnedAway,
  );

  test('a folder that disappears before its place is checked cannot be opened, and nothing starts', async () => {
    const vanishing = join(home, 'vanishing');
    mkdirSync(vanishing);
    const { opener, started, events } = openerPicking(
      vanishing,
      (asked) => {
        rmSync(asked, { recursive: true, force: true });
        return { kind: 'untied', asked };
      },
      (folder) => unsafeFolderLocation(folder, { homeDir: home, platform: FOLDER_RULES_PLATFORM }),
    );

    const answer = await opener.openFolder(WINDOW, { waiterId: 'open-folder' });

    expect(answer).toEqual({ kind: 'failed', failure: { kind: 'cannot-open', message: null } });
    expect(started).toEqual([]);
    expect(events).toEqual([]);
  });

  test('an ordinary folder waits for confirmation and starts with the chosen name', async () => {
    const notes = join(home, 'notes');
    const { opener, started, events } = openerPicking(notes);

    const pick = await opener.openFolder(WINDOW, { waiterId: 'browse' });
    expect(pick).toMatchObject({ kind: 'selected', folder: notes });
    expect(started).toEqual([]);
    if (pick.kind !== 'selected') throw new Error('Expected a selected folder');
    await opener.openFolder(WINDOW, {
      waiterId: 'open-folder',
      selection: { id: pick.id, initialName: 'Travel journal' },
    });

    expect(events[0]).toEqual({ kind: 'importing', waiterId: 'open-folder', folder: notes });
    expect(started.map((request) => request.target)).toEqual([
      { kind: 'folder', folder: notes, initialName: 'Travel journal' },
    ]);
  });

  test('a picked folder that is gone when Open folder is confirmed is answered as not found, and nothing starts', async () => {
    const notes = join(home, 'notes');
    const { opener, started, events, logged } = openerPicking(notes);
    const pick = await opener.openFolder(WINDOW, { waiterId: 'browse' });
    if (pick.kind !== 'selected') throw new Error('Expected a selected folder');
    rmSync(notes, { recursive: true, force: true });
    expect(existsSync(notes)).toBe(false);

    const answer = await opener.openFolder(WINDOW, {
      waiterId: 'open-folder',
      selection: { id: pick.id },
    });

    expect(answer).toEqual({
      kind: 'failed',
      failure: { kind: 'folder-not-found', folder: notes },
    });
    expect(started).toEqual([]);
    expect(events).toEqual([]);
    expect(logged).toContainEqual(
      expect.objectContaining({
        event: 'brain-opening.folder-gone',
        folder: notes,
        detail: expect.stringContaining('ENOENT'),
      }),
    );
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a picked folder that is still there but cannot be read when Open folder is confirmed is not answered as gone',
    async () => {
      const notes = join(home, 'notes');
      const { opener, started, events, logged } = openerPicking(notes);
      const pick = await opener.openFolder(WINDOW, { waiterId: 'browse' });
      if (pick.kind !== 'selected') throw new Error('Expected a selected folder');
      chmodSync(home, 0o000);
      try {
        const answer = await opener.openFolder(WINDOW, {
          waiterId: 'open-folder',
          selection: { id: pick.id },
        });

        expect(answer).toEqual({ kind: 'failed', failure: { kind: 'cannot-open', message: null } });
        expect(started).toEqual([]);
        expect(events).toEqual([]);
        expect(logged).toContainEqual(
          expect.objectContaining({
            event: 'brain-opening.folder-unreadable',
            folder: notes,
            detail: expect.stringContaining('EACCES'),
          }),
        );
      } finally {
        chmodSync(home, 0o700);
      }
    },
  );

  test('only the window that picked a folder can confirm that selection', async () => {
    const { opener, started } = openerPicking(join(home, 'notes'));
    const picked = await opener.openFolder(WINDOW, { waiterId: 'browse' });
    expect(picked.kind).toBe('selected');
    if (picked.kind !== 'selected') throw new Error('Expected a selected folder');
    const answer = await opener.openFolder(2 as ShellWindowId, {
      waiterId: 'confirm',
      selection: { id: picked.id },
    });
    expect(answer).toEqual({ kind: 'failed', failure: { kind: 'cannot-open', message: null } });
    expect(started).toEqual([]);
  });

  test('a brain that already lives at the top of a volume still opens', async () => {
    const { opener, started } = openerPicking(volume, (asked) => ({
      kind: 'local-brain',
      projectId: LOCAL_BRAIN_ID,
      folder: asked,
      asked,
    }));

    const answer = await opener.openFolder(WINDOW, { waiterId: 'open-folder' });

    expect(answer).toEqual({
      kind: 'brain',
      brain: { host: 'device', brainId: LOCAL_BRAIN_ID },
      enclosing: false,
    });
    await expect
      .poll(() => started.map((request) => request.target))
      .toEqual([{ kind: 'folder', folder: volume }]);
  });

  test('a synced folder whose account cannot be read opens its Cloud brain without a sign-in answer', async () => {
    const synced = join(home, 'synced');
    mkdirSync(synced);
    const { opener } = openerPicking(
      synced,
      (asked) => ({
        kind: 'cloud-folder',
        projectUrl: `https://cloud.example/projects/${LOCAL_BRAIN_ID}`,
        folder: asked,
        asked,
      }),
      undefined,
      'unknown',
    );

    await expect(opener.openFolder(WINDOW, { waiterId: 'open-folder' })).resolves.toEqual({
      kind: 'brain',
      brain: {
        host: 'cloud',
        server: 'https://cloud.example',
        brainId: LOCAL_BRAIN_ID,
      },
      enclosing: false,
    });
  });
});

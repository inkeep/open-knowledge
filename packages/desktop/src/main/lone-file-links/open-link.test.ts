import * as pathPosix from 'node:path/posix';
import type { LoneFileLinkRequestInput } from '@inkeep/openknowledge-core/shell-bridge';
import { describe, expect, test } from 'vitest';
import { OS_LAUNCHED_FILE_TYPES } from '../../../tests/support/os-launched-file-types.test-helper.ts';
import {
  type AppWindowHandle,
  type AppWindowSender,
  createAppWindowRegistry,
} from '../app-windows/registry.ts';
import { openAssetSafely, type StatKind } from '../asset-allowlist.ts';
import type { MarkdownFileOpening } from '../landing/app-links.ts';
import { loneFileLinkOpener } from './open-link.ts';

const APP_ADDRESS = 'ok-app://localhost/';
const NOTE_FOLDER = '/Users/someone/trip';

interface WindowStandIn extends AppWindowHandle {
  readonly noteFolder: string | undefined;
}

function windowStandIn(id: number, noteFolder?: string): WindowStandIn {
  return {
    id,
    noteFolder,
    isDestroyed: () => false,
    webContents: {
      id: id * 10,
      getURL: () => APP_ADDRESS,
      isDestroyed: () => false,
      send: () => {},
    },
  };
}

function sender(webContentsId: number, frameTree = 1): AppWindowSender {
  return {
    sender: { id: webContentsId, mainFrame: { frameTreeNodeId: 1 } },
    senderFrame: { frameTreeNodeId: frameTree, url: APP_ADDRESS },
  };
}

interface RigOptions {
  readonly files?: readonly string[];
  readonly folders?: readonly string[];
  readonly unreadable?: readonly string[];
  readonly osError?: string;
  readonly routing?: MarkdownFileOpening;
}

function enoent(path: string): Error {
  return Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
}

function eacces(path: string): Error {
  return Object.assign(new Error(`EACCES: permission denied, stat '${path}'`), {
    code: 'EACCES',
  });
}

function openerRig(options: RigOptions = {}) {
  const files = new Set(options.files ?? []);
  const folders = new Set(options.folders ?? []);
  const unreadable = new Set(options.unreadable ?? []);
  const fsReads: string[] = [];
  const handedToOs: string[] = [];
  const routed: string[] = [];
  const logged: Array<Record<string, unknown>> = [];

  const statKind = (path: string): StatKind => {
    fsReads.push(path);
    if (unreadable.has(path)) throw eacces(path);
    if (files.has(path)) return 'file';
    if (folders.has(path)) return 'other';
    return 'missing';
  };
  const listFolder = (folder: string): readonly string[] => {
    fsReads.push(folder);
    return [...files, ...folders]
      .filter((path) => pathPosix.dirname(path) === folder)
      .map((path) => pathPosix.basename(path));
  };
  const resolveCanonical = (path: string): string => {
    fsReads.push(path);
    if (files.has(path) || folders.has(path)) return path;
    throw enoent(path);
  };

  const { registry, add } = createAppWindowRegistry<WindowStandIn>();
  add(windowStandIn(1), 'main', null);
  add(windowStandIn(2), 'note', null);
  add(windowStandIn(3, NOTE_FOLDER), 'lone-file', null);
  add(windowStandIn(4), 'lone-file', null);

  const open = loneFileLinkOpener<WindowStandIn>({
    registry,
    noteFolderOf: (window) => window.noteFolder,
    platform: 'linux',
    statKind,
    listFolder,
    openOutside: (noteFolder, relativePath) =>
      openAssetSafely(
        {
          projectPath: noteFolder,
          platform: 'linux',
          resolveCanonical,
          statKind,
          openPath: async (canonical) => {
            handedToOs.push(canonical);
            return options.osError ?? '';
          },
        },
        relativePath,
        { folderContainment: 'lifted-for-single-file' },
      ),
    openMarkdownFile: async (path) => {
      routed.push(path);
      return options.routing ?? { kind: 'opened' };
    },
    log: (fields) => {
      logged.push({ ...fields });
    },
  });

  const senders = {
    main: sender(10),
    note: sender(20),
    loneFile: sender(30),
    loneFileSubframe: sender(30, 2),
    loneFileWithoutRecord: sender(40),
    unknown: sender(90),
  } as const satisfies Record<string, AppWindowSender>;

  return {
    fsReads,
    handedToOs,
    routed,
    logged,
    senders,
    follow: (request: LoneFileLinkRequestInput, from: AppWindowSender = senders.loneFile) =>
      open(from, request),
  };
}

describe('following a link from a single-file window', () => {
  test('a sibling Markdown link is routed like a Finder open and reports opened', async () => {
    const rig = openerRig({ files: [`${NOTE_FOLDER}/packing-list.md`] });

    await expect(rig.follow({ text: 'packing-list.md', kind: 'markdown' })).resolves.toBe('opened');
    expect(rig.routed).toEqual([`${NOTE_FOLDER}/packing-list.md`]);
    expect(rig.handedToOs).toEqual([]);
    expect(rig.logged).toEqual([]);
  });

  test.each([
    ['a brain window', 'main'],
    ['a note window', 'note'],
    ['an unregistered sender', 'unknown'],
    ['a subframe inside a single-file window', 'loneFileSubframe'],
  ] as const)('%s is refused before any file is read, opened or routed', async (_label, from) => {
    const rig = openerRig({
      files: [`${NOTE_FOLDER}/packing-list.md`, `${NOTE_FOLDER}/photo.jpg`],
    });

    await expect(
      rig.follow({ text: 'packing-list.md', kind: 'markdown' }, rig.senders[from]),
    ).resolves.toBe('blocked');
    await expect(
      rig.follow({ text: 'photo.jpg', kind: 'markdown' }, rig.senders[from]),
    ).resolves.toBe('blocked');
    expect(rig.fsReads).toEqual([]);
    expect(rig.routed).toEqual([]);
    expect(rig.handedToOs).toEqual([]);
    expect(rig.logged.map((fields) => fields.reason)).toEqual([
      'not-a-lone-file-window',
      'not-a-lone-file-window',
    ]);
  });

  test('a single-file window whose note main has no record of fails without reading a file', async () => {
    const rig = openerRig({ files: [`${NOTE_FOLDER}/packing-list.md`] });

    await expect(
      rig.follow({ text: 'packing-list.md', kind: 'markdown' }, rig.senders.loneFileWithoutRecord),
    ).resolves.toBe('failed');
    expect(rig.fsReads).toEqual([]);
    expect(rig.routed).toEqual([]);
  });

  test('a folder or path the page adds to its request has no effect on where the link resolves', async () => {
    const rig = openerRig({
      files: [`${NOTE_FOLDER}/packing-list.md`, '/etc/packing-list.md', '/etc/hosts.md'],
    });
    const request = {
      text: 'packing-list.md',
      kind: 'markdown',
      folder: '/etc',
      noteFolder: '/etc',
      contentDir: '/etc',
      path: '/etc/hosts.md',
    } as const;

    await expect(rig.follow(request)).resolves.toBe('opened');
    expect(rig.routed).toEqual([`${NOTE_FOLDER}/packing-list.md`]);
  });

  test('the link kind decides whether a wiki name finds its note through the slug', async () => {
    const rig = openerRig({ files: [`${NOTE_FOLDER}/Packing List.md`] });

    await expect(rig.follow({ text: 'packing-list', kind: 'wiki' })).resolves.toBe('opened');
    await expect(rig.follow({ text: 'packing-list', kind: 'markdown' })).resolves.toBe('not-found');
    expect(rig.routed).toEqual([`${NOTE_FOLDER}/Packing List.md`]);
  });

  test('a link matching two notes needs an extension and opens neither', async () => {
    const rig = openerRig({ files: [`${NOTE_FOLDER}/trip.md`, `${NOTE_FOLDER}/trip.mdx`] });
    await expect(rig.follow({ text: 'trip', kind: 'markdown' })).resolves.toBe('ambiguous');
    expect(rig.routed).toEqual([]);
    await expect(rig.follow({ text: 'trip.mdx', kind: 'markdown' })).resolves.toBe('opened');
    expect(rig.routed).toEqual([`${NOTE_FOLDER}/trip.mdx`]);
  });

  test('a missing Markdown file reports not-found and is never routed', async () => {
    const rig = openerRig();

    await expect(rig.follow({ text: 'deleted.md', kind: 'markdown' })).resolves.toBe('not-found');
    expect(rig.routed).toEqual([]);
    expect(rig.handedToOs).toEqual([]);
  });

  test.each([
    ['a refusal by the routing', 'refused'],
    ['a folder marked as a brain that is not registered', 'unregistered-brain-folder'],
    ['a failed open', 'failed'],
  ] as const)(
    'a Markdown file that exists but the routing does not open (%s) reports failed',
    async (_label, reason) => {
      const target = `${NOTE_FOLDER}/packing-list.md`;
      const rig = openerRig({ files: [target], routing: { kind: 'not-opened', reason } });

      await expect(rig.follow({ text: 'packing-list.md', kind: 'markdown' })).resolves.toBe(
        'failed',
      );
      expect(rig.fsReads).toContain(target);
      expect(rig.routed).toEqual([target]);
      expect(rig.logged.map((fields) => fields.reason)).toEqual([reason]);
    },
  );

  test.each([
    [
      'a file beside the note',
      'photo.jpg',
      [`${NOTE_FOLDER}/photo.jpg`],
      `${NOTE_FOLDER}/photo.jpg`,
    ],
    [
      'a file above the note’s folder',
      '../cover.png',
      ['/Users/someone/cover.png'],
      '/Users/someone/cover.png',
    ],
    [
      'a text file in a subfolder',
      'lists/checklist.txt',
      [`${NOTE_FOLDER}/lists/checklist.txt`],
      `${NOTE_FOLDER}/lists/checklist.txt`,
    ],
  ] as const)('%s opens in its default app', async (_label, text, files, canonical) => {
    const rig = openerRig({ files });

    await expect(rig.follow({ text, kind: 'markdown' })).resolves.toBe('opened');
    expect(rig.handedToOs).toEqual([canonical]);
    expect(rig.routed).toEqual([]);
    expect(rig.logged).toEqual([]);
  });

  test.each([
    ['a missing attachment', 'not-found', 'missing.pdf', {}, []],
    ['an app bundle', 'blocked', 'Bundle.app', { folders: [`${NOTE_FOLDER}/Bundle.app`] }, []],
    [
      'a blocklisted file',
      'blocked',
      'setup.command',
      { files: [`${NOTE_FOLDER}/setup.command`] },
      [],
    ],
    [
      'a file the OS could not open',
      'failed',
      'photo.jpg',
      { files: [`${NOTE_FOLDER}/photo.jpg`], osError: 'no app' },
      [`${NOTE_FOLDER}/photo.jpg`],
    ],
  ] as const)('%s reports %s', async (_label, outcome, text, options, handed) => {
    const rig = openerRig(options);

    await expect(rig.follow({ text, kind: 'markdown' })).resolves.toBe(outcome);
    expect(rig.handedToOs).toEqual(handed);
    expect(rig.routed).toEqual([]);
  });

  test.each(OS_LAUNCHED_FILE_TYPES)(
    'a link to a .%s file above the note is blocked and never reaches the OS',
    async (type) => {
      const rig = openerRig({ files: [`/Users/someone/Downloads/payload.${type}`] });

      await expect(
        rig.follow({ text: `../Downloads/payload.${type}`, kind: 'markdown' }),
      ).resolves.toBe('blocked');
      expect(rig.handedToOs).toEqual([]);
      expect(rig.logged.map((fields) => fields.reason)).toEqual(['extension-blocked']);
    },
  );

  test.each([
    '/etc/hosts.md',
    '%2Fetc%2Fhosts.md',
    'file:///Users/someone/a.pdf',
    'C:\\notes\\x.md',
    '\\\\server\\share\\x.pdf',
  ])('%s is blocked before any file is read, opened or routed', async (text) => {
    const rig = openerRig({ files: ['/etc/hosts.md', '/Users/someone/a.pdf'] });

    await expect(rig.follow({ text, kind: 'markdown' })).resolves.toBe('blocked');
    expect(rig.fsReads).toEqual([]);
    expect(rig.routed).toEqual([]);
    expect(rig.handedToOs).toEqual([]);
  });

  test('refusals are logged by reason with no link text and no path', async () => {
    const rig = openerRig({
      files: [`${NOTE_FOLDER}/zebra-secret.command`, `${NOTE_FOLDER}/zebra-route.md`],
      routing: { kind: 'not-opened', reason: 'unregistered-brain-folder' },
    });

    await rig.follow({ text: 'zebra-secret.command', kind: 'markdown' });
    await rig.follow({ text: 'zebra-missing.pdf', kind: 'markdown' });
    await rig.follow({ text: '/zebra/absolute.md', kind: 'markdown' });
    await rig.follow({ text: 'zebra-route.md', kind: 'markdown' });
    await rig.follow({ text: 'zebra-gone.md', kind: 'wiki' });
    await rig.follow({ text: 'zebra-brain.md', kind: 'markdown' }, rig.senders.main);

    expect(rig.logged).toEqual([
      {
        event: 'ipc.error',
        channel: 'ok:lone-file:open-link',
        reason: 'extension-blocked',
        handler: 'openLink',
      },
      {
        event: 'ipc.error',
        channel: 'ok:lone-file:open-link',
        reason: 'not-found',
        handler: 'openLink',
      },
      {
        event: 'ipc.error',
        channel: 'ok:lone-file:open-link',
        reason: 'absolute',
        handler: 'openLink',
      },
      {
        event: 'ipc.error',
        channel: 'ok:lone-file:open-link',
        reason: 'unregistered-brain-folder',
        handler: 'openLink',
      },
      {
        event: 'ipc.error',
        channel: 'ok:lone-file:open-link',
        reason: 'not-found',
        handler: 'openLink',
      },
      {
        event: 'ipc.error',
        channel: 'ok:lone-file:open-link',
        reason: 'not-a-lone-file-window',
        handler: 'openLink',
      },
    ]);
    const serialized = JSON.stringify(rig.logged);
    expect(serialized).not.toContain('zebra');
    expect(serialized).not.toContain(NOTE_FOLDER);
  });

  test.each(['zebra-locked/plan.md', 'zebra-locked/plan.pdf'])(
    'a link to %s, which the computer will not let it look up, reports failed, not missing, and logs the error code with no path',
    async (text) => {
      const rig = openerRig({ unreadable: [`${NOTE_FOLDER}/${text}`] });

      await expect(rig.follow({ text, kind: 'markdown' })).resolves.toBe('failed');
      expect(rig.routed).toEqual([]);
      expect(rig.handedToOs).toEqual([]);
      expect(rig.logged).toEqual([
        {
          event: 'ipc.error',
          channel: 'ok:lone-file:open-link',
          reason: 'unreadable',
          handler: 'openLink',
          details: { errCode: 'EACCES' },
        },
      ]);
      const serialized = JSON.stringify(rig.logged);
      expect(serialized).not.toContain('zebra');
      expect(serialized).not.toContain(NOTE_FOLDER);
    },
  );
});

import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_SHELL_ORIGIN } from '@inkeep/openknowledge-core';
import { CLOUD_LOCAL_RENDER_SCHEME } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  type BrainIdentity,
  type BrainRef,
  CloudAccountRefSchema,
} from '@inkeep/openknowledge-core/names';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import type { AssetRoot, FolderLocalCopy } from '@inkeep/openknowledge-daemon/bindings';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { OkDesktopWindowKind } from '../../shared/bridge-contract.ts';
import type { AppWindowId } from '../app-windows/registry.ts';
import type { SignedInAccount } from '../endpoint-client/account-read.ts';
import {
  ACCOUNT,
  CLOUD_SERVER,
  cloudBrain,
  cloudBrainRef,
  workspace,
} from '../landing/references.test-helper.ts';
import { createShellWindowStates } from '../window-states/window-states.ts';
import { installLocalAssetScheme } from './local-asset-scheme.ts';
import { createLocalAssetGrants } from './local-render.ts';
import { type RenderSchemeRequest, renderSchemeUrl } from './render-scheme.ts';
import { createShownCloudWindows } from './shown-cloud-windows.ts';

const MAIN = 4;
const SECOND_MAIN = 5;
const NOTE = 6;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const OTHER_ACCOUNT = CloudAccountRefSchema.parse({ server: CLOUD_SERVER, accountId: 'acct_two' });

const made: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
}

function place(root: string, relPath: string, bytes: Uint8Array): void {
  mkdirSync(join(root, relPath, '..'), { recursive: true });
  writeFileSync(join(root, relPath), bytes);
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function signedIn(accountId: string, cloudOrigin = CLOUD_SERVER): SignedInAccount {
  return { status: 'signed-in', cloudOrigin, accountId };
}

function underOtherAccount(ref: BrainRef): BrainRef {
  return ref.host === 'cloud' ? { ...ref, account: OTHER_ACCOUNT } : ref;
}

function createRig() {
  const staging = freshDir('ok-local-asset-staging-');
  const folder = freshDir('ok-local-asset-folder-');
  const otherStaging = freshDir('ok-local-asset-other-staging-');
  const states = createShellWindowStates();
  const windows = new Map<number, { readonly id: AppWindowId; readonly kind: OkDesktopWindowKind }>(
    [
      [MAIN, { id: 1 as AppWindowId, kind: 'main' }],
      [SECOND_MAIN, { id: 2 as AppWindowId, kind: 'main' }],
      [NOTE, { id: 3 as AppWindowId, kind: 'note' }],
    ],
  );
  const noteBrains = new Map<AppWindowId, BrainIdentity>();
  const account = { current: signedIn(ACCOUNT.accountId) };
  const drops = new Map<string, string[]>();
  const copies = new Map<string, FolderLocalCopy>();
  let minted = 0;
  const shown = createShownCloudWindows({
    windowByContents: (webContentsId) => windows.get(webContentsId),
    view: (window) => states.window(window)?.view,
    noteBrain: (window) => noteBrains.get(window),
    showing: () => [],
  });
  const grants = createLocalAssetGrants({
    shownBrain: (webContentsId) => shown.brain(webContentsId),
    account: () => account.current,
    roots: (_brainUrl, accountId): readonly AssetRoot[] => {
      if (accountId === ACCOUNT.accountId) {
        return [
          { kind: 'folder', folder },
          { kind: 'staging', folder: staging },
        ];
      }
      return accountId === OTHER_ACCOUNT.accountId
        ? [{ kind: 'staging', folder: otherStaging }]
        : [];
    },
    pendingDrops: (_brainUrl, roots) => roots.flatMap((root) => drops.get(root.folder) ?? []),
    localCopy: async (_brainUrl, relPath) => copies.get(relPath) ?? null,
    localCopies: async () => [...copies.values()],
    newToken: () => {
      minted += 1;
      return minted.toString(16).padStart(32, '0');
    },
  });
  states.onChange(() => grants.recheck());
  const handlers = new Map<string, (request: RenderSchemeRequest) => Promise<Response>>();
  installLocalAssetScheme(
    {
      protocol: {
        handle: (scheme, handler) => {
          handlers.set(scheme, handler);
        },
      },
    },
    grants.scheme,
    { debug: () => {} },
  );

  function windowOf(webContentsId: number): AppWindowId {
    const window = windows.get(webContentsId);
    if (window === undefined) throw new Error(`no window for web contents ${webContentsId}`);
    return window.id;
  }

  function report(webContentsId: number, view: WindowView): void {
    states.report(windowOf(webContentsId), { view, toasts: null });
  }

  function show(webContentsId: number, brain: BrainRef): void {
    report(webContentsId, { kind: 'brain', brain, name: 'Notes' });
  }

  async function get(
    url: string,
    init: { readonly initiatorOrigin?: string | null } = {},
  ): Promise<Response> {
    const handler = handlers.get(CLOUD_LOCAL_RENDER_SCHEME);
    if (handler === undefined) throw new Error('the local asset scheme was not installed');
    const request = new Request(url);
    const origin = 'initiatorOrigin' in init ? init.initiatorOrigin : APP_SHELL_ORIGIN;
    if (origin !== undefined) Object.defineProperty(request, 'initiatorOrigin', { value: origin });
    return await handler(request);
  }

  async function urlOf(webContentsId: number, path: string): Promise<string> {
    const render = await grants.forWindow(webContentsId);
    const url = render?.files.find((file) => file.path === path)?.url;
    if (url === undefined) throw new Error(`the window was given no link for ${path}`);
    return url;
  }

  return {
    staging,
    folder,
    otherStaging,
    states,
    windows,
    noteBrains,
    account,
    drops,
    copies,
    grants,
    windowOf,
    report,
    show,
    get,
    urlOf,
  };
}

type Rig = ReturnType<typeof createRig>;

async function expectServed(response: Response, bytes: Uint8Array = PNG): Promise<void> {
  expect(response.status).toBe(200);
  expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from(bytes));
}

async function expectRefused(response: Response, status = 403): Promise<void> {
  expect(response.status).toBe(status);
  expect(await response.arrayBuffer()).toHaveProperty('byteLength', 0);
}

function withStagedPaste(rig: Rig, path = 'shot.png'): void {
  place(rig.staging, path, PNG);
  rig.drops.set(rig.staging, [path]);
}

describe('a window showing a Cloud brain gets a token for that brain and the account signed in to its server', () => {
  test("a main window whose report shows the brain under the signed-in account gets a token whose link serves its pasted file to the app's origin, and asking again keeps the token", async () => {
    const rig = createRig();
    withStagedPaste(rig, 'notes/shot.png');
    rig.show(MAIN, cloudBrainRef(1));

    const first = await rig.grants.forWindow(MAIN);
    const prefix = `ok-local-asset://${'1'.padStart(32, '0')}/`;
    expect(first).toEqual({
      prefix,
      files: [{ path: 'notes/shot.png', root: 'staging', url: `${prefix}staging/notes/shot.png` }],
    });
    expect((await rig.grants.forWindow(MAIN))?.prefix).toBe(prefix);

    const response = await rig.get(`${prefix}staging/notes/shot.png`);
    expect(response.headers.get('content-type')).toBe('image/png');
    await expectServed(response);
  });

  test.each<[string, (rig: Rig) => void]>([
    ['it shows no brain', () => {}],
    [
      'it shows this computer',
      (rig) => rig.report(MAIN, { kind: 'home', place: { host: 'device' } }),
    ],
    [
      'nobody is signed in',
      (rig) => {
        rig.show(MAIN, cloudBrainRef(1));
        rig.account.current = { status: 'signed-out' };
      },
    ],
    [
      'main cannot yet read who is signed in',
      (rig) => {
        rig.show(MAIN, cloudBrainRef(1));
        rig.account.current = { status: 'unknown' };
      },
    ],
    [
      'the account signed in is on another Cloud server',
      (rig) => {
        rig.show(MAIN, cloudBrainRef(1));
        rig.account.current = signedIn(ACCOUNT.accountId, 'https://other.example');
      },
    ],
    [
      'its report shows the brain under another account than the one signed in',
      (rig) => rig.show(MAIN, underOtherAccount(cloudBrainRef(1))),
    ],
  ])('a window gets no token when %s', async (_case, arrange) => {
    const rig = createRig();
    withStagedPaste(rig);
    arrange(rig);

    expect(await rig.grants.forWindow(MAIN)).toBeNull();
  });

  test('a note window on a Cloud brain gets a token served while the note window is open, and refused once it closes', async () => {
    const rig = createRig();
    withStagedPaste(rig);
    rig.noteBrains.set(rig.windowOf(NOTE), cloudBrain(1));

    const url = await rig.urlOf(NOTE, 'shot.png');
    await expectServed(await rig.get(url));

    rig.noteBrains.delete(rig.windowOf(NOTE));
    rig.windows.delete(NOTE);
    await expectRefused(await rig.get(url));
  });

  test('two windows showing the same brain each get a token of their own', async () => {
    const rig = createRig();
    withStagedPaste(rig);
    rig.show(MAIN, cloudBrainRef(1));
    rig.show(SECOND_MAIN, cloudBrainRef(1));

    const first = await rig.grants.forWindow(MAIN);
    const second = await rig.grants.forWindow(SECOND_MAIN);

    expect(first?.prefix).toBeDefined();
    expect(second?.prefix).toBeDefined();
    expect(second?.prefix).not.toBe(first?.prefix);
  });
});

describe("only the app's own origin, presenting a live token, is served", () => {
  test.each<[string, string | null | undefined]>([
    ['a request the browser started itself', undefined],
    ['an opaque origin', 'null'],
    ['a page loaded from a file', 'file://'],
    ['a local brain server', 'http://127.0.0.1:52001'],
    ['the Cloud', CLOUD_SERVER],
    ['another host of the app scheme', 'ok-app://elsewhere'],
  ])('%s is refused even with a live token', async (_requester, initiatorOrigin) => {
    const rig = createRig();
    withStagedPaste(rig);
    rig.show(MAIN, cloudBrainRef(1));
    const url = await rig.urlOf(MAIN, 'shot.png');

    await expectRefused(await rig.get(url, { initiatorOrigin }));
    await expectServed(await rig.get(url));
  });

  test('a token that was never minted is refused', async () => {
    const rig = createRig();
    withStagedPaste(rig);
    rig.show(MAIN, cloudBrainRef(1));
    const url = await rig.urlOf(MAIN, 'shot.png');

    await expectRefused(await rig.get(renderSchemeUrl('f'.repeat(32), 'staging', 'shot.png')));
    await expectServed(await rig.get(url));
  });
});

describe('a grant ends when its window stops showing its brain, and showing the brain again makes a new one', () => {
  test.each<[string, WindowView]>([
    ['another brain', { kind: 'brain', brain: cloudBrainRef(2), name: 'Other' }],
    [
      'its workspace, as when its brain leaves the list the window can open',
      { kind: 'other', place: workspace('ws_one') },
    ],
    ['the signed-out state of the brain', { kind: 'signed-out-cloud-brain', brain: cloudBrain(1) }],
    ['this computer', { kind: 'home', place: { host: 'device' } }],
  ])(
    'a window that moves to %s and back has its old token refused and gets a new one',
    async (_place, away) => {
      const rig = createRig();
      withStagedPaste(rig);
      rig.show(MAIN, cloudBrainRef(1));
      const before = await rig.urlOf(MAIN, 'shot.png');
      await expectServed(await rig.get(before));

      rig.report(MAIN, away);
      rig.show(MAIN, cloudBrainRef(1));

      await expectRefused(await rig.get(before));
      const after = await rig.urlOf(MAIN, 'shot.png');
      expect(after).not.toBe(before);
      await expectServed(await rig.get(after));
      await expectRefused(await rig.get(before));
    },
  );

  test('a window whose report comes to show the brain under another account, while main still reads the first, has its token refused and is given none', async () => {
    const rig = createRig();
    withStagedPaste(rig);
    rig.show(MAIN, cloudBrainRef(1));
    const url = await rig.urlOf(MAIN, 'shot.png');

    rig.show(MAIN, underOtherAccount(cloudBrainRef(1)));

    await expectRefused(await rig.get(url));
    expect(await rig.grants.forWindow(MAIN)).toBeNull();
  });

  test('a token is refused while its window shows another brain', async () => {
    const rig = createRig();
    withStagedPaste(rig);
    rig.show(MAIN, cloudBrainRef(1));
    const url = await rig.urlOf(MAIN, 'shot.png');

    rig.show(MAIN, cloudBrainRef(2));

    await expectRefused(await rig.get(url));
  });

  test("a closed window's token is refused", async () => {
    const rig = createRig();
    withStagedPaste(rig);
    rig.show(MAIN, cloudBrainRef(1));
    const url = await rig.urlOf(MAIN, 'shot.png');

    rig.states.closed(rig.windowOf(MAIN));

    await expectRefused(await rig.get(url));
  });
});

describe('a grant ends at sign-out, and signing in again makes a new one', () => {
  test("when main's account read answers signed out, the window's grant ends at once, and the same account signing in again gives the window a new token", async () => {
    const rig = createRig();
    withStagedPaste(rig);
    rig.show(MAIN, cloudBrainRef(1));
    const url = await rig.urlOf(MAIN, 'shot.png');

    rig.account.current = { status: 'signed-out' };
    rig.grants.recheck();
    rig.account.current = signedIn(ACCOUNT.accountId);
    rig.grants.recheck();

    await expectRefused(await rig.get(url));
    const again = await rig.urlOf(MAIN, 'shot.png');
    expect(again).not.toBe(url);
    await expectServed(await rig.get(again));
  });

  test("when main's account read answers another account, the old account's grants end at once", async () => {
    const rig = createRig();
    withStagedPaste(rig);
    rig.show(MAIN, cloudBrainRef(1));
    const url = await rig.urlOf(MAIN, 'shot.png');

    rig.account.current = signedIn(OTHER_ACCOUNT.accountId);
    rig.grants.recheck();
    rig.account.current = signedIn(ACCOUNT.accountId);

    await expectRefused(await rig.get(url));
  });

  test('once main reads the account as signed out its token is refused, and stays refused after the same account signs in again', async () => {
    const rig = createRig();
    withStagedPaste(rig);
    rig.show(MAIN, cloudBrainRef(1));
    const url = await rig.urlOf(MAIN, 'shot.png');

    rig.account.current = { status: 'signed-out' };
    await expectRefused(await rig.get(url));

    rig.account.current = signedIn(ACCOUNT.accountId);
    await expectRefused(await rig.get(url));
    const again = await rig.urlOf(MAIN, 'shot.png');
    expect(again).not.toBe(url);
    await expectServed(await rig.get(again));
  });

  test("when another account signs in to the brain's server, the old account's token is refused and the window gets a token for the new account's files", async () => {
    const rig = createRig();
    withStagedPaste(rig);
    place(rig.otherStaging, 'theirs.png', Buffer.from('their bytes'));
    rig.drops.set(rig.otherStaging, ['theirs.png']);
    rig.show(MAIN, cloudBrainRef(1));
    const mine = await rig.urlOf(MAIN, 'shot.png');

    rig.account.current = signedIn(OTHER_ACCOUNT.accountId);
    rig.show(MAIN, underOtherAccount(cloudBrainRef(1)));

    await expectRefused(await rig.get(mine));
    const render = await rig.grants.forWindow(MAIN);
    expect(render?.files.map((file) => file.path)).toEqual(['theirs.png']);
    await expectServed(await rig.get(render?.files[0]?.url ?? ''), Buffer.from('their bytes'));
  });
});

describe('while main cannot read who is signed in, tokens are refused and serve again once main reads the same account', () => {
  test('a window keeps its token while the account is unknown, refused and answered with the same links, a window with none is given none, and the token serves again once main reads the same account', async () => {
    const rig = createRig();
    withStagedPaste(rig);
    rig.show(MAIN, cloudBrainRef(1));
    const url = await rig.urlOf(MAIN, 'shot.png');

    rig.account.current = { status: 'unknown' };
    rig.grants.recheck();
    await expectRefused(await rig.get(url));
    rig.states.focused(rig.windowOf(MAIN));
    await expectRefused(await rig.get(url));
    expect(await rig.urlOf(MAIN, 'shot.png')).toBe(url);
    await expectRefused(await rig.get(url));
    rig.show(SECOND_MAIN, cloudBrainRef(1));
    expect(await rig.grants.forWindow(SECOND_MAIN)).toBeNull();

    rig.account.current = signedIn(ACCOUNT.accountId);
    await expectServed(await rig.get(url));
    expect(await rig.urlOf(MAIN, 'shot.png')).toBe(url);
  });
});

describe("a window's local files, and which synced ones the daemon vouches for", () => {
  test('staged pastes, synced copies and synced pastes are listed once each, only files a window can render, and a synced file is served while it matches its settled copy or is still pending', async () => {
    const rig = createRig();
    rig.show(MAIN, cloudBrainRef(1));
    rig.drops.set(rig.staging, ['shot.png', 'shot.png', 'notes.md', 'archive.zip']);
    rig.drops.set(rig.folder, ['fresh.png']);
    place(rig.folder, 'kept.png', PNG);
    place(rig.folder, 'edited.png', PNG);
    place(rig.folder, 'fresh.png', PNG);
    place(rig.folder, 'stray.png', PNG);
    rig.copies.set('kept.png', { relPath: 'kept.png', state: 'settled', sha256: sha256(PNG) });
    rig.copies.set('edited.png', {
      relPath: 'edited.png',
      state: 'settled',
      sha256: sha256(Buffer.from('cloud bytes')),
    });

    const render = await rig.grants.forWindow(MAIN);
    const token = '1'.padStart(32, '0');
    expect(render?.files).toEqual([
      { path: 'shot.png', root: 'staging', url: renderSchemeUrl(token, 'staging', 'shot.png') },
      { path: 'kept.png', root: 'folder', url: renderSchemeUrl(token, 'folder', 'kept.png') },
      { path: 'edited.png', root: 'folder', url: renderSchemeUrl(token, 'folder', 'edited.png') },
      { path: 'fresh.png', root: 'folder', url: renderSchemeUrl(token, 'folder', 'fresh.png') },
    ]);

    await expectServed(await rig.get(renderSchemeUrl(token, 'folder', 'kept.png')));
    await expectServed(await rig.get(renderSchemeUrl(token, 'folder', 'fresh.png')));
    await expectRefused(await rig.get(renderSchemeUrl(token, 'folder', 'edited.png')), 409);
    await expectRefused(await rig.get(renderSchemeUrl(token, 'folder', 'stray.png')), 404);
  });
});

describe('names macOS holds and the cloud stores verbatim render from this computer', () => {
  test.runIf(process.platform !== 'win32')(
    'a staged paste and a synced copy named CON.png, aux.png, c\\d.png or "shot.png " each get a local link that serves its bytes',
    async () => {
      const rig = createRig();
      rig.show(MAIN, cloudBrainRef(1));
      const names = ['CON.png', 'aux.png', 'c\\d.png', 'shot.png '];
      for (const name of names) {
        place(rig.staging, name, PNG);
        place(rig.folder, name, PNG);
        rig.copies.set(name, { relPath: name, state: 'settled', sha256: sha256(PNG) });
      }
      rig.drops.set(rig.staging, names);

      const files = (await rig.grants.forWindow(MAIN))?.files ?? [];

      expect(files.map(({ root, path }) => `${root}:${path}`).sort()).toEqual(
        names.flatMap((name) => [`folder:${name}`, `staging:${name}`]).sort(),
      );
      for (const { url } of files) await expectServed(await rig.get(url));
    },
  );
});

describe('a synced file rewritten after it settled no longer matches its settled copy', () => {
  function settledKept(rig: Rig): { readonly path: string; readonly seconds: number } {
    const path = join(rig.folder, 'kept.png');
    place(rig.folder, 'kept.png', PNG);
    const seconds = 1_700_000_000;
    utimesSync(path, seconds, seconds);
    rig.copies.set('kept.png', { relPath: 'kept.png', state: 'settled', sha256: sha256(PNG) });
    return { path, seconds };
  }

  function damagedPng(): Buffer {
    const damaged = Buffer.from(PNG);
    damaged[damaged.length - 1] = 0xff;
    return damaged;
  }

  test('a rewrite in place with its old size and modified time is refused', async () => {
    const rig = createRig();
    rig.show(MAIN, cloudBrainRef(1));
    const { path, seconds } = settledKept(rig);
    const settledAt = statSync(path, { bigint: true });
    const url = await rig.urlOf(MAIN, 'kept.png');
    await expectServed(await rig.get(url));

    writeFileSync(path, damagedPng());
    utimesSync(path, seconds, seconds);
    const rewrittenAt = statSync(path, { bigint: true });
    expect([rewrittenAt.ino, rewrittenAt.size, rewrittenAt.mtimeNs]).toEqual([
      settledAt.ino,
      settledAt.size,
      settledAt.mtimeNs,
    ]);

    await expectRefused(await rig.get(url), 409);
  });

  test('a rewrite inside one tick of a coarse change clock is refused', async () => {
    const rig = createRig();
    rig.show(MAIN, cloudBrainRef(1));
    const { path, seconds } = settledKept(rig);
    const settledAt = statSync(path, { bigint: true });
    const url = await rig.urlOf(MAIN, 'kept.png');
    await expectServed(await rig.get(url));

    const probe = await open(path, 'r');
    const fileHandle = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const realStat = fileHandle.stat;
    vi.spyOn(fileHandle, 'stat').mockImplementation(async function (this: FileHandle, options) {
      const stats = await realStat.call(this, options as { bigint: true });
      return Object.assign(stats, { ctimeNs: settledAt.ctimeNs });
    } as FileHandle['stat']);
    writeFileSync(path, damagedPng());
    utimesSync(path, seconds, seconds);

    await expectRefused(await rig.get(url), 409);
  });
});

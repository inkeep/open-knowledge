import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import type { DaemonEvent, UploadNowHandoff } from '@inkeep/openknowledge-daemon';
import {
  type CloudFolderBinding,
  createRemoteFolderBindingManager,
  type FolderBindingManagerDeps,
  RELAYED_FOLDER_METHODS,
  type SetupFolderHostDeps,
  type SyncedItem,
  setupFolderHost,
} from '@inkeep/openknowledge-daemon/bindings';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  answerCommand,
  authState,
  bindAndSettle,
  CURRENT_HOST_RELAYS,
  drainCheckSent,
  type Harness,
  type HostRelays,
  lastCommand,
  makeHarness,
  PRINCIPAL_A,
  requestThroughHost,
  STAGED_A,
  SYNCED_FOLDER,
  startedHost,
  URL_A,
  URL_SYNCED,
} from '../../../../daemon/src/bindings/folder-bindings-harness.test-helper.ts';
import { createBrainFolders, createShownBrainFolders } from '../brain-folder.ts';
import type { ShellWindowId } from '../window-states/window-states.ts';
import { pendingDrops } from './asset-drops.test-helper.ts';
import { createAssetFileActions } from './asset-file-actions.ts';
import { createAssetLinkLeases } from './asset-link-leases.ts';
import { createAssetPublisher } from './asset-publish.ts';
import { createAssetStatusRelay } from './asset-status-relay.ts';
import { createAssetWriter, uploadNowHandoff } from './asset-write.ts';
import { createSyncedItemResolver } from './synced-item-resolver.ts';

const CLOUD_WINDOW_ID = 7;
const HOME_FOLDER = '/Users/someone';

function resolverOverRelay(h: Harness, saved: readonly CloudFolderBinding[], relays: HostRelays) {
  const relayed: unknown[] = [];
  const remote = createRemoteFolderBindingManager({
    request: requestThroughHost(h, relays, relayed),
    roots: {
      loadBindings: () => saved,
      currentPrincipal: () => PRINCIPAL_A,
      stagingRoots: h.deps.stagingRoots,
      realpath: (folder) => folder,
      logger: { error: () => {} },
    },
    subscribe: () => () => {},
  });
  const resolver = createSyncedItemResolver({
    windows: {
      cloudWindowSpec: (id) =>
        id === CLOUD_WINDOW_ID
          ? {
              origin: 'https://cloud.example',
              projectId: '11111111-1111-4111-8111-111111111111',
              projectUrl: URL_A,
              issuer: 'https://cloud.example',
              projectName: 'My Project',
            }
          : null,
    },
    folderBindings: remote,
    backgroundHost: {
      status: () => 'running',
      onStatus: () => () => {},
    },
    logger: { info: () => {}, warn: () => {} },
  });
  onTestFinished(() => resolver.dispose());
  return { remote, resolver, relayed };
}

function realFolderHost(coordinator: object): ReturnType<FolderBindingManagerDeps['forkHost']> {
  let toMain: ((message: unknown) => void) | null = null;
  let toHost: ((event: { data: unknown }) => void) | null = null;
  setupFolderHost({
    parentPort: {
      on: (_event, handler) => {
        toHost = handler;
      },
      postMessage: (message) => toMain?.(message),
    },
    importDaemon: async () =>
      ({
        createAuthenticatedTransport: () => ({}),
        DaemonAuthenticationError: Error,
        FolderSyncIdentitySlot: class {},
        SyncCoordinator: { start: async () => coordinator },
        initDaemonTelemetry: () => {},
        shutdownDaemonTelemetry: async () => {},
      }) as unknown as Awaited<ReturnType<SetupFolderHostDeps['importDaemon']>>,
    exit: () => {},
    parentPid: process.pid,
    killProbe: () => {},
    onSignal: () => {},
    setInterval: () => ({ clear: () => {} }),
  });
  return {
    postMessage: (message) => toHost?.({ data: message }),
    on: (event: 'message' | 'exit', cb: (arg: never) => void) => {
      if (event === 'message') toMain = cb as (message: unknown) => void;
    },
    kill: () => true,
  };
}

describe('folder commands', () => {
  test('main resolves a synced item through the relayed query, and once the binding is gone answers not bound though its saved copy still lists the folder', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    const saved = [...h.bindings];
    const { remote, resolver } = resolverOverRelay(h, saved, CURRENT_HOST_RELAYS);
    const item: SyncedItem = { kind: 'document', documentPath: 'notes' };

    const located = resolver.resolve(CLOUD_WINDOW_ID, item);
    await vi.waitFor(() =>
      expect(lastCommand(host).command).toEqual({
        kind: 'synced-location',
        item,
      }),
    );
    host.send({
      type: 'command-result',
      id: lastCommand(host).id,
      ok: true,
      result: { kind: 'located', relPath: 'Notes.md', entry: 'file' },
    });
    await expect(located).resolves.toEqual({
      kind: 'synced',
      folder: '/Users/me/Documents/Notes',
      relPath: 'Notes.md',
      entry: 'file',
    });

    await h.manager.unbind(URL_A);
    expect(remote.assetRoots(URL_A)).toContainEqual({
      kind: 'folder',
      folder: '/Users/me/Documents/Notes',
    });
    await expect(resolver.resolve(CLOUD_WINDOW_ID, item)).resolves.toEqual({
      kind: 'refused',
      reason: 'not-bound',
    });
  });

  test('main treats a background host that does not relay the query as not running and stops asking it', async () => {
    const h = makeHarness();
    const host = await bindAndSettle(h);
    const { resolver, relayed } = resolverOverRelay(h, h.bindings, {
      folder: RELAYED_FOLDER_METHODS,
    });
    const asked = host.received.length;

    await expect(resolver.resolve(CLOUD_WINDOW_ID, { kind: 'root' })).resolves.toEqual({
      kind: 'refused',
      reason: 'not-running',
    });
    expect(resolver.agentAnswers()).toBe(false);
    await expect(resolver.resolve(CLOUD_WINDOW_ID, { kind: 'root' })).resolves.toEqual({
      kind: 'refused',
      reason: 'not-running',
    });
    expect(relayed).toEqual(['syncedLocation']);
    expect(host.received).toHaveLength(asked);
  });
});

describe('a written file reaching the daemon', () => {
  const JPEG = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  ]);

  test("the write call's hand-off crosses the folder host to the coordinator with the file it wrote", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-upload-handoff-')));
    try {
      const folder = join(root, 'bound');
      mkdirSync(join(folder, 'notes'), { recursive: true });
      const dropped = join(root, 'photo.png');
      writeFileSync(dropped, JPEG);
      const uploadNow = vi.fn((_handoff: unknown) => ({ kind: 'accepted' }));
      const h = makeHarness({
        promptFolder: async () => folder,
        forkHost: () => realFolderHost({ uploadNow, reconcileNow: async () => {} }),
      });
      const writer = createAssetWriter({
        writeRoot: () => ({ kind: 'folder', folder, projectDir: folder }),
        isBound: () => true,
        rememberAttachmentFolder: () => './',
        publisher: createAssetPublisher(),
        onWritten: (handoff) => {
          void h.manager.uploadNow(handoff.projectUrl, uploadNowHandoff(handoff), handoff.root);
        },
      });
      await h.manager.bind(URL_A, 'My Project');

      const written = await writer.write(URL_A, {
        kind: 'asset-write',
        name: 'photo.png',
        source: { kind: 'path', path: dropped },
        target: {
          projectUrl: URL_A,
          uploadLimits: CLOUD_UPLOAD_LIMITS,
          parentPath: 'notes/page',
          linksPage: true,
        },
      });

      expect(written).toEqual({ ok: true, path: 'notes/photo.png', deduped: false });
      const info = statSync(join(folder, 'notes', 'photo.png'));
      await vi.waitFor(() => expect(uploadNow).toHaveBeenCalledTimes(1));
      expect(uploadNow.mock.calls[0]?.[0]).toEqual({
        kind: 'upload-now',
        relPath: 'notes/photo.png',
        sha256: createHash('sha256').update(JPEG).digest('hex'),
        size: JPEG.byteLength,
        mtimeMs: info.mtimeMs,
        inode: `${statSync(join(folder, 'notes', 'photo.png'), { bigint: true }).ino}`,
        pagePath: 'notes/page',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('a removed file reaching the daemon', () => {
  test('Remove deletes the file and its link removal crosses the folder host to the coordinator', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-remove-links-')));
    try {
      const folder = join(root, 'bound');
      mkdirSync(join(folder, 'notes'), { recursive: true });
      writeFileSync(join(folder, 'notes', 'photo.jpg'), 'bytes');
      const drops = pendingDrops();
      drops.pending(URL_A, 'notes/photo.jpg', 'bytes');
      const removeLinks = vi.fn((_removal: unknown) => ({ kind: 'accepted', links: 1 }));
      const h = makeHarness({
        forkHost: () =>
          realFolderHost({
            uploadNow: () => ({ kind: 'accepted' }),
            removeLinks,
            reconcileNow: async () => {},
          }),
      });
      const files = createAssetFileActions({
        roots: () => [{ kind: 'folder', folder }],
        showItemInFolder: () => {},
        removeGate: drops.gate,
        onRemoved: (brainUrl, relPath, sha256) => {
          void h.manager.removeLinks(brainUrl, { relPath, sha256 }, 'folder');
        },
      });
      await h.manager.bind(URL_A, 'My Project');

      const removed = await files.remove(URL_A, {
        kind: 'asset-remove',
        relPath: 'notes/./photo.jpg',
      });

      expect(removed).toEqual({ ok: true });
      expect(existsSync(join(folder, 'notes', 'photo.jpg'))).toBe(false);
      await vi.waitFor(() => expect(removeLinks).toHaveBeenCalledTimes(1));
      expect(removeLinks).toHaveBeenCalledWith({
        relPath: 'notes/photo.jpg',
        sha256: createHash('sha256').update('bytes').digest('hex'),
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('a window lease reaching the daemon', () => {
  test('a lease the window takes through main crosses the folder host to the coordinator, and a destroyed window releases it there', async () => {
    const leaseLinks = vi.fn((_lease: unknown) => ({ kind: 'accepted' }));
    const releaseLinks = vi.fn((_lease: unknown) => ({ kind: 'accepted' }));
    const h = makeHarness({
      forkHost: () =>
        realFolderHost({
          uploadNow: () => ({ kind: 'accepted' }),
          leaseLinks,
          releaseLinks,
          reconcileNow: async () => {},
        }),
    });
    const leases = createAssetLinkLeases({
      lease: (brainUrl, lease) => h.manager.leaseLinks(brainUrl, lease),
      release: (brainUrl, lease) => h.manager.releaseLinks(brainUrl, lease),
    });
    await h.manager.bind(URL_A, 'My Project');
    const sender = Object.assign(new EventEmitter(), { id: 7 });

    expect(
      leases.decide(sender, URL_A, {
        kind: 'asset-link-lease',
        projectUrl: URL_A,
        action: 'take',
        relPath: 'notes/photo.jpg',
        parentPath: 'notes.md',
      }),
    ).toEqual({ ok: true });
    await vi.waitFor(() => expect(leaseLinks).toHaveBeenCalledTimes(1));
    sender.emit('destroyed');

    await vi.waitFor(() => expect(releaseLinks).toHaveBeenCalledTimes(1));
    expect(leaseLinks).toHaveBeenCalledWith({
      relPath: 'notes/photo.jpg',
      documentPath: 'notes.md',
    });
    expect(releaseLinks).toHaveBeenCalledWith({
      relPath: 'notes/photo.jpg',
      documentPath: 'notes.md',
    });
  });
});

describe('staged files for a brain with no synced folder', () => {
  test('staging starts an upload-only daemon rooted in the account staging folder, and no reader of bound folders ever sees it', async () => {
    const opened: string[] = [];
    const tapped: DaemonEvent[] = [];
    const h = makeHarness({
      openPath: async (folder) => {
        opened.push(folder);
        return '';
      },
    });
    h.manager.onDaemonEvent((_brainUrl, event) => tapped.push(event));

    expect(h.manager.ensureStaging(URL_A)).toEqual({ ok: true, folder: STAGED_A });
    const host = await startedHost(h, 0);
    host.send({
      type: 'event',
      event: {
        kind: 'upload-status',
        relPath: 'shot.png',
        status: { kind: 'waiting-for-connection' },
      },
    });
    host.send({ type: 'event', event: { kind: 'reachability', reachable: false, detail: null } });

    expect(host.lastInit).toEqual({
      type: 'init',
      folder: STAGED_A,
      projectDir: STAGED_A,
      serverUrl: URL_A,
      workspaceId: 'ws-1',
      stateDir: `/state/${encodeURIComponent(STAGED_A)}`,
      mode: 'upload-only',
      headers: { Cookie: 'ok_session=tok' },
      principalId: PRINCIPAL_A,
    });
    expect(h.createdDirs.has(`/state/${encodeURIComponent(STAGED_A)}`)).toBe(true);
    expect(h.recordedRoots.map((root) => root.folder)).toEqual([STAGED_A]);
    expect(h.manager.getState(URL_A)).toBeNull();
    expect(h.events).toEqual([]);
    expect(await h.manager.openFolder(URL_A)).toEqual({ ok: false, reason: 'not-bound' });
    expect(opened).toEqual([]);
    expect(h.bindings).toEqual([]);
    expect(await h.manager.retryDoc(URL_A, 'asset:shot.png')).toMatchObject({
      ok: false,
      reason: 'not-bound',
    });
    expect(tapped).toContainEqual({
      kind: 'upload-status',
      relPath: 'shot.png',
      status: { kind: 'waiting-for-connection' },
    });

    const folders = createBrainFolders({ cloudFolders: () => h.manager });
    h.bindings.push({ projectUrl: URL_SYNCED, folder: SYNCED_FOLDER, principalId: PRINCIPAL_A });
    expect(folders.folderFor({ cloudProjectUrl: URL_SYNCED })).toBe(SYNCED_FOLDER);
    expect(folders.folderFor({ cloudProjectUrl: URL_A })).toBeNull();
    const shown = new Map<ShellWindowId, string>([
      [1 as ShellWindowId, URL_SYNCED],
      [2 as ShellWindowId, URL_A],
    ]);
    const shownFolders = createShownBrainFolders({
      shownBrain: (window) => {
        const url = new URL(shown.get(window) ?? '');
        const server = parseCloudServer(url.origin);
        const brainId = parseCloudBrainId(url.pathname.split('/').at(-1) ?? '');
        if (server === undefined || brainId === undefined) return null;
        return {
          host: 'cloud',
          account: { server, accountId: PRINCIPAL_A },
          workspaceId: 'ws-1',
          brainId,
        };
      },
      localFolder: () => null,
      cloudFolders: () => h.manager,
      terminalAvailable: () => true,
      home: () => HOME_FOLDER,
      showsHome: () => false,
    });
    expect(shownFolders.shownBrainFolder(1 as ShellWindowId)?.folder).toBe(SYNCED_FOLDER);
    expect(shownFolders.terminalRoot(1 as ShellWindowId)).toEqual({
      kind: 'brain-folder',
      folder: SYNCED_FOLDER,
    });
    expect(shownFolders.shownBrainFolder(2 as ShellWindowId)?.folder).toBeNull();

    host.send({ type: 'event', event: { kind: 'drained' } });
    answerCommand(host, await drainCheckSent(host, 1), { kind: 'drained' });
    await vi.waitFor(() => expect(host.killed).toBe(true));
    expect(h.manager.ensureStaging(URL_A)).toEqual({ ok: true, folder: STAGED_A });
    const restarted = await startedHost(h, 1);
    h.credential.value = null;
    for (const listener of h.authListeners) listener(authState('idle'));
    await vi.waitFor(() => expect(restarted.killed).toBe(true));

    expect(h.events).toEqual([]);
  });

  test('a file main stages while the background process has no credential for the brain is in main seed as waiting for the connection, for a window that opens later', async () => {
    const pasted: UploadNowHandoff = {
      relPath: 'notes/shot.png',
      sha256: 'b'.repeat(64),
      size: 2048,
      mtimeMs: 1_700_000_000_000,
      inode: '77',
      pagePath: 'notes/page',
    };
    const h = makeHarness();
    h.credential.value = null;
    const remote = createRemoteFolderBindingManager({
      request: requestThroughHost(h, CURRENT_HOST_RELAYS, []),
      roots: {
        loadBindings: () => [],
        currentPrincipal: () => PRINCIPAL_A,
        stagingRoots: h.deps.stagingRoots,
        realpath: (folder) => folder,
        logger: { error: () => {} },
      },
      subscribe: (listener) =>
        h.manager.onDaemonEvent((brainUrl, event, root) =>
          listener({ kind: 'daemon', projectUrl: brainUrl, event, root }),
        ),
    });
    onTestFinished(() => remote.dispose());
    const assetStatus = createAssetStatusRelay({ windows: () => [], brainOf: () => null });
    remote.onDaemonEvent((brainUrl, event, root) => assetStatus.observe(brainUrl, event, root));

    expect(remote.writeRoot(URL_A)).toEqual({
      kind: 'staging',
      folder: STAGED_A,
      projectDir: STAGED_A,
    });
    await expect(
      remote.uploadNow(URL_A, pasted, { kind: 'staging', folder: STAGED_A }),
    ).resolves.toBe('queued');

    expect(h.hosts).toEqual([]);
    expect(assetStatus.seed(URL_A)).toEqual([
      {
        kind: 'status',
        relPath: 'notes/shot.png',
        root: 'staging',
        status: { kind: 'waiting-for-connection' },
      },
    ]);
  });
});

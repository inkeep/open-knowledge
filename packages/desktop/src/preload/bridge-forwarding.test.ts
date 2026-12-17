import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ALL_FILE_OPS_CAPABILITIES } from '@inkeep/openknowledge-core';
import { parseCloudBrainUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import type { OkDeepLinkPayload, OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import type { SyncedItem, SyncedLocation } from '@inkeep/openknowledge-daemon/bindings';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { openAssetSafely } from '../main/asset-allowlist.ts';
import { startCloudBackgroundHost } from '../main/background/client/app-host.ts';
import type { DetachedLaunchRequest } from '../main/background/client/detached-launch.ts';
import { withCliCommandNameArg } from '../main/cli-command-name-arg.ts';
import { type PendingDrops, pendingDrops } from '../main/cloud/asset-drops.test-helper.ts';
import { createAssetFileActions } from '../main/cloud/asset-file-actions.ts';
import { createAssetLinkLeases } from '../main/cloud/asset-link-leases.ts';
import { createAssetPublisher } from '../main/cloud/asset-publish.ts';
import {
  type AssetWriteHandoff,
  createAssetWriter,
  uploadNowHandoff,
} from '../main/cloud/asset-write.ts';
import { cloudIpcTestDeps } from '../main/cloud/ipc.test-helper.ts';
import { registerCloudIpc } from '../main/cloud/ipc.ts';
import { createSyncedFileActions } from '../main/cloud/synced-file-actions.ts';
import { createSyncedItemResolver } from '../main/cloud/synced-item-resolver.ts';
import { withMcpServerNameArg } from '../main/mcp-server-name-arg.ts';
import { CLOUD_ASSET_WRITE_BYTES_MAX } from '../shared/asset-write-bytes-max.ts';
import { cloudServerArg } from '../shared/cloud-server-arg.ts';
import { homeDirectoryArg } from '../shared/home-directory-arg.ts';
import { windowKindArg } from '../shared/window-kind-arg.ts';

const invokeMock = vi.fn(() => Promise.resolve({ ok: true }));
const exposed = new Map<string, Record<string, unknown>>();
const eventListeners = new Map<string, ((...args: unknown[]) => void)[]>();
const osPathOfFile = new WeakMap<object, string>();
const mainHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
const logged = vi.hoisted(
  () => [] as { level: string; data: Record<string, unknown>; message: string }[],
);

vi.mock('../main/desktop-logger.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/desktop-logger.ts')>();
  const entry = (level: string) => (data: Record<string, unknown>, message: string) => {
    logged.push({ level, data, message });
  };
  return {
    ...actual,
    getLogger: () => ({
      info: entry('info'),
      warn: entry('warn'),
      error: entry('error'),
      debug: entry('debug'),
    }),
  };
});

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (key: string, value: Record<string, unknown>) => {
      exposed.set(key, value);
    },
  },
  ipcRenderer: {
    invoke: (...args: unknown[]) => invokeMock(...(args as [])),
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      const existing = eventListeners.get(channel) ?? [];
      existing.push(listener);
      eventListeners.set(channel, existing);
    },
    removeListener: (channel: string, listener: (...args: unknown[]) => void) => {
      const existing = eventListeners.get(channel) ?? [];
      eventListeners.set(
        channel,
        existing.filter((candidate) => candidate !== listener),
      );
    },
    send: () => {},
  },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      mainHandlers.set(channel, handler);
    },
    removeHandler: (channel: string) => {
      mainHandlers.delete(channel);
    },
  },
  webUtils: {
    getPathForFile: (file: object) => osPathOfFile.get(file) ?? '',
  },
}));

type ShellWindowMembers = Required<
  Pick<OkDesktopBridge, 'localBrains' | 'shellWindow' | 'landing' | 'account' | 'loneFile'>
>;

type BridgeProbe = ShellWindowMembers & {
  spellcheck: OkDesktopBridge['spellcheck'];
  onDeepLink(cb: (payload: OkDeepLinkPayload) => void): () => void;
  windowKind?: string;
  mcpServerName: string | null;
  cliCommandName: string | null;
  state: { query(): Promise<unknown> };
  update: {
    relaunchNow(): Promise<
      import('@inkeep/openknowledge-core/desktop-bridge').OkUpdateRelaunchResult
    >;
    checkNow(): Promise<void>;
    dismissWhatsNew(version: string): Promise<void>;
    dismissDownloaded(version: string): Promise<void>;
  };
  config: {
    languagePreference?: string;
    themePreference?: string;
    capabilities: { localFs: boolean };
  };
  bugReport: {
    send(request: {
      zipPath: string;
      metadata: Record<string, unknown>;
      includeScreenshot?: boolean;
      includeAttachments?: boolean;
    }): Promise<unknown>;
    create(request: Record<string, unknown>): Promise<unknown>;
  };
  assetUpload: {
    uploadImage(request: {
      contentType: string;
      bytes: Uint8Array;
      filename: string;
    }): Promise<unknown>;
  };
  terminal: {
    setDockState(state: {
      surface: 'terminal';
      order: string[];
      activeKey: string | null;
      terminalSnapshot: { tabs: []; activeOrdinal: null };
    }): Promise<{ ok: true } | { ok: false; reason: string }>;
    setLayout(write: {
      intent: 'choice' | 'seed';
      layout: { placement?: 'bottom' | 'right'; rightWidth?: number };
    }): Promise<{ ok: true } | { ok: false; reason: string }>;
    windowsShells: OkDesktopBridge['terminal']['windowsShells'];
  };
  editor: {
    notifyViewMenuStateChanged(state: {
      terminalVisible?: boolean;
      terminalPlacement?: 'bottom' | 'right';
    }): void;
    notifyServerCapabilitiesChanged(capabilities: {
      storeOwnsDocIdentity: boolean;
      fileOps: typeof ALL_FILE_OPS_CAPABILITIES;
    }): void;
  };
  cloud: {
    open(input: { url: string; thread?: string }): Promise<unknown>;
    account: {
      signOut(input?: { pending?: 'keep' | 'discard' }): Promise<unknown>;
      signOutPending(): Promise<unknown>;
    };
    suggestFolder(input: { projectUrl: string }): Promise<unknown>;
    bindFolder(input: { projectUrl: string; folder?: string }): Promise<unknown>;
    removeFolder: OkDesktopBridge['cloud']['removeFolder'];
    unbindFolder: OkDesktopBridge['cloud']['unbindFolder'];
    openFolder(input: { projectUrl: string }): Promise<unknown>;
    getFolderState(input: { projectUrl: string }): Promise<unknown>;
    onFolderState(listener: (event: unknown) => void): () => void;
    backgroundHost: {
      onStatus(listener: (status: unknown) => void): () => void;
      showLog(...pageArguments: unknown[]): Promise<void>;
      openLoginItemsSettings?(): Promise<void>;
      iconPlace(): Promise<unknown>;
    };
    retryFolderDoc(input: { projectUrl: string; documentPath: string }): Promise<unknown>;
    repairFolderDoc(input: { projectUrl: string; documentPath: string }): Promise<unknown>;
    resolveFolderDoc(input: {
      projectUrl: string;
      documentPath: string;
      resolution:
        | { strategy: 'mine' | 'cloud' | 'both' }
        | { strategy: 'content'; content: string };
      revision?: string;
    }): Promise<unknown>;
    folderConflictContent(input: { projectUrl: string; documentPath: string }): Promise<unknown>;
    folderHistory(input: { projectUrl: string }): Promise<unknown>;
    repairFolder(input: { projectUrl: string }): Promise<unknown>;
    retryFolder(input: { projectUrl: string }): Promise<void>;
    markFolderSeen(input: { projectUrl: string }): Promise<void>;
    dismissFolderActivity(input: { projectUrl: string; rowId: string }): Promise<void>;
    folderSafetyStatus(input: { projectUrl: string }): Promise<unknown>;
    reconnectFolder(input: {
      projectUrl: string;
      bindingId: string;
      generation: number;
    }): Promise<unknown>;
    confirmFolderReplacement(input: {
      projectUrl: string;
      bindingId: string;
      generation: number;
    }): Promise<unknown>;
    reenableFolder(input: {
      projectUrl: string;
      bindingId: string;
      generation: number;
    }): Promise<unknown>;
    retiredFolders(input: { projectUrl: string }): Promise<unknown>;
    folderGitCoverage(input: { projectUrl: string }): Promise<unknown>;
    confirmFolderBranches(input: {
      projectUrl: string;
      bindingId: string;
      generation: number;
      coverageRevision: string;
      selections: readonly { coverageRoot: string; branchRef: string }[];
    }): Promise<unknown>;
    onFolderBranchRequest(listener: (request: unknown) => void): () => void;
    answerFolderBranchRequest(input: {
      requestId: string;
      selections: readonly { coverageRoot: string; branchRef: string }[] | null;
    }): Promise<void>;
    folderReviewStatus(input: Record<string, unknown>): Promise<unknown>;
    folderReviewPage(input: Record<string, unknown>): Promise<unknown>;
    folderReviewRefresh(input: Record<string, unknown>): Promise<unknown>;
    folderReviewKeepPaused(input: Record<string, unknown>): Promise<unknown>;
    folderReviewResume(input: Record<string, unknown>): Promise<unknown>;
    folderReviewApprove(input: Record<string, unknown>): Promise<unknown>;
    folderReviewReject(input: Record<string, unknown>): Promise<unknown>;
    folderReviewItemContent(input: Record<string, unknown>): Promise<unknown>;
    stageFolderConflictChoice(input: Record<string, unknown>): Promise<unknown>;
    unstageFolderConflictChoice(input: Record<string, unknown>): Promise<unknown>;
    writeAsset(file: unknown, target: Record<string, unknown>): Promise<unknown>;
    removeAsset(input: Record<string, unknown>): Promise<unknown>;
    revealAsset(input: Record<string, unknown>): Promise<unknown>;
    revealSyncedItem(item: Record<string, unknown>): Promise<unknown>;
    openSyncedFile(item: Record<string, unknown>): Promise<unknown>;
    leaseAssetLink(input: Record<string, unknown>): Promise<unknown>;
  };
};

async function loadBridge(): Promise<BridgeProbe> {
  exposed.clear();
  eventListeners.clear();
  vi.resetModules();
  await import('./index.ts');
  const bridge = exposed.get('okDesktop');
  if (bridge === undefined) throw new Error('preload did not expose okDesktop');
  return bridge as unknown as BridgeProbe;
}

function dispatchedPayload(channel: string): Record<string, unknown> {
  const call = invokeMock.mock.calls.find((c) => c[0] === channel);
  if (call === undefined) throw new Error(`nothing dispatched on ${channel}`);
  return call[1] as Record<string, unknown>;
}

function lastDispatched(channel: string): Record<string, unknown> {
  const call = invokeMock.mock.calls.filter((c) => c[0] === channel).at(-1);
  if (call === undefined) throw new Error(`nothing dispatched on ${channel}`);
  return call[1] as Record<string, unknown>;
}

beforeEach(() => {
  invokeMock.mockClear();
});

const processArgv = process.argv;
const windowCloudServer = parseCloudServer('https://openknowledge.example.test');
if (windowCloudServer === undefined) throw new Error('The test Cloud server does not parse.');
const originalArgv = [
  ...processArgv,
  cloudServerArg(windowCloudServer),
  '--ok-update-eligibility=vendor',
  windowKindArg('main'),
];

beforeEach(() => {
  process.argv = originalArgv;
});

afterEach(() => {
  process.argv = processArgv;
  vi.unstubAllEnvs();
});

describe('preload argv config', () => {
  it('receives Cloud navigation before the renderer mounts and delivers it once after subscription', async () => {
    const bridge = await loadBridge();
    const payload: OkDeepLinkPayload = {
      kind: 'doc',
      doc: 'projects/atlas/launch-tracker',
      anchor: 'launch-gates',
      cloudProjectUrl:
        'https://app.openknowledge.com/projects/11111111-2222-3333-4444-555555555555',
    };
    const listeners = eventListeners.get('ok:deep-link');
    expect(listeners).toHaveLength(1);
    for (const listener of listeners ?? []) listener({}, payload);
    const receive = vi.fn();
    const stop = bridge.onDeepLink(receive);
    expect(receive).toHaveBeenCalledExactlyOnceWith(payload);
    stop();
    const next = { ...payload, doc: 'second' };
    for (const listener of listeners ?? []) listener({}, next);
    expect(receive).toHaveBeenCalledTimes(1);
    bridge.onDeepLink(receive);
    expect(receive).toHaveBeenCalledTimes(2);
    expect(receive).toHaveBeenLastCalledWith(next);
    const live = { ...payload, doc: 'third' };
    for (const listener of listeners ?? []) listener({}, live);
    expect(receive).toHaveBeenCalledTimes(3);
    expect(receive).toHaveBeenLastCalledWith(live);
  });
  it('names a Cloud window by the address core derives for its brain, which deep links to that window must match', async () => {
    const origin = windowCloudServer;
    const id = '11111111-2222-4333-8444-555555555555';
    process.argv = [
      ...originalArgv.filter((arg) => !arg.startsWith('--ok-project-kind=')),
      '--ok-project-kind=cloud',
      `--ok-cloud-origin=${origin}`,
      `--ok-cloud-project-id=${id}`,
      `--ok-cloud-issuer=${origin}`,
    ];

    const bridge = await loadBridge();

    expect(bridge.config.cloudProject?.projectUrl).toBe(
      parseCloudBrainUrl(`${origin}/projects/${id}`)?.projectUrl,
    );
  });

  it('recovers the language preference from its flag and surfaces no theme preference to the renderer', async () => {
    process.argv = [...originalArgv, '--ok-language-preference=es', '--ok-theme-preference=dark'];

    const bridge = await loadBridge();

    expect(bridge.config).toMatchObject({ languagePreference: 'es' });
    expect(bridge.config).not.toHaveProperty('themePreference');
  });

  it('leaves the language preference absent when the window receives no flag', async () => {
    process.argv = originalArgv.filter((arg) => !arg.startsWith('--ok-language-preference='));

    const bridge = await loadBridge();

    expect(bridge.config).not.toHaveProperty('languagePreference');
  });

  it.each([
    { window: 'a local project', flags: ['--ok-project-kind=local'], localFs: true },
    {
      window: 'a cloud project',
      flags: ['--ok-project-kind=cloud', '--ok-local-fs=0'],
      localFs: false,
    },
    {
      window: 'a launcher still passing --ok-local-git=1',
      flags: ['--ok-project-kind=local', '--ok-local-git=1'],
      localFs: true,
    },
  ])('reports no local Git capability for $window', async ({ flags, localFs }) => {
    process.argv = [
      ...originalArgv.filter(
        (arg) =>
          !arg.startsWith('--ok-project-kind=') &&
          !arg.startsWith('--ok-local-fs=') &&
          !arg.startsWith('--ok-local-git='),
      ),
      ...flags,
    ];

    const bridge = await loadBridge();

    expect(bridge.config.capabilities).toEqual({ localFs });
  });

  it('exposes the server key main hands a Beta window', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    process.argv = withMcpServerNameArg(originalArgv);

    const bridge = await loadBridge();

    expect(bridge.mcpServerName).toBe('openknowledge-beta');
  });

  it('exposes the CLI command main hands a Beta window', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    process.argv = withCliCommandNameArg(originalArgv);

    const bridge = await loadBridge();

    expect(bridge.cliCommandName).toBe('openknowledge-beta');
  });

  it('exposes no CLI command when main sent none', async () => {
    process.argv = originalArgv.filter((arg) => !arg.startsWith('--ok-cli-command-name='));

    const bridge = await loadBridge();

    expect(bridge.cliCommandName).toBeNull();
  });

  it("exposes the app's Cloud server main gave the window, in the names module form", async () => {
    const bridge = await loadBridge();

    expect(bridge.config.cloudServer).toBe(windowCloudServer);
  });

  it('exposes device and self-managed mode on the initial config', async () => {
    process.argv = [
      ...processArgv,
      windowKindArg('main'),
      '--ok-cloud-device=1',
      '--ok-update-eligibility=self-managed',
    ];
    const bridge = await loadBridge();
    expect(bridge.config).toMatchObject({ cloudServer: null, updateEligibility: 'self-managed' });
  });
  it.each([
    ['--ok-cloud-device=1'],
    [cloudServerArg(windowCloudServer)],
    ['--ok-update-eligibility=vendor'],
    ['--ok-update-eligibility=other'],
  ])('refuses an additional policy argument %s', async (arg) => {
    process.argv = [...originalArgv, arg];
    const bridge = await loadBridge();
    expect(() => bridge.config).toThrow();
  });
  it('refuses to give a window its config when main sent no Cloud server', async () => {
    process.argv = originalArgv.filter((arg) => !arg.startsWith('--ok-cloud-server='));

    const bridge = await loadBridge();

    expect(() => bridge.config).toThrow(
      "A desktop window was opened without the app's Cloud server.",
    );
  });

  it('exposes the home directory main gave the window', async () => {
    process.argv = [...originalArgv, homeDirectoryArg('/Users/someone')];

    const bridge = await loadBridge();

    expect(bridge.config.homeDirectory).toBe('/Users/someone');
  });

  it.each(['main', 'lone-file', 'note', 'terminal'] as const)(
    'exposes the %s kind main gave the window at creation',
    async (kind) => {
      process.argv = [
        ...originalArgv.filter((arg) => arg !== windowKindArg('main')),
        windowKindArg(kind),
      ];

      const bridge = await loadBridge();

      expect(bridge.windowKind).toBe(kind);
    },
  );
});

describe('spelling command feedback', () => {
  it('returns the applied native choice and distinguishes a refusal from a lost reply', async () => {
    const bridge = await loadBridge();
    invokeMock.mockResolvedValueOnce({ status: 'applied', enabled: false } as never);
    expect(await bridge.spellcheck.toggle()).toBe(false);
    for (const [status, message] of [
      ['refused', 'Could not change spelling'],
      ['unconfirmed', 'Could not confirm spelling'],
    ]) {
      invokeMock.mockResolvedValueOnce({ status, message } as never);
      await expect(bridge.spellcheck.toggle()).rejects.toThrow(message);
    }
    expect(invokeMock.mock.calls.map((call) => call[0])).toEqual(
      Array(3).fill('ok:spellcheck:toggle'),
    );
  });
});

describe('preload state query marshalling', () => {
  it('state.query forwards to ok:state:query and passes the snapshot through', async () => {
    const about = {
      productName: 'OpenKnowledge',
      version: '0.82.3',
      releasesUrl: 'https://example.test/releases',
      releaseNotesUrl: 'https://example.test/releases/tag/v0.82.3',
      updateChecks: 'available',
    };
    const bridge = await loadBridge();
    const snapshot = { channel: 'latest', schemaIncompatibility: null, about };
    invokeMock.mockResolvedValueOnce(snapshot as never);

    const result = await bridge.state.query();

    expect(invokeMock.mock.calls.map((c) => c[0])).toEqual(['ok:state:query']);
    expect(result).toEqual(snapshot);
  });
});

describe('preload editor view-menu state marshalling', () => {
  it('forwards terminal placement through the existing view-state channel', async () => {
    const bridge = await loadBridge();

    bridge.editor.notifyViewMenuStateChanged({
      terminalVisible: true,
      terminalPlacement: 'right',
    });

    expect(dispatchedPayload('ok:editor:view-menu-state-changed')).toEqual({
      terminalVisible: true,
      terminalPlacement: 'right',
    });
  });
});

describe('preload bugReport.send marshalling', () => {
  it('forwards the screenshot consent flag to main', async () => {
    const bridge = await loadBridge();

    await bridge.bugReport.send({
      zipPath: '/tmp/report.zip',
      metadata: { level: 'standard' },
      includeScreenshot: true,
    });

    expect(dispatchedPayload('ok:bug-report:dispatch')).toMatchObject({
      kind: 'send',
      zipPath: '/tmp/report.zip',
      includeScreenshot: true,
    });
  });

  it('forwards a withheld consent flag rather than omitting it', async () => {
    const bridge = await loadBridge();

    await bridge.bugReport.send({
      zipPath: '/tmp/report.zip',
      metadata: { level: 'standard' },
      includeScreenshot: false,
    });

    expect(dispatchedPayload('ok:bug-report:dispatch').includeScreenshot).toBe(false);
  });

  it('leaves the consent flag absent when the caller omits it', async () => {
    const bridge = await loadBridge();

    await bridge.bugReport.send({
      zipPath: '/tmp/report.zip',
      metadata: { level: 'standard' },
    });

    const payload = dispatchedPayload('ok:bug-report:dispatch');
    expect(payload.includeScreenshot).toBeUndefined();
  });

  it('dispatches the caller request verbatim under the send discriminant', async () => {
    const bridge = await loadBridge();
    const request = {
      zipPath: '/tmp/report.zip',
      metadata: { level: 'full', systemWide: false, email: 'me@example.com' },
      includeScreenshot: true,
      includeAttachments: true,
    };

    await bridge.bugReport.send(request);

    expect(dispatchedPayload('ok:bug-report:dispatch')).toEqual({ ...request, kind: 'send' });
  });
});

describe('preload bugReport.create marshalling', () => {
  it('dispatches the caller request verbatim under the create discriminant', async () => {
    const bridge = await loadBridge();
    const request = {
      level: 'full',
      note: 'a note',
      includeCrashDump: true,
      includeScreenshot: true,
      attachments: [{ contentType: 'image/png', bytes: new Uint8Array([1, 2, 3]) }],
      recording: { contentType: 'video/webm', bytes: new Uint8Array([4, 5, 6]) },
      crashEventId: 'boot:dump:1751871600000',
    };

    await bridge.bugReport.create(request);

    expect(dispatchedPayload('ok:bug-report:dispatch')).toEqual({
      ...request,
      kind: 'create',
    });
  });

  it('carries the attachment bytes as a typed array, not a plain object', async () => {
    const bridge = await loadBridge();
    const bytes = new Uint8Array([9, 8, 7]);

    await bridge.bugReport.create({
      level: 'standard',
      attachments: [{ contentType: 'image/webp', bytes }],
    });

    const payload = dispatchedPayload('ok:bug-report:dispatch') as {
      attachments: { bytes: unknown }[];
    };
    expect(payload.attachments[0]?.bytes).toBeInstanceOf(Uint8Array);
  });
});

describe('preload assetUpload marshalling', () => {
  it('folds the image into the bug-report channel under the upload-image discriminant', async () => {
    const bridge = await loadBridge();
    const bytes = new Uint8Array([1, 2, 3, 4]);

    await bridge.assetUpload.uploadImage({
      contentType: 'image/jpeg',
      bytes,
      filename: 'feedback-1.jpg',
    });

    expect(dispatchedPayload('ok:bug-report:dispatch')).toEqual({
      kind: 'upload-image',
      contentType: 'image/jpeg',
      bytes,
      filename: 'feedback-1.jpg',
    });
  });
});

describe('preload terminal dock-state marshalling', () => {
  it('forwards terminal tab state and returns the main-process persistence result', async () => {
    const bridge = await loadBridge();

    const result = await bridge.terminal.setDockState({
      surface: 'terminal',
      order: ['pty-a', 'pty-b'],
      activeKey: 'pty-b',
      terminalSnapshot: { tabs: [], activeOrdinal: null },
    });

    expect(result).toEqual({ ok: true });
    expect(dispatchedPayload('ok:terminal:set-dock-state')).toEqual({
      surface: 'terminal',
      order: ['pty-a', 'pty-b'],
      activeKey: 'pty-b',
      terminalSnapshot: { tabs: [], activeOrdinal: null },
    });
  });

  it('forwards the agents chat order with the two chats it shows', async () => {
    const bridge = await loadBridge();

    await bridge.terminal.setDockState({
      surface: 'agents',
      order: ['thread-a', 'thread-b'],
      activeKey: 'thread-b',
      split: { first: 'thread-a', second: 'thread-b' },
    });

    expect(dispatchedPayload('ok:terminal:set-dock-state')).toEqual({
      surface: 'agents',
      order: ['thread-a', 'thread-b'],
      activeKey: 'thread-b',
      split: { first: 'thread-a', second: 'thread-b' },
    });
  });

  it('propagates an unrecognized invoke failure instead of reporting false success', async () => {
    invokeMock.mockRejectedValueOnce(new Error('serialization bug'));
    const bridge = await loadBridge();

    await expect(
      bridge.terminal.setDockState({
        surface: 'terminal',
        order: [],
        activeKey: null,
        terminalSnapshot: { tabs: [], activeOrdinal: null },
      }),
    ).rejects.toThrow('serialization bug');
  });

  it('classifies a destroyed IPC endpoint as an unavailable write', async () => {
    invokeMock.mockRejectedValueOnce(new Error('Object has been destroyed'));
    const bridge = await loadBridge();

    await expect(
      bridge.terminal.setDockState({
        surface: 'terminal',
        order: [],
        activeKey: null,
        terminalSnapshot: { tabs: [], activeOrdinal: null },
      }),
    ).resolves.toEqual({ ok: false, reason: 'ipc-unavailable' });
  });
});

describe('preload terminal layout marshalling', () => {
  it('forwards the write intent with the placement and width and returns the main-process persistence result', async () => {
    const bridge = await loadBridge();

    const result = await bridge.terminal.setLayout({
      intent: 'choice',
      layout: { placement: 'right', rightWidth: 860 },
    });

    expect(result).toEqual({ ok: true });
    expect(dispatchedPayload('ok:terminal:set-layout')).toEqual({
      intent: 'choice',
      layout: { placement: 'right', rightWidth: 860 },
    });
  });

  it('classifies a destroyed IPC endpoint as an unavailable write', async () => {
    invokeMock.mockRejectedValueOnce(new Error('Object has been destroyed'));
    const bridge = await loadBridge();

    await expect(
      bridge.terminal.setLayout({ intent: 'seed', layout: { placement: 'bottom' } }),
    ).resolves.toEqual({
      ok: false,
      reason: 'ipc-unavailable',
    });
  });
});

describe('preload terminal windows shells', () => {
  it('asks the main process for the shells on this computer without sending anything, and returns its answer', async () => {
    const answer = {
      shells: [
        { shell: 'pwsh', status: 'not-found' },
        { shell: 'windows_powershell', status: 'found' },
        { shell: 'cmd', status: 'found' },
        { shell: 'git_bash', status: 'found' },
      ],
    };
    invokeMock.mockResolvedValueOnce(answer as never);
    const bridge = await loadBridge();

    await expect(bridge.terminal.windowsShells()).resolves.toEqual(answer);
    expect(invokeMock.mock.calls).toEqual([['ok:terminal:windows-shells']]);
  });
});

describe('preload editor.notifyServerCapabilitiesChanged marshalling', () => {
  it('forwards the server capability snapshot to main', async () => {
    const bridge = await loadBridge();

    bridge.editor.notifyServerCapabilitiesChanged({
      storeOwnsDocIdentity: true,
      fileOps: ALL_FILE_OPS_CAPABILITIES,
    });

    expect(dispatchedPayload('ok:editor:server-capabilities-changed')).toEqual({
      storeOwnsDocIdentity: true,
      fileOps: ALL_FILE_OPS_CAPABILITIES,
    });
  });

  it('forwards a withdrawn claim rather than dropping the push', async () => {
    const bridge = await loadBridge();

    bridge.editor.notifyServerCapabilitiesChanged({
      storeOwnsDocIdentity: false,
      fileOps: ALL_FILE_OPS_CAPABILITIES,
    });

    expect(dispatchedPayload('ok:editor:server-capabilities-changed')).toEqual({
      storeOwnsDocIdentity: false,
      fileOps: ALL_FILE_OPS_CAPABILITIES,
    });
  });
});

describe('preload cloud local-folder marshalling', () => {
  const BRAIN = 'https://cloud.example/projects/w1';

  it('returns the removal result and forwards the confirmed folder', async () => {
    const bridge = await loadBridge();
    const refusal = { ok: false, reason: 'trash-refused', message: 'Access denied' } as const;
    invokeMock.mockResolvedValueOnce({ kind: 'folder-remove', result: refusal } as never);
    expect(
      await bridge.cloud.removeFolder({ projectUrl: BRAIN, confirmedFolder: '/chosen' }),
    ).toEqual(refusal);
    expect(dispatchedPayload('ok:cloud:dispatch')).toEqual({
      kind: 'folder-remove',
      brainUrl: BRAIN,
      confirmedFolder: '/chosen',
    });
  });

  it('answers a failed turn-off dispatch as an error value instead of rejecting', async () => {
    invokeMock.mockRejectedValueOnce(new Error('No background host is connected.'));
    const bridge = await loadBridge();

    await expect(bridge.cloud.unbindFolder({ projectUrl: BRAIN })).resolves.toEqual({
      ok: false,
      reason: 'error',
      message: 'No background host is connected.',
    });
  });

  it('dispatches each folder operation under its own discriminant', async () => {
    const bridge = await loadBridge();

    invokeMock.mockResolvedValueOnce({
      kind: 'bind-folder',
      result: { ok: true, folder: '/Users/me/Notes' },
    } as never);
    await expect(bridge.cloud.bindFolder({ projectUrl: BRAIN })).resolves.toEqual({
      ok: true,
      folder: '/Users/me/Notes',
    });
    expect(dispatchedPayload('ok:cloud:dispatch')).toEqual({
      kind: 'bind-folder',
      brainUrl: BRAIN,
    });

    invokeMock.mockClear();
    const refusal = { ok: false, reason: 'stop-refused', message: 'Restore storage access.' };
    invokeMock.mockResolvedValueOnce({ kind: 'unbind-folder', result: refusal } as never);
    await expect(bridge.cloud.unbindFolder({ projectUrl: BRAIN })).resolves.toEqual(refusal);
    expect(dispatchedPayload('ok:cloud:dispatch')).toEqual({
      kind: 'unbind-folder',
      brainUrl: BRAIN,
    });

    invokeMock.mockClear();
    invokeMock.mockResolvedValueOnce({ kind: 'open-folder', result: { ok: true } } as never);
    await expect(bridge.cloud.openFolder({ projectUrl: BRAIN })).resolves.toEqual({
      ok: true,
    });

    invokeMock.mockClear();
    invokeMock.mockResolvedValueOnce({ kind: 'get-folder-state', result: null } as never);
    await expect(bridge.cloud.getFolderState({ projectUrl: BRAIN })).resolves.toBeNull();
    expect(dispatchedPayload('ok:cloud:dispatch')).toEqual({
      kind: 'get-folder-state',
      brainUrl: BRAIN,
    });
  });

  it('refuses a result that answers a different discriminant', async () => {
    const bridge = await loadBridge();
    invokeMock.mockResolvedValueOnce({ kind: 'account-state', result: null } as never);

    await expect(bridge.cloud.bindFolder({ projectUrl: BRAIN })).rejects.toThrow(
      'expected bind-folder',
    );
  });

  it('dispatches every recovery command under its own discriminant', async () => {
    const bridge = await loadBridge();

    invokeMock.mockResolvedValueOnce({ kind: 'folder-retry-doc', result: { ok: true } } as never);
    await expect(
      bridge.cloud.retryFolderDoc({ projectUrl: BRAIN, documentPath: 'a.md' }),
    ).resolves.toEqual({ ok: true });
    expect(dispatchedPayload('ok:cloud:dispatch')).toEqual({
      kind: 'folder-retry-doc',
      brainUrl: BRAIN,
      path: 'a.md',
    });

    invokeMock.mockClear();
    invokeMock.mockResolvedValueOnce({ kind: 'folder-repair-doc', result: { ok: true } } as never);
    await bridge.cloud.repairFolderDoc({ projectUrl: BRAIN, documentPath: 'a.md' });
    expect(dispatchedPayload('ok:cloud:dispatch')).toEqual({
      kind: 'folder-repair-doc',
      brainUrl: BRAIN,
      path: 'a.md',
    });

    invokeMock.mockClear();
    invokeMock.mockResolvedValueOnce({ kind: 'folder-resolve-doc', result: { ok: true } } as never);
    await bridge.cloud.resolveFolderDoc({
      projectUrl: BRAIN,
      documentPath: 'plan.md',
      resolution: { strategy: 'content', content: '# merged' },
    });
    expect(dispatchedPayload('ok:cloud:dispatch')).toEqual({
      kind: 'folder-resolve-doc',
      brainUrl: BRAIN,
      path: 'plan.md',
      resolution: { strategy: 'content', content: '# merged' },
    });

    invokeMock.mockClear();
    invokeMock.mockResolvedValueOnce({ kind: 'folder-resolve-doc', result: { ok: true } } as never);
    await bridge.cloud.resolveFolderDoc({
      projectUrl: BRAIN,
      documentPath: 'plan.md',
      resolution: { strategy: 'content', content: '# merged' },
      revision: 'r7',
    });
    expect(dispatchedPayload('ok:cloud:dispatch')).toEqual({
      kind: 'folder-resolve-doc',
      brainUrl: BRAIN,
      path: 'plan.md',
      resolution: { strategy: 'content', content: '# merged' },
      revision: 'r7',
    });

    invokeMock.mockClear();
    invokeMock.mockResolvedValueOnce({ kind: 'folder-conflict-content', result: null } as never);
    await expect(
      bridge.cloud.folderConflictContent({ projectUrl: BRAIN, documentPath: 'plan.md' }),
    ).resolves.toBeNull();
    expect(dispatchedPayload('ok:cloud:dispatch')).toEqual({
      kind: 'folder-conflict-content',
      brainUrl: BRAIN,
      path: 'plan.md',
    });

    invokeMock.mockClear();
    invokeMock.mockResolvedValueOnce({ kind: 'folder-history', result: [] } as never);
    await expect(bridge.cloud.folderHistory({ projectUrl: BRAIN })).resolves.toEqual([]);

    invokeMock.mockClear();
    invokeMock.mockResolvedValueOnce({ kind: 'folder-repair', result: { ok: true } } as never);
    await expect(bridge.cloud.repairFolder({ projectUrl: BRAIN })).resolves.toEqual({
      ok: true,
    });

    invokeMock.mockClear();
    invokeMock.mockResolvedValueOnce({ kind: 'folder-retry', result: null } as never);
    await bridge.cloud.retryFolder({ projectUrl: BRAIN });
    expect(dispatchedPayload('ok:cloud:dispatch')).toEqual({
      kind: 'folder-retry',
      brainUrl: BRAIN,
    });

    invokeMock.mockClear();
    invokeMock.mockResolvedValueOnce({ kind: 'folder-mark-seen', result: null } as never);
    await bridge.cloud.markFolderSeen({ projectUrl: BRAIN });
    expect(dispatchedPayload('ok:cloud:dispatch')).toEqual({
      kind: 'folder-mark-seen',
      brainUrl: BRAIN,
    });

    invokeMock.mockClear();
    invokeMock.mockResolvedValueOnce({ kind: 'folder-dismiss-activity', result: null } as never);
    await bridge.cloud.dismissFolderActivity({ projectUrl: BRAIN, rowId: 'a7' });
    expect(dispatchedPayload('ok:cloud:dispatch')).toEqual({
      kind: 'folder-dismiss-activity',
      brainUrl: BRAIN,
      rowId: 'a7',
    });
  });

  it('refuses a recovery result that answers a different discriminant', async () => {
    const bridge = await loadBridge();
    invokeMock.mockResolvedValueOnce({ kind: 'folder-history', result: [] } as never);

    await expect(
      bridge.cloud.retryFolderDoc({ projectUrl: BRAIN, documentPath: 'a' }),
    ).rejects.toThrow('expected folder-retry-doc');
  });

  it('forwards the chosen outcome for pending uploads with a launcher sign-out, and asks main how many are pending', async () => {
    const bridge = await loadBridge();
    const signedOut = { account: { origin: null }, outcome: 'complete' };
    invokeMock.mockResolvedValueOnce({ kind: 'account-sign-out', result: signedOut } as never);
    await expect(bridge.cloud.account.signOut({ pending: 'keep' })).resolves.toEqual(signedOut);
    expect(lastDispatched('ok:cloud:dispatch')).toEqual({
      kind: 'account-sign-out',
      pending: 'keep',
    });

    invokeMock.mockResolvedValueOnce({ kind: 'account-sign-out', result: signedOut } as never);
    await bridge.cloud.account.signOut();
    expect(lastDispatched('ok:cloud:dispatch')).toEqual({ kind: 'account-sign-out' });

    const pending = { pending: 0, uploading: 0, online: false };
    invokeMock.mockResolvedValueOnce({
      kind: 'account-sign-out-pending',
      result: pending,
    } as never);
    await expect(bridge.cloud.account.signOutPending()).resolves.toEqual(pending);
    expect(lastDispatched('ok:cloud:dispatch')).toEqual({ kind: 'account-sign-out-pending' });
  });

  it('dispatches each folder safety and branch operation with its binding id and generation', async () => {
    const bridge = await loadBridge();
    const expect4 = { projectUrl: BRAIN, bindingId: 'binding-1', generation: 4 };
    const sent4 = { brainUrl: BRAIN, bindingId: 'binding-1', generation: 4 };
    const status = { ok: true, status: { bindingId: 'binding-1', generation: 4 } };
    const selections = [{ coverageRoot: '', branchRef: 'refs/heads/work' }];
    const cases: [() => Promise<unknown>, Record<string, unknown>, unknown][] = [
      [
        () => bridge.cloud.folderSafetyStatus({ projectUrl: BRAIN }),
        { kind: 'folder-safety-status', brainUrl: BRAIN },
        status,
      ],
      [() => bridge.cloud.reconnectFolder(expect4), { kind: 'folder-reconnect', ...sent4 }, status],
      [
        () => bridge.cloud.confirmFolderReplacement(expect4),
        { kind: 'folder-confirm-replacement', ...sent4 },
        status,
      ],
      [() => bridge.cloud.reenableFolder(expect4), { kind: 'folder-reenable', ...sent4 }, status],
      [
        () => bridge.cloud.retiredFolders({ projectUrl: BRAIN }),
        { kind: 'folder-retired', brainUrl: BRAIN },
        [],
      ],
      [
        () => bridge.cloud.folderGitCoverage({ projectUrl: BRAIN }),
        { kind: 'folder-git-coverage', brainUrl: BRAIN },
        status,
      ],
      [
        () =>
          bridge.cloud.confirmFolderBranches({
            ...expect4,
            coverageRevision: 'rev-1',
            selections,
          }),
        { kind: 'folder-confirm-branches', ...sent4, coverageRevision: 'rev-1', selections },
        status,
      ],
      [
        () => bridge.cloud.answerFolderBranchRequest({ requestId: 'request-1', selections }),
        { kind: 'folder-branch-answer', requestId: 'request-1', selections },
        undefined,
      ],
      [
        () => bridge.cloud.answerFolderBranchRequest({ requestId: 'request-2', selections: null }),
        { kind: 'folder-branch-answer', requestId: 'request-2', selections: null },
        undefined,
      ],
    ];
    for (const [call, payload, result] of cases) {
      invokeMock.mockClear();
      invokeMock.mockResolvedValueOnce({ kind: payload.kind, result: result ?? null } as never);
      const answered = await call();
      expect(dispatchedPayload('ok:cloud:dispatch')).toEqual(payload);
      if (result !== undefined) expect(answered).toEqual(result);
    }
  });

  it('dispatches each review and staging operation with exactly its identifiers', async () => {
    const bridge = await loadBridge();
    const revision = 'e'.repeat(64);
    const expect4 = { projectUrl: BRAIN, bindingId: 'binding-1', generation: 4 };
    const exact = { ...expect4, reviewId: 'review-1', revision };
    const sent4 = { brainUrl: BRAIN, bindingId: 'binding-1', generation: 4 };
    const sentExact = { ...sent4, reviewId: 'review-1', revision };
    const cases: [() => Promise<unknown>, Record<string, unknown>][] = [
      [() => bridge.cloud.folderReviewStatus(expect4), { kind: 'folder-review-status', ...sent4 }],
      [
        () => bridge.cloud.folderReviewPage({ ...expect4, revision, cursor: `${revision}:9` }),
        { kind: 'folder-review-page', ...sent4, revision, cursor: `${revision}:9` },
      ],
      [() => bridge.cloud.folderReviewPage(expect4), { kind: 'folder-review-page', ...sent4 }],
      [
        () => bridge.cloud.folderReviewRefresh(expect4),
        { kind: 'folder-review-refresh', ...sent4 },
      ],
      [
        () => bridge.cloud.folderReviewKeepPaused(expect4),
        { kind: 'folder-review-keep-paused', ...sent4 },
      ],
      [
        () => bridge.cloud.folderReviewResume(exact),
        { kind: 'folder-review-resume', ...sentExact },
      ],
      [
        () => bridge.cloud.folderReviewApprove({ ...exact, approveAll: true }),
        { kind: 'folder-review-approve', ...sentExact },
      ],
      [
        () => bridge.cloud.folderReviewReject({ ...exact, rejectAll: true }),
        { kind: 'folder-review-reject', ...sentExact },
      ],
      [
        () => bridge.cloud.folderReviewItemContent({ ...exact, itemKey: 'op-1' }),
        { kind: 'folder-review-item', ...sentExact, itemKey: 'op-1' },
      ],
      [
        () =>
          bridge.cloud.stageFolderConflictChoice({
            ...expect4,
            conflictId: 'notes/plan',
            conflictRevision: 'r3',
            strategy: 'cloud',
          }),
        {
          kind: 'folder-stage-choice',
          ...sent4,
          conflictId: 'notes/plan',
          conflictRevision: 'r3',
          strategy: 'cloud',
        },
      ],
      [
        () => bridge.cloud.unstageFolderConflictChoice({ ...expect4, conflictId: 'notes/plan' }),
        { kind: 'folder-unstage-choice', ...sent4, conflictId: 'notes/plan' },
      ],
    ];
    for (const [call, payload] of cases) {
      invokeMock.mockClear();
      invokeMock.mockResolvedValueOnce({ kind: payload.kind, result: { ok: true } } as never);
      await expect(call()).resolves.toEqual({ ok: true });
      expect(dispatchedPayload('ok:cloud:dispatch')).toEqual(payload);
    }
  });

  it('refuses a review result that answers a different discriminant', async () => {
    const bridge = await loadBridge();
    invokeMock.mockResolvedValueOnce({ kind: 'folder-review-status', result: null } as never);

    await expect(
      bridge.cloud.folderReviewApprove({
        projectUrl: BRAIN,
        bindingId: 'binding-1',
        generation: 4,
        reviewId: 'review-1',
        revision: 'e'.repeat(64),
      }),
    ).rejects.toThrow('expected folder-review-approve');
  });

  it('refuses a safety result that answers a different discriminant', async () => {
    const bridge = await loadBridge();
    invokeMock.mockResolvedValueOnce({ kind: 'folder-retired', result: [] } as never);

    await expect(
      bridge.cloud.reconnectFolder({ projectUrl: BRAIN, bindingId: 'binding-1', generation: 4 }),
    ).rejects.toThrow('expected folder-reconnect');
  });

  it('forwards branch requests from the channel main emits on, and unsubscribing removes it', async () => {
    const bridge = await loadBridge();
    const seen: unknown[] = [];

    const unsubscribe = bridge.cloud.onFolderBranchRequest((request) => seen.push(request));
    const listener = eventListeners.get('ok:cloud:folder-branch-request')?.[0];
    expect(listener).toBeDefined();

    const request = { requestId: 'request-1', projectUrl: BRAIN, folder: '/Users/me/Notes' };
    listener?.({ sender: 'ipc' }, request);
    expect(seen).toEqual([request]);

    unsubscribe();
    expect(eventListeners.get('ok:cloud:folder-branch-request')).toHaveLength(0);
  });

  it('forwards folder-state events without the raw IPC event object', async () => {
    const bridge = await loadBridge();
    const seen: unknown[] = [];

    const unsubscribe = bridge.cloud.onFolderState((event) => seen.push(event));
    const listener = eventListeners.get('ok:cloud:folder-state')?.[0];
    expect(listener).toBeDefined();

    listener?.({ sender: 'ipc' }, { projectUrl: BRAIN, state: null });
    expect(seen).toEqual([{ projectUrl: BRAIN, state: null }]);

    unsubscribe();
    expect(eventListeners.get('ok:cloud:folder-state')).toHaveLength(0);
  });

  it('forwards background-host status from the channel main emits on, and unsubscribing removes it', async () => {
    const bridge = await loadBridge();
    const seen: unknown[] = [];

    const unsubscribe = bridge.cloud.backgroundHost.onStatus((status) => seen.push(status));
    const listener = eventListeners.get('ok:cloud:background-host-status')?.[0];
    expect(listener).toBeDefined();

    listener?.({ sender: 'ipc' }, 'newer-host');
    expect(seen).toEqual(['newer-host']);

    unsubscribe();
    expect(eventListeners.get('ok:cloud:background-host-status')).toHaveLength(0);
  });

  it('forwards the setup-only icon and startup choice', async () => {
    const bridge = await loadBridge();
    invokeMock.mockResolvedValueOnce({ ok: true } as never);
    await expect(
      bridge.mcpWiring.confirm({ editorIds: [], showIconAndStartAtLogin: true }),
    ).resolves.toEqual({ ok: true });
    expect(invokeMock).toHaveBeenLastCalledWith('ok:mcp-wiring:confirm', {
      editorIds: [],
      showIconAndStartAtLogin: true,
    });
  });

  it('forwards asset-status events without the raw IPC event object', async () => {
    const bridge = await loadBridge();
    const seen: unknown[] = [];

    const unsubscribe = bridge.cloud.onAssetStatus((event) => seen.push(event));
    const listener = eventListeners.get('ok:cloud:asset-status')?.[0];
    expect(listener).toBeDefined();

    listener?.({ sender: 'ipc' }, { kind: 'removed', relPath: 'shot.png' });
    expect(seen).toEqual([{ kind: 'removed', relPath: 'shot.png' }]);

    unsubscribe();
    expect(eventListeners.get('ok:cloud:asset-status')).toHaveLength(0);
  });

  it('forwards local-files-changed events with no payload of its own', async () => {
    const bridge = await loadBridge();
    let heard = 0;

    const unsubscribe = bridge.cloud.onLocalFilesChanged(() => {
      heard += 1;
    });
    const listener = eventListeners.get('ok:cloud:local-files-changed')?.[0];
    expect(listener).toBeDefined();

    listener?.({ sender: 'ipc' });
    expect(heard).toBe(1);

    unsubscribe();
    expect(eventListeners.get('ok:cloud:local-files-changed')).toHaveLength(0);
  });

  it('asks for the status seed with no brain of its own and returns the answer', async () => {
    const bridge = await loadBridge();
    const seed = [{ kind: 'status', relPath: 'shot.png', status: { kind: 'retrying' } }] as const;
    invokeMock.mockResolvedValueOnce({ kind: 'asset-status-seed', result: seed } as never);

    await expect(bridge.cloud.assetStatusSeed()).resolves.toEqual(seed);
    expect(invokeMock).toHaveBeenLastCalledWith('ok:cloud:dispatch', { kind: 'asset-status-seed' });
  });

  it('refuses a status seed answer of a different discriminant', async () => {
    const bridge = await loadBridge();
    invokeMock.mockResolvedValueOnce({ kind: 'asset-reveal', result: { ok: true } } as never);

    await expect(bridge.cloud.assetStatusSeed()).rejects.toThrow('expected asset-status-seed');
  });

  it("asks for the window's local render files with no brain of its own and returns the answer", async () => {
    const bridge = await loadBridge();
    const render = {
      prefix: `ok-local-asset://${'e'.repeat(32)}/`,
      files: [
        { path: 'a.png', root: 'folder', url: `ok-local-asset://${'e'.repeat(32)}/folder/a.png` },
      ],
    } as const;
    invokeMock.mockResolvedValueOnce({ kind: 'local-render', result: render } as never);

    await expect(bridge.cloud.localRender()).resolves.toEqual(render);
    expect(invokeMock).toHaveBeenLastCalledWith('ok:cloud:dispatch', { kind: 'local-render' });

    invokeMock.mockResolvedValueOnce({ kind: 'asset-status-seed', result: [] } as never);
    await expect(bridge.cloud.localRender()).rejects.toThrow('expected local-render');
  });

  it('forwards a blocked close without the raw IPC event object', async () => {
    const bridge = await loadBridge();
    const seen: unknown[] = [];

    const unsubscribe = bridge.cloud.onCloseBlocked((event) => seen.push(event));
    const listener = eventListeners.get('ok:cloud:close-blocked')?.[0];
    expect(listener).toBeDefined();

    listener?.({ sender: 'ipc' }, { trigger: 'quit' });
    expect(seen).toEqual([{ trigger: 'quit' }]);

    unsubscribe();
    expect(eventListeners.get('ok:cloud:close-blocked')).toHaveLength(0);
  });

  it('sends only the close decision, never a window of the page choosing', async () => {
    const bridge = await loadBridge();
    invokeMock.mockResolvedValueOnce({ kind: 'close-decision', result: { ok: true } } as never);

    const input = { decision: 'leave', windowId: 42 } as { decision: 'leave' };
    await expect(bridge.cloud.decideClose(input)).resolves.toEqual({ ok: true });
    expect(invokeMock).toHaveBeenLastCalledWith('ok:cloud:dispatch', {
      kind: 'close-decision',
      decision: 'leave',
    });
  });

  it('refuses a close decision answer of a different discriminant', async () => {
    const bridge = await loadBridge();
    invokeMock.mockResolvedValueOnce({ kind: 'asset-status-seed', result: [] } as never);

    await expect(bridge.cloud.decideClose({ decision: 'stay' })).rejects.toThrow(
      'expected close-decision',
    );
  });
});

describe('preload cloud asset write', () => {
  const WRITTEN = { ok: true, path: 'notes/photo.jpg', deduped: false } as const;

  it('sends a dropped file by the path the OS gave it, never its bytes', async () => {
    const bridge = await loadBridge();
    const dropped = new File([new Uint8Array([1, 2, 3])], 'photo.png');
    osPathOfFile.set(dropped, '/Users/me/Desktop/photo.png');
    invokeMock.mockResolvedValueOnce({ kind: 'asset-write', result: WRITTEN } as never);

    await expect(
      bridge.cloud.writeAsset(dropped, { parentPath: 'notes/page', linksPage: true }),
    ).resolves.toEqual(WRITTEN);
    expect(dispatchedPayload('ok:cloud:dispatch')).toEqual({
      kind: 'asset-write',
      name: 'photo.png',
      source: { kind: 'path', path: '/Users/me/Desktop/photo.png' },
      target: { parentPath: 'notes/page', linksPage: true },
    });
  });

  it('sends a file built in the page as bytes with no path', async () => {
    const bridge = await loadBridge();
    const pasted = new File([new Uint8Array([9, 8, 7])], 'image.png');
    invokeMock.mockResolvedValueOnce({ kind: 'asset-write', result: WRITTEN } as never);

    await bridge.cloud.writeAsset(pasted, {
      parentPath: 'notes/page',
      linksPage: false,
      placement: 'parent_dir',
      folder: 'notes',
    });
    expect(dispatchedPayload('ok:cloud:dispatch')).toEqual({
      kind: 'asset-write',
      name: 'image.png',
      source: { kind: 'bytes', bytes: new Uint8Array([9, 8, 7]) },
      target: {
        parentPath: 'notes/page',
        linksPage: false,
        placement: 'parent_dir',
        folder: 'notes',
      },
    });
  });

  it('refuses a file with no path over the pasted-bytes cap before reading its bytes', async () => {
    const bridge = await loadBridge();
    const pasted = new File([new Uint8Array([9, 8, 7])], 'image.png');
    Object.defineProperty(pasted, 'size', { value: CLOUD_ASSET_WRITE_BYTES_MAX + 1 });
    const read = vi.spyOn(pasted, 'arrayBuffer');

    await expect(
      bridge.cloud.writeAsset(pasted, { parentPath: 'notes/page', linksPage: true }),
    ).resolves.toEqual({ ok: false, reason: 'too-large', maxSize: CLOUD_ASSET_WRITE_BYTES_MAX });
    expect(read).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('sends a file with no path at the pasted-bytes cap as bytes', async () => {
    const bridge = await loadBridge();
    const pasted = new File([new Uint8Array([9, 8, 7])], 'image.png');
    Object.defineProperty(pasted, 'size', { value: CLOUD_ASSET_WRITE_BYTES_MAX });
    invokeMock.mockResolvedValueOnce({ kind: 'asset-write', result: WRITTEN } as never);

    await expect(
      bridge.cloud.writeAsset(pasted, { parentPath: 'notes/page', linksPage: true }),
    ).resolves.toEqual(WRITTEN);
    expect(dispatchedPayload('ok:cloud:dispatch').source).toEqual({
      kind: 'bytes',
      bytes: new Uint8Array([9, 8, 7]),
    });
  });

  it('sends a dropped file over the pasted-bytes cap by its path', async () => {
    const bridge = await loadBridge();
    const dropped = new File([new Uint8Array([1, 2, 3])], 'clip.mp4');
    Object.defineProperty(dropped, 'size', { value: CLOUD_ASSET_WRITE_BYTES_MAX + 1 });
    osPathOfFile.set(dropped, '/Users/me/Desktop/clip.mp4');
    invokeMock.mockResolvedValueOnce({ kind: 'asset-write', result: WRITTEN } as never);

    await expect(
      bridge.cloud.writeAsset(dropped, { parentPath: 'notes/page', linksPage: true }),
    ).resolves.toEqual(WRITTEN);
    expect(dispatchedPayload('ok:cloud:dispatch').source).toEqual({
      kind: 'path',
      path: '/Users/me/Desktop/clip.mp4',
    });
  });

  it('forwards the brain the page names, the asset paths the dropping page already links, the upload limits it planned with and its reading of the attachment folder, so main can judge and place the drop', async () => {
    const bridge = await loadBridge();
    const uploadLimits = {
      maxSize: 1024,
      singlePartMaxSize: 512,
      partSize: 256,
      maxConcurrentParts: 2,
    };
    invokeMock.mockResolvedValueOnce({ kind: 'asset-write', result: WRITTEN } as never);

    const attachmentFolder = { value: 'media', source: 'chosen', canChange: true };
    await bridge.cloud.writeAsset(new File([new Uint8Array([1])], 'diagram.png'), {
      projectUrl: 'https://cloud.example/projects/w1',
      parentPath: 'notes/page',
      linksPage: true,
      linkedAssetPaths: ['notes/diagram.png', 'cover.png'],
      uploadLimits,
      attachmentFolder,
    });
    expect(dispatchedPayload('ok:cloud:dispatch').target).toEqual({
      projectUrl: 'https://cloud.example/projects/w1',
      parentPath: 'notes/page',
      linksPage: true,
      linkedAssetPaths: ['notes/diagram.png', 'cover.png'],
      uploadLimits,
      attachmentFolder,
    });
  });

  it("forwards only the path and digest of each file in the window's listing", async () => {
    const bridge = await loadBridge();
    invokeMock.mockResolvedValueOnce({ kind: 'asset-write', result: WRITTEN } as never);

    await bridge.cloud.writeAsset(new File([new Uint8Array([1])], 'diagram.png'), {
      parentPath: 'notes/page',
      linksPage: true,
      listedAssets: [
        { path: 'diagram.png', sha256: 'b'.repeat(64), assetId: 'a-1' },
        { path: 'notes/uploading.png' },
      ] as never,
    });
    expect(dispatchedPayload('ok:cloud:dispatch').target).toEqual({
      parentPath: 'notes/page',
      linksPage: true,
      listedAssets: [
        { path: 'diagram.png', sha256: 'b'.repeat(64) },
        { path: 'notes/uploading.png' },
      ],
    });
  });

  it('never forwards a path the page adds to the target', async () => {
    const bridge = await loadBridge();
    const pasted = new File([new Uint8Array([1])], 'image.png');
    invokeMock.mockResolvedValueOnce({ kind: 'asset-write', result: WRITTEN } as never);

    await bridge.cloud.writeAsset(pasted, {
      projectUrl: 'https://cloud.example/projects/w1',
      parentPath: 'notes/page',
      linksPage: true,
      uploadLimits: CLOUD_UPLOAD_LIMITS,
      path: '/Users/me/.ssh/id_rsa',
    });
    expect(Object.keys(dispatchedPayload('ok:cloud:dispatch').target as object).sort()).toEqual([
      'linksPage',
      'parentPath',
      'projectUrl',
      'uploadLimits',
    ]);
  });

  it('refuses a path string handed in place of a file and dispatches nothing', async () => {
    const bridge = await loadBridge();

    await expect(
      bridge.cloud.writeAsset('/Users/me/.ssh/id_rsa', {
        parentPath: 'notes/page',
        linksPage: true,
      }),
    ).rejects.toThrow();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('refuses a result that answers a different discriminant', async () => {
    const bridge = await loadBridge();
    invokeMock.mockResolvedValueOnce({ kind: 'account-state', result: null } as never);

    await expect(
      bridge.cloud.writeAsset(new File([new Uint8Array([1])], 'a.png'), {
        parentPath: 'p',
        linksPage: true,
      }),
    ).rejects.toThrow('expected asset-write');
  });
});

describe('preload asset write payload reaching the main-process writer', () => {
  const BRAIN = 'https://cloud.example/projects/w1';
  const JPEG = new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  ]);
  let root: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-preload-asset-write-')));
    mkdirSync(join(root, 'bound', 'notes'), { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  async function writeThroughMain(
    file: File,
    linkedAssetPaths?: readonly string[],
    onWritten: (handoff: AssetWriteHandoff) => void = () => {},
    pageId?: string,
    intake?: 'clipboard_paste',
  ): Promise<unknown> {
    const bridge = await loadBridge();
    invokeMock.mockResolvedValueOnce({ kind: 'asset-write', result: { ok: false } } as never);
    await bridge.cloud.writeAsset(file, {
      projectUrl: BRAIN,
      parentPath: 'notes/page',
      linksPage: true,
      uploadLimits: CLOUD_UPLOAD_LIMITS,
      ...(pageId === undefined ? {} : { pageId }),
      ...(linkedAssetPaths === undefined ? {} : { linkedAssetPaths }),
      ...(intake === undefined ? {} : { intake }),
    });
    const writer = createAssetWriter({
      writeRoot: () => ({
        kind: 'folder',
        folder: join(root, 'bound'),
        projectDir: join(root, 'bound'),
      }),
      isBound: () => true,
      rememberAttachmentFolder: () => './',
      publisher: createAssetPublisher(),
      onWritten,
    });
    return writer.write(BRAIN, dispatchedPayload('ok:cloud:dispatch'));
  }

  it("the page's document id crosses to the hand-off main gives the daemon", async () => {
    const handed: AssetWriteHandoff[] = [];

    await expect(
      writeThroughMain(new File([JPEG], 'shot.jpg'), undefined, (h) => handed.push(h), 'doc-9'),
    ).resolves.toEqual({ ok: true, path: 'notes/shot.jpg', deduped: false });

    expect(handed.map((handoff) => uploadNowHandoff(handoff))).toEqual([
      expect.objectContaining({
        relPath: 'notes/shot.jpg',
        pagePath: 'notes/page',
        pageId: 'doc-9',
      }),
    ]);
  });

  it('a dropped file the OS resolved is copied from its own path', async () => {
    const onDisk = join(root, 'photo.png');
    writeFileSync(onDisk, JPEG);
    const dropped = new File([new Uint8Array([0])], 'photo.png');
    osPathOfFile.set(dropped, onDisk);

    await expect(writeThroughMain(dropped)).resolves.toEqual({
      ok: true,
      path: 'notes/photo.png',
      deduped: false,
    });
    expect(new Uint8Array(readFileSync(join(root, 'bound', 'notes', 'photo.png')))).toEqual(JPEG);
  });

  it("a paste's clipboard intake crosses to main, which names the file before it writes it", async () => {
    const pasted = await writeThroughMain(
      new File([JPEG], 'image.png'),
      undefined,
      () => {},
      undefined,
      'clipboard_paste',
    );

    expect(pasted).toMatchObject({
      ok: true,
      path: expect.stringMatching(/^notes\/pasted-\d{8}-\d{6}\.jpg$/),
    });
    expect(dispatchedPayload('ok:cloud:dispatch')).toMatchObject({
      target: { intake: 'clipboard_paste' },
    });
  });

  it('a drop named like a file the page already links lands under the next free name', async () => {
    await expect(
      writeThroughMain(new File([JPEG], 'shot.jpg'), ['notes/shot.jpg']),
    ).resolves.toEqual({ ok: true, path: 'notes/shot-1.jpg', deduped: false });
    expect(new Uint8Array(readFileSync(join(root, 'bound', 'notes', 'shot-1.jpg')))).toEqual(JPEG);
  });

  it("a staged drop named like a file in the window's listing lands under the next free name", async () => {
    const bridge = await loadBridge();
    invokeMock.mockResolvedValueOnce({ kind: 'asset-write', result: { ok: false } } as never);
    mkdirSync(join(root, 'staged', 'notes'), { recursive: true });
    await bridge.cloud.writeAsset(new File([JPEG], 'shot.jpg'), {
      projectUrl: BRAIN,
      parentPath: 'notes/page',
      linksPage: true,
      uploadLimits: CLOUD_UPLOAD_LIMITS,
      listedAssets: [{ path: 'notes/shot.jpg', sha256: 'a'.repeat(64) }, { path: 'notes/b.jpg' }],
    });
    const writer = createAssetWriter({
      writeRoot: () => ({
        kind: 'staging',
        folder: join(root, 'staged'),
        projectDir: join(root, 'staged'),
      }),
      rememberAttachmentFolder: () => './',
      publisher: createAssetPublisher(),
      onWritten: () => {},
    });

    await expect(writer.write(BRAIN, dispatchedPayload('ok:cloud:dispatch'))).resolves.toEqual({
      ok: true,
      path: 'notes/shot-1.jpg',
      deduped: false,
    });
  });

  it('a pasted file is written from the bytes the page holds', async () => {
    await expect(writeThroughMain(new File([JPEG], 'shot.jpg'))).resolves.toEqual({
      ok: true,
      path: 'notes/shot.jpg',
      deduped: false,
    });
    expect(new Uint8Array(readFileSync(join(root, 'bound', 'notes', 'shot.jpg')))).toEqual(JPEG);
  });
});

describe('preload cloud asset remove and reveal', () => {
  it.each(['removeAsset', 'revealAsset'] as const)(
    '%s forwards only the relative path under its own discriminant',
    async (method) => {
      const bridge = await loadBridge();
      const kind = method === 'removeAsset' ? 'asset-remove' : 'asset-reveal';
      invokeMock.mockResolvedValueOnce({ kind, result: { ok: true } } as never);

      await expect(
        bridge.cloud[method]({
          relPath: 'notes/photo.png',
          projectUrl: 'https://cloud.example/projects/other',
          path: '/Users/me/.ssh/id_rsa',
        }),
      ).resolves.toEqual({ ok: true });
      expect(dispatchedPayload('ok:cloud:dispatch')).toEqual({ kind, relPath: 'notes/photo.png' });
    },
  );

  it.each(['removeAsset', 'revealAsset'] as const)(
    '%s refuses a result that answers a different discriminant',
    async (method) => {
      const bridge = await loadBridge();
      invokeMock.mockResolvedValueOnce({ kind: 'asset-write', result: { ok: true } } as never);

      await expect(bridge.cloud[method]({ relPath: 'notes/photo.png' })).rejects.toThrow(
        method === 'removeAsset' ? 'expected asset-remove' : 'expected asset-reveal',
      );
    },
  );
});

describe('preload cloud synced reveal and open', () => {
  it.each([
    [
      'revealSyncedItem',
      'synced-reveal',
      { kind: 'document', documentPath: 'plans/roadmap', folder: '/Users/me/.ssh' },
      { kind: 'document', documentPath: 'plans/roadmap' },
    ],
    [
      'revealSyncedItem',
      'synced-reveal',
      { kind: 'folder', relPath: 'plans', projectUrl: 'https://cloud.example/projects/other' },
      { kind: 'folder', relPath: 'plans' },
    ],
    ['revealSyncedItem', 'synced-reveal', { kind: 'root', path: '/' }, { kind: 'root' }],
    [
      'openSyncedFile',
      'synced-open',
      { kind: 'asset', relPath: 'report.docx', documentPath: 'other' },
      { kind: 'asset', relPath: 'report.docx' },
    ],
  ] as const)(
    '%s forwards only the item fields of its kind under %s',
    async (method, kind, item, forwarded) => {
      const bridge = await loadBridge();
      invokeMock.mockResolvedValueOnce({ kind, result: { ok: true } } as never);

      await expect(bridge.cloud[method](item)).resolves.toEqual({ ok: true });
      expect(dispatchedPayload('ok:cloud:dispatch')).toEqual({ kind, item: forwarded });
    },
  );

  it.each([
    ['revealSyncedItem', 'expected synced-reveal'],
    ['openSyncedFile', 'expected synced-open'],
  ] as const)(
    '%s refuses a result that answers a different discriminant',
    async (method, error) => {
      const bridge = await loadBridge();
      invokeMock.mockResolvedValueOnce({ kind: 'asset-reveal', result: { ok: true } } as never);

      await expect(bridge.cloud[method]({ kind: 'asset', relPath: 'shot.png' })).rejects.toThrow(
        error,
      );
    },
  );
});

describe('preload cloud asset retry', () => {
  it('forwards only the relative path under its own discriminant and returns main’s answer', async () => {
    const bridge = await loadBridge();
    invokeMock.mockResolvedValueOnce({
      kind: 'asset-retry',
      result: { ok: false, reason: 'not-stuck', message: 'This file is not held.' },
    } as never);

    await expect(
      bridge.cloud.retryAsset({
        relPath: 'notes/photo.png',
        projectUrl: 'https://cloud.example/projects/other',
      } as never),
    ).resolves.toEqual({ ok: false, reason: 'not-stuck', message: 'This file is not held.' });
    expect(dispatchedPayload('ok:cloud:dispatch')).toEqual({
      kind: 'asset-retry',
      relPath: 'notes/photo.png',
    });
  });

  it('refuses a result that answers a different discriminant', async () => {
    const bridge = await loadBridge();
    invokeMock.mockResolvedValueOnce({ kind: 'asset-remove', result: { ok: true } } as never);

    await expect(bridge.cloud.retryAsset({ relPath: 'notes/photo.png' })).rejects.toThrow(
      'expected asset-retry',
    );
  });
});

describe('preload cloud asset link lease', () => {
  it('forwards only the brain, the action, the relative path and the page, and main takes that payload as a lease', async () => {
    const bridge = await loadBridge();
    invokeMock.mockResolvedValueOnce({ kind: 'asset-link-lease', result: { ok: true } } as never);

    await expect(
      bridge.cloud.leaseAssetLink({
        projectUrl: 'https://cloud.example/projects/w1',
        action: 'take',
        relPath: 'notes/photo.png',
        parentPath: 'notes.md',
        path: '/Users/me/.ssh/id_rsa',
      }),
    ).resolves.toEqual({ ok: true });
    const payload = dispatchedPayload('ok:cloud:dispatch');
    expect(payload).toEqual({
      kind: 'asset-link-lease',
      projectUrl: 'https://cloud.example/projects/w1',
      action: 'take',
      relPath: 'notes/photo.png',
      parentPath: 'notes.md',
    });

    const forwarded: string[] = [];
    const leases = createAssetLinkLeases({
      lease: (brainUrl, lease) =>
        forwarded.push(`${brainUrl} ${lease.relPath} ${lease.documentPath}`),
      release: () => {},
    });
    const sender = Object.assign(new EventEmitter(), { id: 3 });
    expect(leases.decide(sender, 'https://cloud.example/projects/w1', payload)).toEqual({
      ok: true,
    });
    expect(forwarded).toEqual(['https://cloud.example/projects/w1 notes/photo.png notes.md']);
  });

  it('refuses a lease answer of a different discriminant', async () => {
    const bridge = await loadBridge();
    invokeMock.mockResolvedValueOnce({ kind: 'asset-remove', result: { ok: true } } as never);

    await expect(
      bridge.cloud.leaseAssetLink({
        action: 'release',
        relPath: 'notes/photo.png',
        parentPath: 'notes.md',
      }),
    ).rejects.toThrow('expected asset-link-lease');
  });
});

describe('preload asset remove and reveal payloads reaching the main-process actions', () => {
  const BRAIN = 'https://cloud.example/projects/w1';
  let root: string;
  let revealed: string[];
  let drops: PendingDrops;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-preload-asset-files-')));
    mkdirSync(join(root, 'bound', 'notes'), { recursive: true });
    writeFileSync(join(root, 'bound', 'notes', 'photo.png'), 'bytes');
    revealed = [];
    drops = pendingDrops();
    drops.pending(BRAIN, 'notes/photo.png', 'bytes');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  async function dispatchedFor(
    method: 'removeAsset' | 'revealAsset',
  ): Promise<Record<string, unknown>> {
    const bridge = await loadBridge();
    const kind = method === 'removeAsset' ? 'asset-remove' : 'asset-reveal';
    invokeMock.mockResolvedValueOnce({ kind, result: { ok: true } } as never);
    await bridge.cloud[method]({ relPath: 'notes/photo.png' });
    return dispatchedPayload('ok:cloud:dispatch');
  }

  function actions() {
    return createAssetFileActions({
      roots: () => [{ kind: 'folder', folder: join(root, 'bound') }],
      showItemInFolder: (absolutePath) => revealed.push(absolutePath),
      removeGate: drops.gate,
    });
  }

  it('a remove from the page deletes that file in the bound folder', async () => {
    const payload = await dispatchedFor('removeAsset');

    await expect(actions().remove(BRAIN, payload)).resolves.toEqual({ ok: true });
    expect(existsSync(join(root, 'bound', 'notes', 'photo.png'))).toBe(false);
  });

  it('a reveal from the page shows that file in the bound folder', async () => {
    const payload = await dispatchedFor('revealAsset');

    await expect(actions().reveal(BRAIN, payload)).resolves.toEqual({ ok: true });
    expect(revealed).toEqual([join(root, 'bound', 'notes', 'photo.png')]);
  });
});

describe('preload synced reveal and open payloads reaching the main-process actions', () => {
  const BRAIN = 'https://cloud.example/projects/w1';
  const WINDOW = 7;
  let root: string;
  let revealed: string[];
  let opened: string[];

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-preload-synced-')));
    mkdirSync(join(root, 'bound', 'plans'), { recursive: true });
    writeFileSync(join(root, 'bound', 'plans', 'Roadmap.mdx'), '# roadmap');
    revealed = [];
    opened = [];
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function actions() {
    return createSyncedFileActions({
      resolver: createSyncedItemResolver({
        windows: {
          cloudWindowSpec: (id) =>
            id === WINDOW
              ? {
                  origin: 'https://cloud.example',
                  projectId: 'w1',
                  projectUrl: BRAIN,
                  issuer: 'https://cloud.example',
                  projectName: 'Team notes',
                }
              : null,
        },
        folderBindings: {
          syncedLocation: async (brainUrl, item) =>
            brainUrl === BRAIN && item.kind === 'document' && item.documentPath === 'plans/roadmap'
              ? {
                  kind: 'synced',
                  folder: join(root, 'bound'),
                  relPath: 'plans/Roadmap.mdx',
                  entry: 'file',
                }
              : { kind: 'not-in-folder' },
        },
        backgroundHost: { status: () => 'running', onStatus: () => () => undefined },
        logger: { info: () => undefined, warn: () => undefined },
      }),
      stagingAreas: [],
      showItemInFolder: (absolutePath) => revealed.push(absolutePath),
      openSafely: (folder, relPath) =>
        openAssetSafely(
          {
            projectPath: folder,
            platform: process.platform,
            openPath: async (canonical) => {
              opened.push(canonical);
              return '';
            },
          },
          relPath,
        ),
    });
  }

  it("a reveal and an open from the page act on the document's synced copy", async () => {
    const bridge = await loadBridge();
    const roadmap = { kind: 'document', documentPath: 'plans/roadmap' };
    invokeMock.mockResolvedValueOnce({ kind: 'synced-reveal', result: { ok: true } } as never);
    await bridge.cloud.revealSyncedItem(roadmap);
    invokeMock.mockResolvedValueOnce({ kind: 'synced-open', result: { ok: true } } as never);
    await bridge.cloud.openSyncedFile(roadmap);
    const [revealPayload, openPayload] = invokeMock.mock.calls
      .filter((c) => c[0] === 'ok:cloud:dispatch')
      .map((c) => c[1]);

    await expect(actions().reveal(WINDOW, revealPayload)).resolves.toEqual({
      result: { ok: true },
    });
    await expect(actions().open(WINDOW, openPayload)).resolves.toEqual({ result: { ok: true } });
    expect(revealed).toEqual([join(root, 'bound', 'plans', 'Roadmap.mdx')]);
    expect(opened).toEqual([join(root, 'bound', 'plans', 'Roadmap.mdx')]);
  });
});

describe("preload synced reveal and open reaching main's dispatch handler", () => {
  const BRAIN = 'https://cloud.example/projects/w1';
  const WINDOW = 7;
  const DISPATCH = {
    revealSyncedItem: { request: 'synced-reveal', handler: 'syncedReveal' },
    openSyncedFile: { request: 'synced-open', handler: 'syncedOpen' },
  } as const;
  type PageCall = (item: unknown) => Promise<unknown>;
  let root: string;
  let bound: string;
  let asked: SyncedItem[];
  let revealed: string[];
  let opened: string[];

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-preload-synced-dispatch-')));
    bound = join(root, 'bound');
    mkdirSync(join(bound, 'plans'), { recursive: true });
    writeFileSync(join(bound, 'plans', 'Roadmap.mdx'), '# roadmap');
    writeFileSync(join(bound, 'plans', 'brief.docx'), 'synced bytes');
    asked = [];
    revealed = [];
    opened = [];
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function synced(relPath: string, entry: 'file' | 'folder'): SyncedLocation {
    return { kind: 'synced', folder: bound, relPath, entry };
  }

  function agentAnswer(item: SyncedItem): SyncedLocation {
    if (item.kind === 'root') return synced('', 'folder');
    if (item.kind === 'document' && item.documentPath === 'plans/roadmap') {
      return synced('plans/Roadmap.mdx', 'file');
    }
    if (item.kind === 'asset' && item.relPath === 'plans/brief.docx') {
      return synced('plans/brief.docx', 'file');
    }
    if (item.kind === 'folder' && item.relPath === 'plans') return synced('plans', 'folder');
    return { kind: 'not-in-folder' };
  }

  async function pageCloud(): Promise<Record<keyof typeof DISPATCH, PageCall>> {
    const bridge = await loadBridge();
    const syncedFiles = createSyncedFileActions({
      resolver: createSyncedItemResolver({
        windows: {
          cloudWindowSpec: (id) =>
            id === WINDOW
              ? {
                  origin: 'https://cloud.example',
                  projectId: 'w1',
                  projectUrl: BRAIN,
                  issuer: 'https://cloud.example',
                  projectName: 'Team notes',
                }
              : null,
        },
        folderBindings: {
          syncedLocation: async (brainUrl, item) => {
            asked.push(item);
            return brainUrl === BRAIN ? agentAnswer(item) : { kind: 'not-bound' };
          },
        },
        backgroundHost: { status: () => 'running', onStatus: () => () => undefined },
        logger: { info: () => undefined, warn: () => undefined },
      }),
      stagingAreas: [],
      showItemInFolder: (absolutePath) => revealed.push(absolutePath),
      openSafely: (folder, relPath) =>
        openAssetSafely(
          {
            projectPath: folder,
            platform: process.platform,
            openPath: async (canonical) => {
              opened.push(canonical);
              return '';
            },
          },
          relPath,
        ),
    });
    const teardown = registerCloudIpc(
      { cloudWindowSpec: () => null },
      cloudIpcTestDeps(windowCloudServer, { syncedFiles }),
    );
    onTestFinished(() => {
      teardown();
      invokeMock.mockReset();
      invokeMock.mockImplementation(() => Promise.resolve({ ok: true }));
    });
    invokeMock.mockImplementation((async (channel: string, ...args: unknown[]) => {
      const handler = mainHandlers.get(channel);
      if (handler === undefined) throw new Error(`main does not handle ${channel}`);
      return structuredClone(await handler({ sender: { id: WINDOW } }, ...structuredClone(args)));
    }) as never);
    logged.length = 0;
    return bridge.cloud;
  }

  it.each([
    ['revealSyncedItem', 'null', null, 'item:invalid_union'],
    ['revealSyncedItem', 'undefined', undefined, 'item:invalid_union'],
    ['openSyncedFile', 'null', null, 'item:invalid_union'],
    ['openSyncedFile', 'undefined', undefined, 'item:invalid_union'],
    [
      'openSyncedFile',
      'a folder',
      { kind: 'folder', relPath: 'plans/brief.docx' },
      'item:invalid_union',
    ],
    ['openSyncedFile', 'the folder root', { kind: 'root' }, 'item:invalid_union'],
    [
      'openSyncedFile',
      'an unknown kind',
      { kind: 'project', relPath: 'plans/brief.docx' },
      'item:invalid_union',
    ],
    ['openSyncedFile', 'no kind', { relPath: 'plans/brief.docx' }, 'item:invalid_union'],
    ['openSyncedFile', 'a string', 'plans/brief.docx', 'item:invalid_union'],
    [
      'revealSyncedItem',
      'an unknown kind',
      { kind: 'project', relPath: 'plans/brief.docx' },
      'item:invalid_union',
    ],
    ['revealSyncedItem', 'no kind', { relPath: 'plans/brief.docx' }, 'item:invalid_union'],
    ['revealSyncedItem', 'a string', 'plans/brief.docx', 'item:invalid_union'],
    [
      'revealSyncedItem',
      'an asset path a megabyte long',
      { kind: 'asset', relPath: 'a'.repeat(1_000_000) },
      'item.relPath:too_big',
    ],
    [
      'openSyncedFile',
      'a document name a megabyte long',
      { kind: 'document', documentPath: 'a'.repeat(1_000_000) },
      'item.documentPath:too_big',
    ],
    [
      'revealSyncedItem',
      'an asset whose path is a function',
      { kind: 'asset', relPath: () => 'plans/brief.docx' },
      'item:invalid_union',
    ],
    [
      'revealSyncedItem',
      'a document whose name is a function',
      { kind: 'document', documentPath: () => 'plans/roadmap' },
      'item:invalid_union',
    ],
    [
      'revealSyncedItem',
      'a folder whose path is a function',
      { kind: 'folder', relPath: () => 'plans' },
      'item:invalid_union',
    ],
    [
      'openSyncedFile',
      'a document whose name is a function',
      { kind: 'document', documentPath: () => 'plans/roadmap' },
      'item:invalid_union',
    ],
    [
      'openSyncedFile',
      'an asset whose path is a function',
      { kind: 'asset', relPath: () => 'plans/brief.docx' },
      'item:invalid_union',
    ],
    [
      'revealSyncedItem',
      'an asset whose path is a promise',
      { kind: 'asset', relPath: Promise.resolve('plans/brief.docx') },
      'item:invalid_union',
    ],
    [
      'openSyncedFile',
      'a document whose name is a promise',
      { kind: 'document', documentPath: Promise.resolve('plans/roadmap') },
      'item:invalid_union',
    ],
  ] as const)(
    "%s given %s from the page resolves as an invalid request that main's dispatch handler logs, before the agent is asked",
    async (method, _label, item, fields) => {
      const cloud = await pageCloud();

      await expect(cloud[method](item)).resolves.toEqual({ ok: false, reason: 'invalid-request' });
      expect(asked).toEqual([]);
      expect(revealed).toEqual([]);
      expect(opened).toEqual([]);
      expect(logged).toEqual([
        {
          level: 'warn',
          data: {
            request: DISPATCH[method].request,
            fields,
            channel: 'ok:cloud:dispatch',
            handler: DISPATCH[method].handler,
            reason: 'invalid-request',
          },
          message: 'IPC error: ok:cloud:dispatch — invalid-request',
        },
      ]);
    },
  );

  it('a reveal and an open from the page that carry fields of other kinds act on the synced copy, and main asks the agent with only their own fields', async () => {
    const cloud = await pageCloud();

    await expect(
      cloud.revealSyncedItem({
        kind: 'document',
        documentPath: 'plans/roadmap',
        folder: '/Users/me/.ssh',
      }),
    ).resolves.toEqual({ ok: true });
    await expect(
      cloud.revealSyncedItem({
        kind: 'folder',
        relPath: 'plans',
        projectUrl: 'https://cloud.example/projects/other',
      }),
    ).resolves.toEqual({ ok: true });
    await expect(cloud.revealSyncedItem({ kind: 'root', path: '/' })).resolves.toEqual({
      ok: true,
    });
    await expect(
      cloud.openSyncedFile({ kind: 'asset', relPath: 'plans/brief.docx', documentPath: 'other' }),
    ).resolves.toEqual({ ok: true });
    expect(asked).toEqual([
      { kind: 'document', documentPath: 'plans/roadmap' },
      { kind: 'folder', relPath: 'plans' },
      { kind: 'root' },
      { kind: 'asset', relPath: 'plans/brief.docx' },
    ]);
    expect(revealed).toEqual([join(bound, 'plans', 'Roadmap.mdx'), join(bound, 'plans'), bound]);
    expect(opened).toEqual([join(bound, 'plans', 'brief.docx')]);
    expect(logged).toEqual([]);
  });
});

describe('preload update dispatch marshalling', () => {
  const echoKind = (_channel: unknown, request: unknown) =>
    Promise.resolve({ kind: (request as { kind: string }).kind, ok: true });

  it('sends each update method as its own dispatch kind', async () => {
    const bridge = await loadBridge();
    for (let i = 0; i < 4; i++) invokeMock.mockImplementationOnce(echoKind as never);

    await bridge.update.relaunchNow();
    await bridge.update.checkNow();
    await bridge.update.dismissWhatsNew('0.3.1');
    await bridge.update.dismissDownloaded('0.3.2');

    expect(invokeMock.mock.calls).toEqual([
      ['ok:update:dispatch', { kind: 'relaunch-now' }],
      ['ok:update:dispatch', { kind: 'check-now' }],
      ['ok:update:dispatch', { kind: 'whats-new-dismiss', version: '0.3.1' }],
      ['ok:update:dispatch', { kind: 'downloaded-dismiss', version: '0.3.2' }],
    ]);
  });

  it('rejects a reply whose kind does not match the request', async () => {
    const bridge = await loadBridge();
    invokeMock.mockResolvedValueOnce({ kind: 'check-now' } as never);

    await expect(bridge.update.relaunchNow()).rejects.toThrow(
      'ok:update:dispatch: expected relaunch-now, got check-now',
    );
  });

  it('passes an update recovery refusal to the renderer as a typed result', async () => {
    const bridge = await loadBridge();
    invokeMock.mockResolvedValueOnce({
      kind: 'relaunch-now',
      ok: false,
      reason: 'cloud-recovery-held',
    } as never);
    await expect(bridge.update.relaunchNow()).resolves.toEqual({
      ok: false,
      reason: 'cloud-recovery-held',
    });
  });

  it('returns an invocation failure to the person who requested a check', async () => {
    const bridge = await loadBridge();
    invokeMock.mockRejectedValueOnce(new Error('endpoint closed'));
    await expect(bridge.update.checkNow()).rejects.toThrow('endpoint closed');
  });
});

it('folder suggestions and explicit destinations use the existing cloud dispatch', async () => {
  const bridge = await loadBridge();
  invokeMock.mockResolvedValueOnce({
    kind: 'suggest-folder',
    result: { ok: true, folder: '/home/test/OpenKnowledge/Team/Notes', source: 'default' },
  } as never);
  await expect(
    bridge.cloud.suggestFolder({ projectUrl: 'https://cloud.example/projects/w1' }),
  ).resolves.toMatchObject({ source: 'default' });
  expect(invokeMock).toHaveBeenLastCalledWith('ok:cloud:dispatch', {
    kind: 'suggest-folder',
    brainUrl: 'https://cloud.example/projects/w1',
  });
  invokeMock.mockResolvedValueOnce({
    kind: 'bind-folder',
    result: { ok: true, folder: '/home/test/OpenKnowledge/Team/Notes' },
  } as never);
  await bridge.cloud.bindFolder({
    projectUrl: 'https://cloud.example/projects/w1',
    folder: '/home/test/OpenKnowledge/Team/Notes',
  });
  expect(invokeMock).toHaveBeenLastCalledWith('ok:cloud:dispatch', {
    kind: 'bind-folder',
    brainUrl: 'https://cloud.example/projects/w1',
    folder: '/home/test/OpenKnowledge/Team/Notes',
  });
});

it.each([undefined, { kind: 'get-folder-state', result: null }])(
  'a malformed suggestion dispatch reply rejects instead of posing as host skew: %j',
  async (reply) => {
    const bridge = await loadBridge();
    invokeMock.mockResolvedValueOnce(reply as never);
    await expect(
      bridge.cloud.suggestFolder({ projectUrl: 'https://cloud.example/projects/w1' }),
    ).rejects.toThrow('expected suggest-folder');
  },
);

it('a typed unavailable host suggestion reaches the legacy picker flow unchanged', async () => {
  const bridge = await loadBridge();
  invokeMock.mockResolvedValueOnce({
    kind: 'suggest-folder',
    result: { ok: false, reason: 'unavailable' },
  } as never);
  await expect(
    bridge.cloud.suggestFolder({ projectUrl: 'https://cloud.example/projects/w1' }),
  ).resolves.toEqual({ ok: false, reason: 'unavailable' });
});

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function emit(channel: string, payload: unknown): void {
  for (const listener of eventListeners.get(channel) ?? []) listener({}, payload);
}

function drainMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('preload members of shell windows reach their channels', () => {
  const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
  const brainId = issued(parseDeviceBrainId(BRAIN_ID));
  const cloudBrain = {
    host: 'cloud' as const,
    server: issued(parseCloudServer('https://app.example')),
    brainId: issued(parseCloudBrainId(BRAIN_ID)),
  };
  const origin = 'http://127.0.0.1:52011';
  const failure = { kind: 'could-not-start', message: 'Timed out.' } as const;
  const target = {
    kind: 'brain',
    brain: cloudBrain,
    destination: { kind: 'thread', thread: 't1' },
  };

  it.each<{
    readonly member: string;
    readonly call: (bridge: BridgeProbe) => Promise<unknown>;
    readonly sent: readonly unknown[];
    readonly answer: unknown;
    readonly returns: unknown;
  }>([
    {
      member: 'localBrains.open',
      call: (bridge) => bridge.localBrains.open({ waiterId: 'w1', brainId, stopHolder: true }),
      sent: [
        'ok:local-brains:dispatch',
        { kind: 'open', waiterId: 'w1', brainId: BRAIN_ID, stopHolder: true },
      ],
      answer: { kind: 'open', result: { kind: 'ready', origin } },
      returns: { kind: 'ready', origin },
    },
    {
      member: 'localBrains.leave',
      call: (bridge) => bridge.localBrains.leave({ waiterId: 'w1' }),
      sent: ['ok:local-brains:dispatch', { kind: 'leave', waiterId: 'w1' }],
      answer: { kind: 'leave', result: null },
      returns: undefined,
    },
    {
      member: 'localBrains.cancel',
      call: (bridge) => bridge.localBrains.cancel({ waiterId: 'w1' }),
      sent: ['ok:local-brains:dispatch', { kind: 'cancel', waiterId: 'w1' }],
      answer: { kind: 'cancel', result: null },
      returns: undefined,
    },
    {
      member: 'localBrains.openFolder',
      call: (bridge) =>
        bridge.localBrains.openFolder({ waiterId: 'w2', startAt: '/Users/someone/x' }),
      sent: [
        'ok:local-brains:dispatch',
        { kind: 'open-folder', waiterId: 'w2', startAt: '/Users/someone/x' },
      ],
      answer: { kind: 'open-folder', result: { kind: 'dismissed' } },
      returns: { kind: 'dismissed' },
    },
    {
      member: 'localBrains.createFromFolder',
      call: (bridge) =>
        bridge.localBrains.createFromFolder({
          waiterId: 'w4',
          selection: { id: 'pick-1' },
          name: 'Notes',
          workspaceId: 'org-acme',
          uploadConsent: false,
        }),
      sent: [
        'ok:local-brains:dispatch',
        {
          kind: 'create-from-folder',
          waiterId: 'w4',
          selection: { id: 'pick-1' },
          name: 'Notes',
          workspaceId: 'org-acme',
          uploadConsent: false,
        },
      ],
      answer: { kind: 'create-from-folder', result: { kind: 'refused', reason: 'try-again' } },
      returns: { kind: 'refused', reason: 'try-again' },
    },
    {
      member: 'localBrains.create',
      call: (bridge) =>
        bridge.localBrains.create({
          waiterId: 'w3',
          parent: '/Users/someone',
          name: 'Notes',
          initialName: 'Notes',
          editors: ['claude'],
        }),
      sent: [
        'ok:local-brains:dispatch',
        {
          kind: 'create',
          waiterId: 'w3',
          parent: '/Users/someone',
          name: 'Notes',
          initialName: 'Notes',
          editors: ['claude'],
        },
      ],
      answer: { kind: 'create', result: { kind: 'failed', failure } },
      returns: { kind: 'failed', failure },
    },
    {
      member: 'localBrains.checkCreate',
      call: (bridge) => bridge.localBrains.checkCreate({ parent: '/Users/someone', name: 'Notes' }),
      sent: [
        'ok:local-brains:dispatch',
        { kind: 'check-create', parent: '/Users/someone', name: 'Notes' },
      ],
      answer: { kind: 'check-create', result: { kind: 'target-not-empty' } },
      returns: { kind: 'target-not-empty' },
    },
    {
      member: 'localBrains.revealFolder',
      call: (bridge) => bridge.localBrains.revealFolder({ brainId }),
      sent: ['ok:local-brains:dispatch', { kind: 'reveal-folder', brainId: BRAIN_ID }],
      answer: { kind: 'reveal-folder', result: 'not-found' },
      returns: 'not-found',
    },
    {
      member: 'localBrains.deleteBrain',
      call: (bridge) => bridge.localBrains.deleteBrain({ brainId, moveFolderToTrash: true }),
      sent: [
        'ok:local-brains:dispatch',
        { kind: 'delete', brainId: BRAIN_ID, moveFolderToTrash: true },
      ],
      answer: {
        kind: 'delete',
        result: {
          kind: 'refused',
          refusal: {
            reason: 'not-deleted',
            folder: { path: '/notes', outcome: 'moved_to_trash' },
            message: 'The brain store is held.',
          },
        },
      },
      returns: {
        kind: 'refused',
        refusal: {
          reason: 'not-deleted',
          folder: { path: '/notes', outcome: 'moved_to_trash' },
          message: 'The brain store is held.',
        },
      },
    },
    {
      member: 'shellWindow.report',
      call: (bridge) =>
        bridge.shellWindow.report({
          view: { kind: 'brain', brain: { host: 'device', brainId }, name: 'Notes' },
          toasts: null,
        }),
      sent: [
        'ok:shell-window:dispatch',
        {
          kind: 'report',
          view: { kind: 'brain', brain: { host: 'device', brainId: BRAIN_ID }, name: 'Notes' },
          toasts: null,
        },
      ],
      answer: { kind: 'report', result: null },
      returns: undefined,
    },
    {
      member: 'landing.takeStartTarget',
      call: (bridge) => bridge.landing.takeStartTarget(),
      sent: ['ok:landing:dispatch', { kind: 'take-target' }],
      answer: { kind: 'take-target', result: target },
      returns: target,
    },
    {
      member: 'landing.openWindow',
      call: (bridge) =>
        bridge.landing.openWindow({
          brain: cloudBrain,
          destination: { kind: 'doc', path: storedDocumentPath('plans.md') },
        }),
      sent: [
        'ok:landing:dispatch',
        {
          kind: 'open-window',
          brain: cloudBrain,
          destination: { kind: 'doc', path: storedDocumentPath('plans.md') },
        },
      ],
      answer: { kind: 'open-window', result: null },
      returns: undefined,
    },
    {
      member: 'landing.targetNotFollowed',
      call: (bridge) => bridge.landing.targetNotFollowed(4),
      sent: ['ok:landing:dispatch', { kind: 'target-not-followed', delivery: 4 }],
      answer: { kind: 'target-not-followed', result: null },
      returns: undefined,
    },
    {
      member: 'landing.brainDeleted',
      call: (bridge) => bridge.landing.brainDeleted({ brain: { host: 'device', brainId } }),
      sent: [
        'ok:landing:dispatch',
        { kind: 'brain-deleted', brain: { host: 'device', brainId: BRAIN_ID } },
      ],
      answer: { kind: 'brain-deleted', result: null },
      returns: undefined,
    },
    {
      member: 'landing.recentBrains',
      call: (bridge) => bridge.landing.recentBrains(),
      sent: ['ok:landing:dispatch', { kind: 'recent-brains' }],
      answer: {
        kind: 'recent-brains',
        result: [{ brain: cloudBrain, name: 'Wiki', folder: null }],
      },
      returns: [{ brain: cloudBrain, name: 'Wiki', folder: null }],
    },
    {
      member: 'landing.forgetRecent',
      call: (bridge) => bridge.landing.forgetRecent({ brain: { host: 'device', brainId } }),
      sent: [
        'ok:landing:dispatch',
        { kind: 'forget-recent', brain: { host: 'device', brainId: BRAIN_ID } },
      ],
      answer: { kind: 'forget-recent', result: null },
      returns: undefined,
    },
    {
      member: 'landing.land',
      call: (bridge) => bridge.landing.land(target),
      sent: ['ok:landing:dispatch', { kind: 'land', target }],
      answer: { kind: 'land', result: null },
      returns: undefined,
    },
    {
      member: 'account.signIn',
      call: (bridge) => bridge.account.signIn({ signInId: 's1' }),
      sent: ['ok:account:dispatch', { kind: 'sign-in', signInId: 's1' }],
      answer: { kind: 'sign-in', result: { kind: 'refused', refusal: 'account-deactivated' } },
      returns: { kind: 'refused', refusal: 'account-deactivated' },
    },
    {
      member: 'account.stopWaitingForSignIn',
      call: (bridge) => bridge.account.stopWaitingForSignIn({ signInId: 's1' }),
      sent: ['ok:account:dispatch', { kind: 'stop-waiting-for-sign-in', signInId: 's1' }],
      answer: { kind: 'stop-waiting-for-sign-in', result: null },
      returns: undefined,
    },
    {
      member: 'account.signOut',
      call: (bridge) => bridge.account.signOut({ pending: 'discard' }),
      sent: ['ok:account:dispatch', { kind: 'sign-out', pending: 'discard' }],
      answer: { kind: 'sign-out', result: { kind: 'signed-out', serverConfirmed: false } },
      returns: { kind: 'signed-out', serverConfirmed: false },
    },
    {
      member: 'account.signOutPending',
      call: (bridge) => bridge.account.signOutPending(),
      sent: ['ok:account:dispatch', { kind: 'sign-out-pending' }],
      answer: { kind: 'sign-out-pending', result: { pending: 2, uploading: 1, online: true } },
      returns: { pending: 2, uploading: 1, online: true },
    },
    {
      member: 'loneFile.session',
      call: (bridge) => bridge.loneFile.session(),
      sent: ['ok:lone-file:session'],
      answer: null,
      returns: null,
    },
    {
      member: 'shell.showAssetMenu',
      call: (bridge) =>
        bridge.shell.showAssetMenu({ relPath: 'photo.jpg', title: 'photo.jpg', kind: 'image' }),
      sent: [
        'ok:shell:show-asset-menu',
        { relPath: 'photo.jpg', title: 'photo.jpg', kind: 'image' },
      ],
      answer: 'open-linked-file',
      returns: 'open-linked-file',
    },
    {
      member: 'loneFile.openLink',
      call: (bridge) => bridge.loneFile.openLink({ text: '../budget.md', kind: 'markdown' }),
      sent: ['ok:lone-file:open-link', { text: '../budget.md', kind: 'markdown' }],
      answer: 'not-found',
      returns: 'not-found',
    },
  ])(
    '$member sends its request and answers what main answers',
    async ({ call, sent, answer, returns }) => {
      const bridge = await loadBridge();
      invokeMock.mockResolvedValueOnce(answer as never);

      await expect(call(bridge)).resolves.toEqual(returns);
      expect(invokeMock.mock.lastCall).toEqual(sent);
    },
  );

  it('an answer for another request is refused, not passed on as this one’s', async () => {
    const bridge = await loadBridge();
    invokeMock.mockResolvedValueOnce({ kind: 'cancel', result: null } as never);

    await expect(bridge.localBrains.open({ waiterId: 'w1', brainId })).rejects.toThrow(
      'ok:local-brains:dispatch: expected open, got cancel',
    );
  });

  it.each([
    {
      member: 'localBrains.onOpenEvent',
      channel: 'ok:local-brains:open-event',
      subscribe: (bridge: BridgeProbe, listener: (payload: unknown) => void) =>
        bridge.localBrains.onOpenEvent(listener),
      payload: { kind: 'identified', waiterId: 'w2', brainId: BRAIN_ID },
    },
    {
      member: 'landing.onTarget',
      channel: 'ok:landing:target',
      subscribe: (bridge: BridgeProbe, listener: (payload: unknown) => void) =>
        bridge.landing.onTarget(listener),
      payload: { target, delivery: 1 },
    },
  ])(
    '$member delivers what main sends until it is unsubscribed',
    async ({ channel, subscribe, payload }) => {
      const bridge = await loadBridge();
      const received: unknown[] = [];
      const stop = subscribe(bridge, (event) => received.push(event));

      emit(channel, payload);
      stop();
      emit(channel, payload);

      expect(received).toEqual([payload]);
    },
  );
});

describe('the local endpoint’s value in a window', () => {
  const AVAILABLE = {
    state: 'available',
    endpoint: {
      origin: 'https://127.0.0.1:50443',
      capability: 'a'.repeat(43),
      offersStartAtLogin: true,
    },
  } as const;

  it('asks main nothing until the page reads it', async () => {
    await loadBridge();

    expect(
      invokeMock.mock.calls.filter(([channel]) => channel === 'ok:shell-window:dispatch'),
    ).toEqual([]);
  });

  it('answers none yet, asks main once, and tells subscribers when main answers', async () => {
    const bridge = await loadBridge();
    const read = Promise.withResolvers<unknown>();
    invokeMock.mockReturnValueOnce(read.promise as never);
    const source = bridge.shellWindow.localEndpoint;
    const notified = vi.fn();

    source.subscribe(notified);
    expect(notified).not.toHaveBeenCalled();
    expect(source.current()).toEqual({ state: 'none-yet' });
    read.resolve({ kind: 'local-endpoint', result: AVAILABLE });
    await drainMicrotasks();

    expect(notified).toHaveBeenCalledTimes(1);
    expect(source.current()).toEqual(AVAILABLE);
    expect(invokeMock.mock.calls).toEqual([
      ['ok:shell-window:dispatch', { kind: 'local-endpoint' }],
    ]);
  });

  it('keeps a value main pushed over the answer to a read that arrives after it', async () => {
    const bridge = await loadBridge();
    const read = Promise.withResolvers<unknown>();
    invokeMock.mockReturnValueOnce(read.promise as never);
    const source = bridge.shellWindow.localEndpoint;
    const notified = vi.fn();
    source.subscribe(notified);

    emit('ok:shell-window:local-endpoint', AVAILABLE);
    read.resolve({ kind: 'local-endpoint', result: { state: 'none-yet' } });
    await drainMicrotasks();

    expect(notified).toHaveBeenCalledTimes(1);
    expect(source.current()).toEqual(AVAILABLE);
  });

  it('passes each later push to subscribers until they unsubscribe', async () => {
    const bridge = await loadBridge();
    invokeMock.mockReturnValueOnce(new Promise(() => {}) as never);
    const source = bridge.shellWindow.localEndpoint;
    const notified = vi.fn();
    const stop = source.subscribe(notified);

    emit('ok:shell-window:local-endpoint', AVAILABLE);
    expect(source.current()).toEqual(AVAILABLE);
    stop();
    emit('ok:shell-window:local-endpoint', { state: 'unavailable' });

    expect(notified).toHaveBeenCalledTimes(1);
    expect(source.current()).toEqual({ state: 'unavailable' });
  });
});

describe('preload background-host window actions reaching the app main process', () => {
  async function pageOverHost(platform: 'linux' | 'win32' | 'darwin') {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-preload-host-')));
    const launches: DetachedLaunchRequest[] = [];
    const revealed: string[] = [];
    const ran: (readonly [string, readonly string[]])[] = [];
    const host = startCloudBackgroundHost({
      home,
      version: 'test',
      run: async (file, args) => {
        ran.push([file, args]);
        return true;
      },
      launch: {
        platform,
        isPackaged: false,
        channel: 'cloud',
        execPath: join(home, 'OpenKnowledge Cloud'),
        cliMjsPath: '/x/cli.mjs',
        env: { PATH: '/usr/bin' },
      },
      forkDetachedLauncher: () => ({
        once: () => undefined,
        postMessage: (request) => launches.push(request),
        kill: () => true,
      }),
      showItemInFolder: (path) => revealed.push(path),
      iconSetting: { read: () => false, subscribe: () => () => undefined },
      answers: {
        promptFolder: async () => null,
        confirmSeedFolder: async () => false,
        updateFromCli: async () => null,
      },
      appBindings: () => [],
      mirrorBindings: () => undefined,
      currentPrincipal: () => null,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      startWaitMs: 0,
    });
    onTestFinished(() => {
      host.close();
      rmSync(home, { recursive: true, force: true });
    });
    await host.attach();
    const bridge = await loadBridge();
    const teardown = registerCloudIpc(
      { cloudWindowSpec: () => null },
      cloudIpcTestDeps(windowCloudServer, { backgroundHost: host }),
    );
    onTestFinished(() => {
      teardown();
      invokeMock.mockReset();
      invokeMock.mockImplementation(() => Promise.resolve({ ok: true }));
    });
    invokeMock.mockImplementation((async (channel: string, ...args: unknown[]) => {
      const handler = mainHandlers.get(channel);
      if (handler === undefined) throw new Error(`main does not handle ${channel}`);
      return structuredClone(await handler({ sender: { id: 7 } }, ...structuredClone(args)));
    }) as never);
    return { backgroundHost: bridge.cloud.backgroundHost, launches, revealed, ran, home };
  }

  it('Show log from a page reveals the log file the background process writes to, whatever path the page passes', async () => {
    const { backgroundHost, launches, revealed } = await pageOverHost('linux');
    const [launch] = launches;
    if (launch === undefined) throw new Error('the app never started its background process');

    await expect(
      backgroundHost.showLog(join(tmpdir(), 'somewhere-else', 'notes.md')),
    ).resolves.toBeUndefined();

    expect(revealed).toEqual([launch.logPath]);
  });

  it('a page asking where the icon lives gets the answer for the system the app runs on', async () => {
    const { backgroundHost } = await pageOverHost('win32');

    await expect(backgroundHost.iconPlace()).resolves.toBe('tray');
  });

  it.skipIf(process.platform !== 'darwin')(
    'Open System Settings from a page on a Mac runs the app’s login-item tool to open the Login Items pane',
    async () => {
      const { backgroundHost, ran, home } = await pageOverHost('darwin');
      await expect(backgroundHost.openLoginItemsSettings?.()).resolves.toBeUndefined();
      expect(ran.filter(([, args]) => args.includes('open-settings'))).toEqual([
        [join(home, 'login-item'), ['open-settings']],
      ]);
    },
  );
});

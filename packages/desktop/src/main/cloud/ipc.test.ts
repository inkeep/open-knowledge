import { EventEmitter } from 'node:events';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import type { BackgroundHostStatus } from '@inkeep/openknowledge-core/desktop-bridge';
import { CloudBrainIdentitySchema } from '@inkeep/openknowledge-core/names';
import { serveMethodRelay } from '@inkeep/openknowledge-core/server';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import type {
  FolderBindingManager,
  SyncedEntry,
  SyncedItem,
  SyncedLocation,
} from '@inkeep/openknowledge-daemon/bindings';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { runningAsRoot } from '../../../../../test-support/capabilities.test-helper.ts';
import { restrictFilePermissions } from '../../../../../test-support/file-permissions.test-helper.ts';
import type { CloudSignOutPending } from '../../shared/bridge-contract.ts';
import type { CloudDispatchRequest, CloudDispatchResult } from '../../shared/ipc-channels.ts';
import type { AppWindowId } from '../app-windows/registry.ts';
import { openAssetSafely } from '../asset-allowlist.ts';
import type { LocalEndpointRead as HostEndpointRead } from '../background/client/host-client.ts';
import { brainId, CLOUD_SERVER, cloudBrainRef } from '../landing/references.test-helper.ts';
import { installWithStandIns } from '../window-states/shell-window-main.test-helper.ts';
import { type PendingDrops, pendingDrops } from './asset-drops.test-helper.ts';
import { type AssetFileActions, createAssetFileActions } from './asset-file-actions.ts';
import { type AssetLinkLeases, createAssetLinkLeases } from './asset-link-leases.ts';
import { createAssetPublisher } from './asset-publish.ts';
import { type AssetStatusRelay, createAssetStatusRelay } from './asset-status-relay.ts';
import { type AssetWriteHandoff, type AssetWriter, createAssetWriter } from './asset-write.ts';
import {
  type CloseGuardWindow,
  type CloudCloseGuard,
  installCloudCloseGuard,
} from './close-guard.ts';
import type { CloudIpcDeps } from './ipc.ts';
import { createLocalOnlyFiles, type LocalOnlyFiles } from './local-only-files.ts';
import { createShownCloudWindows } from './shown-cloud-windows.ts';
import { createSyncedFileActions, type SyncedFileActions } from './synced-file-actions.ts';
import { createSyncedItemResolver } from './synced-item-resolver.ts';
import type { CloudWindowLookup, CloudWindowSpec } from './types.ts';

const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
const removed: string[] = [];
const logged = vi.hoisted(
  () => [] as { level: string; data: Record<string, unknown>; message: string }[],
);

vi.mock('../desktop-logger.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../desktop-logger.ts')>();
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
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    },
    removeHandler: (channel: string) => {
      removed.push(channel);
      handlers.delete(channel);
    },
  },
}));

const { registerCloudIpc, brainDisplayName, senderIsMainFrame, broadcastCloudFolderState } =
  await import('./ipc.ts');

const BRAIN = 'https://cloud.example/projects/11111111-1111-4111-8111-111111111111';
const CLOUD_WINDOW = 7;
const LOCAL_WINDOW = 8;
const HOME_WINDOW = 9;
const UNTRUSTED_SENDER = 10;
const APP_WINDOWS = new Set([CLOUD_WINDOW, LOCAL_WINDOW, HOME_WINDOW]);
const ACCOUNT = { origin: 'https://cloud.example', status: 'signed-in' } as const;
const SIGNED_OUT = {
  account: { origin: 'https://cloud.example', status: 'signed-out' },
  outcome: 'complete',
  uploadsKept: false,
} as const;
const BRAIN_ID = '11111111-1111-4111-8111-111111111111';
const SAFETY_STATUS = {
  bindingId: 'binding-1',
  generation: 4,
  phase: 'paused',
  holds: [{ kind: 'root-missing', since: 1, detail: { cause: 'absent' } }],
  rescanRequired: false,
} as const;
const COVERAGE_REVISION = 'e'.repeat(64);
const ASSET_WRITER_NOT_UNDER_TEST: AssetWriter = {
  write: async () => {
    throw new Error('asset-write is not under test here');
  },
};
const ASSET_FILES_NOT_UNDER_TEST: AssetFileActions = {
  remove: async () => {
    throw new Error('asset-remove is not under test here');
  },
  reveal: async () => {
    throw new Error('asset-reveal is not under test here');
  },
};
const SYNCED_FILES_NOT_UNDER_TEST: SyncedFileActions = {
  reveal: async () => {
    throw new Error('synced-reveal is not under test here');
  },
  open: async () => {
    throw new Error('synced-open is not under test here');
  },
};
const ASSET_STATUS_NOT_UNDER_TEST: Pick<AssetStatusRelay, 'seed'> = {
  seed: () => {
    throw new Error('asset-status-seed is not under test here');
  },
};
const ASSET_LINK_LEASES_NOT_UNDER_TEST: AssetLinkLeases = {
  decide: () => {
    throw new Error('asset-link-lease is not under test here');
  },
};
const CLOSE_GUARD_NOT_UNDER_TEST: Pick<CloudCloseGuard, 'decide'> = {
  decide: () => {
    throw new Error('close-decision is not under test here');
  },
};

const LOCAL_RENDER = {
  prefix: `ok-local-asset://${'d'.repeat(32)}/`,
  files: [
    {
      path: 'shot.png',
      root: 'staging',
      url: `ok-local-asset://${'d'.repeat(32)}/staging/shot.png`,
    },
  ],
} as const;

function localRenderOf(webContentsId: number) {
  return Promise.resolve(webContentsId === CLOUD_WINDOW ? LOCAL_RENDER : null);
}

function spec(brainName: string): CloudWindowSpec {
  return {
    origin: 'https://cloud.example',
    projectId: BRAIN_ID,
    projectUrl: BRAIN,
    issuer: 'https://issuer.example',
    projectName: brainName,
  };
}

interface Rig {
  calls: string[];
  pending: { value: CloudSignOutPending };
  runtime: CloudWindowLookup;
  folderBindings: FolderBindingManager;
  dispatch: (
    request: CloudDispatchRequest,
    sender?: number | { readonly id: number },
  ) => Promise<CloudDispatchResult>;
  folderListener: ((event: unknown) => void) | null;
  broadcasts: unknown[];
  warnings: Array<{ readonly data: Record<string, unknown>; readonly message: string }>;
  teardown: () => void;
}

function makeRig(
  brainName = 'Team notes',
  assetWriter: AssetWriter = ASSET_WRITER_NOT_UNDER_TEST,
  assetFiles: AssetFileActions = ASSET_FILES_NOT_UNDER_TEST,
  assetStatus: Pick<AssetStatusRelay, 'seed'> = ASSET_STATUS_NOT_UNDER_TEST,
  closeGuard: Pick<CloudCloseGuard, 'decide'> = CLOSE_GUARD_NOT_UNDER_TEST,
  assetLinkLeases: AssetLinkLeases = ASSET_LINK_LEASES_NOT_UNDER_TEST,
  backgroundHost?: CloudIpcDeps['backgroundHost'],
  syncedFiles: SyncedFileActions = SYNCED_FILES_NOT_UNDER_TEST,
  folderBranchRequests: CloudIpcDeps['folderBranchRequests'] = {
    answer: () => {
      throw new Error('branch answers are not under test');
    },
  },
  localOnlyFiles?: LocalOnlyFiles,
  windowStatus: CloudIpcDeps['windowStatus'] = null,
  cloudOrigin: string | null = ACCOUNT.origin,
): Rig {
  const calls: string[] = [];
  const pending = { value: { pending: 0, uploading: 0, online: true } as CloudSignOutPending };
  const broadcasts: unknown[] = [];
  const warnings: Rig['warnings'] = [];
  let folderListener: ((event: unknown) => void) | null = null;

  const runtime: CloudWindowLookup = {
    cloudWindowSpec: (webContentsId) => (webContentsId === CLOUD_WINDOW ? spec(brainName) : null),
  };

  const folderBindings = {
    bind: async (boundUrl: string, name: string) => {
      calls.push(`bind:${boundUrl}:${name}`);
      return { ok: true, folder: '/Users/me/Notes' } as const;
    },
    remove: async (url, _requestId, confirmedFolder) => {
      calls.push(`remove:${url}:${confirmedFolder}`);
      return { ok: true };
    },
    turnOff: async () => {
      calls.push('unbind');
      return { ok: true };
    },
    change: async () => {
      calls.push('change-folder');
      return { ok: true, folder: '/Users/me/Notes' } as const;
    },
    openFolder: async () => {
      calls.push('open-folder');
      return { ok: true } as const;
    },
    getState: () => {
      calls.push('get-folder-state');
      return null;
    },
    onState: (listener: (event: never) => void) => {
      folderListener = listener as unknown as (event: unknown) => void;
      return () => {
        folderListener = null;
      };
    },
    resumeForBrain: async () => {},
    retryDoc: async (boundUrl: string, documentPath: string) => {
      calls.push(`retry-doc:${boundUrl}:${documentPath}`);
      return { ok: true } as const;
    },
    retryAsset: async (boundUrl: string, relPath: string) => {
      calls.push(`retry-asset:${boundUrl}:${relPath}`);
      return { ok: true } as const;
    },
    repairDoc: async (boundUrl: string, documentPath: string) => {
      calls.push(`repair-doc:${boundUrl}:${documentPath}`);
      return { ok: true } as const;
    },
    resolveDoc: async (
      _brainUrl: string,
      documentPath: string,
      resolution: unknown,
      revision?: string,
    ) => {
      calls.push(
        `resolve-doc:${documentPath}:${JSON.stringify(resolution)}:${revision ?? '(none)'}`,
      );
      return { ok: true } as const;
    },
    conflictContent: async (_brainUrl: string, documentPath: string) => {
      calls.push(`conflict-content:${documentPath}`);
      return null;
    },
    history: async () => {
      calls.push('history');
      return [];
    },
    repairFolder: async () => {
      calls.push('repair-folder');
      return { ok: true } as const;
    },
    retryFolder: async () => {
      calls.push('retry-folder');
    },
    markSeen: async () => {
      calls.push('mark-seen');
    },
    dismissActivity: async (boundUrl: string, rowId: string) => {
      calls.push(`dismiss-activity:${boundUrl}:${rowId}`);
    },
    safetyStatus: async (boundUrl: string) => {
      calls.push(`safety-status:${boundUrl}`);
      return { ok: true, status: SAFETY_STATUS } as const;
    },
    reconnectRoot: async (boundUrl: string, expect: unknown) => {
      calls.push(`reconnect-root:${boundUrl}:${JSON.stringify(expect)}`);
      return { ok: true, status: SAFETY_STATUS } as const;
    },
    confirmRootReplacement: async (boundUrl: string, expect: unknown) => {
      calls.push(`confirm-root-replacement:${boundUrl}:${JSON.stringify(expect)}`);
      return { ok: true, status: SAFETY_STATUS } as const;
    },
    reenableFolder: async (boundUrl: string, expect: unknown) => {
      calls.push(`reenable-folder:${boundUrl}:${JSON.stringify(expect)}`);
      return { ok: true, status: SAFETY_STATUS } as const;
    },
    retiredFolders: async (boundUrl: string) => {
      calls.push(`retired-folders:${boundUrl}`);
      return [];
    },
    gitCoverage: async (boundUrl: string) => {
      calls.push(`git-coverage:${boundUrl}`);
      return { ok: false, reason: 'root-unavailable', message: 'missing', status: SAFETY_STATUS };
    },
    confirmGitCoverage: async (boundUrl: string, request: unknown) => {
      calls.push(`confirm-git-coverage:${boundUrl}:${JSON.stringify(request)}`);
      return { ok: true, status: SAFETY_STATUS, policyRevision: 1 } as const;
    },
    ...Object.fromEntries(
      [
        'reviewStatus',
        'reviewPage',
        'reviewRefresh',
        'reviewKeepPaused',
        'reviewResume',
        'reviewApprove',
        'reviewReject',
        'reviewItemContent',
        'stageConflictChoice',
        'unstageConflictChoice',
      ].map((method) => [
        method,
        async (boundUrl: string, request: unknown) => {
          calls.push(`${method}:${boundUrl}:${JSON.stringify(request)}`);
          return { ok: true, method };
        },
      ]),
    ),
    stopAll: async () => {},
    dispose: () => {},
  } as unknown as FolderBindingManager;

  const brain = CloudBrainIdentitySchema.parse({
    host: 'cloud',
    server: ACCOUNT.origin,
    brainId: BRAIN_ID,
  });
  const teardown = registerCloudIpc(runtime, {
    shownCloudBrain: (id) =>
      id === CLOUD_WINDOW ? { brain, reportedAccountId: 'acct_one', name: brainName } : null,
    signedInAccountOn: () => 'acct_one',
    broadcastFolderState: (event) => broadcasts.push(event),
    folderBindings,
    assetWriter,
    assetFiles,
    syncedFiles,
    assetStatus,
    localRender: localRenderOf,
    assetLinkLeases,
    logger: { warn: (data, message) => warnings.push({ data, message }) },
    closeGuard,
    agentsEndpoint: async () => ({ brainId: null, endpoint: null }),
    agentsCatalog: async () => ({
      agents: [],
      stale: false,
      registryUnreachable: false,
      maxThreads: 8,
    }),
    cloudOrigin: () => cloudOrigin,
    ...(backgroundHost ? { backgroundHost } : {}),
    windowStatus,
    broadcastBackgroundHost: (status) => broadcasts.push(status),
    folderBranchRequests,
    ...(localOnlyFiles ? { localOnlyFiles } : {}),
    convert: {
      preview: async () => {
        throw new Error('convert-preview is not under test here');
      },
      start: async () => {
        throw new Error('convert-start is not under test here');
      },
      status: () => {
        throw new Error('convert-status is not under test here');
      },
      stop: async () => {
        throw new Error('convert-stop is not under test here');
      },
      dismiss: async () => {
        throw new Error('convert-dismiss is not under test here');
      },
      resume: async () => {
        throw new Error('convert-resume is not under test here');
      },
      release: async (boundUrl) => {
        calls.push(`convert-release:${boundUrl}`);
        return { ok: true, folder: null };
      },
    },
    account: {
      isAppWindow: (event) => APP_WINDOWS.has(event.sender.id),
      state: async () => {
        calls.push('account.state');
        return ACCOUNT;
      },
      signOut: async (choice) => {
        calls.push(`account.signOut:${choice}`);
        return SIGNED_OUT;
      },
      signOutPending: async () => {
        calls.push('account.signOutPending');
        return pending.value;
      },
    },
  });

  const handler = handlers.get('ok:cloud:dispatch');
  if (handler === undefined) throw new Error('ok:cloud:dispatch was not registered');

  return {
    calls,
    pending,
    runtime,
    folderBindings,
    dispatch: (request, sender = CLOUD_WINDOW) =>
      Promise.resolve(
        handler(
          {
            sender: Object.assign(typeof sender === 'number' ? { id: sender } : sender, {
              mainFrame: { frameTreeNodeId: 1 },
            }),
            senderFrame: { frameTreeNodeId: 1 },
          },
          request,
        ) as Promise<CloudDispatchResult>,
      ),
    get folderListener() {
      return folderListener;
    },
    broadcasts,
    warnings,
    teardown,
  };
}

beforeEach(() => {
  handlers.clear();
  removed.length = 0;
});

describe('projectDisplayName', () => {
  test('names a brain by the id at the end of its address', () => {
    expect(brainDisplayName(BRAIN)).toBe('11111111-1111-4111-8111-111111111111');
  });
});

describe('ok:cloud:dispatch folder kinds', () => {
  test('bind-folder passes the display name the picker should default to', async () => {
    const rig = makeRig();

    await expect(rig.dispatch({ kind: 'bind-folder', brainUrl: BRAIN })).resolves.toEqual({
      kind: 'bind-folder',
      result: { ok: true, folder: '/Users/me/Notes' },
    });
    expect(rig.calls).toContain(`bind:${BRAIN}:Team notes`);
  });

  test('folder removal relays the shown brain and returns its result', async () => {
    const rig = makeRig();
    await expect(
      rig.dispatch({ kind: 'folder-remove', brainUrl: BRAIN, confirmedFolder: '/chosen' }),
    ).resolves.toEqual({
      kind: 'folder-remove',
      result: { ok: true },
    });
    expect(rig.calls).toContain(`remove:${BRAIN}:/chosen`);
  });

  test('unbind-folder, open-folder and get-folder-state answer their own discriminant', async () => {
    const rig = makeRig();

    await expect(rig.dispatch({ kind: 'unbind-folder', brainUrl: BRAIN })).resolves.toEqual({
      kind: 'unbind-folder',
      result: { ok: true },
    });
    await expect(rig.dispatch({ kind: 'open-folder', brainUrl: BRAIN })).resolves.toEqual({
      kind: 'open-folder',
      result: { ok: true },
    });
    await expect(rig.dispatch({ kind: 'get-folder-state', brainUrl: BRAIN })).resolves.toEqual({
      kind: 'get-folder-state',
      result: null,
    });
  });
});

describe('ok:cloud:dispatch recovery kinds', () => {
  test('each recovery kind answers its own discriminant on the one dispatch channel', async () => {
    const rig = makeRig();

    await expect(
      rig.dispatch({ kind: 'folder-retry-doc', brainUrl: BRAIN, path: 'a.md' }),
    ).resolves.toEqual({ kind: 'folder-retry-doc', result: { ok: true } });
    await expect(
      rig.dispatch({ kind: 'folder-repair-doc', brainUrl: BRAIN, path: 'a.md' }),
    ).resolves.toEqual({ kind: 'folder-repair-doc', result: { ok: true } });
    await expect(
      rig.dispatch({
        kind: 'folder-resolve-doc',
        brainUrl: BRAIN,
        path: 'plan.md',
        resolution: { strategy: 'mine' },
      }),
    ).resolves.toEqual({ kind: 'folder-resolve-doc', result: { ok: true } });
    await expect(
      rig.dispatch({ kind: 'folder-conflict-content', brainUrl: BRAIN, path: 'plan.md' }),
    ).resolves.toEqual({ kind: 'folder-conflict-content', result: null });
    await expect(rig.dispatch({ kind: 'folder-history', brainUrl: BRAIN })).resolves.toEqual({
      kind: 'folder-history',
      result: [],
    });
    await expect(rig.dispatch({ kind: 'folder-repair', brainUrl: BRAIN })).resolves.toEqual({
      kind: 'folder-repair',
      result: { ok: true },
    });
    await expect(rig.dispatch({ kind: 'folder-retry', brainUrl: BRAIN })).resolves.toEqual({
      kind: 'folder-retry',
      result: null,
    });
    await expect(rig.dispatch({ kind: 'folder-mark-seen', brainUrl: BRAIN })).resolves.toEqual({
      kind: 'folder-mark-seen',
      result: null,
    });
  });

  test('a malformed dismiss is refused before the manager, and another brain is refused before it is parsed', async () => {
    const rig = makeRig();
    const loose = (request: Record<string, unknown>) =>
      rig.dispatch(request as unknown as CloudDispatchRequest);

    for (const request of [
      { kind: 'folder-dismiss-activity', brainUrl: '  ', rowId: 'a7' },
      { kind: 'folder-dismiss-activity', brainUrl: 42, rowId: 'a7' },
      { kind: 'folder-dismiss-activity', brainUrl: BRAIN, rowId: 42 },
      { kind: 'folder-dismiss-activity', brainUrl: BRAIN, rowId: ' ' },
      { kind: 'folder-dismiss-activity', brainUrl: BRAIN, rowId: 'a'.repeat(65) },
      { kind: 'folder-dismiss-activity', brainUrl: BRAIN },
    ])
      await expect(loose(request)).rejects.toThrow('That folder sync request is not valid.');
    await expect(
      loose({
        kind: 'folder-dismiss-activity',
        brainUrl: 'https://cloud.example/projects/22222222-2222-4222-8222-222222222222',
        rowId: 42,
      }),
    ).rejects.toThrow('only access');

    expect(rig.calls).toEqual([]);
  });

  test('dismissing an activity row reaches the manager with the brain and the row', async () => {
    const rig = makeRig();
    await expect(
      rig.dispatch({ kind: 'folder-dismiss-activity', brainUrl: BRAIN, rowId: 'a7' }),
    ).resolves.toEqual({ kind: 'folder-dismiss-activity', result: null });
    expect(rig.calls).toEqual([`dismiss-activity:${BRAIN}:a7`]);
  });

  test('the document and resolution reach the manager unchanged', async () => {
    const rig = makeRig();

    await rig.dispatch({ kind: 'folder-retry-doc', brainUrl: BRAIN, path: 'notes/a.md' });
    await rig.dispatch({
      kind: 'folder-resolve-doc',
      brainUrl: BRAIN,
      path: 'plan.md',
      resolution: { strategy: 'content', content: '# merged' },
    });

    expect(rig.calls).toContain(`retry-doc:${BRAIN}:notes/a.md`);
    expect(rig.calls).toContain(
      'resolve-doc:plan.md:{"strategy":"content","content":"# merged"}:(none)',
    );
  });

  test('the revision the conflict was read at reaches the manager', async () => {
    const rig = makeRig();

    await rig.dispatch({
      kind: 'folder-resolve-doc',
      brainUrl: BRAIN,
      path: 'plan.md',
      resolution: { strategy: 'mine' },
      revision: 'r7',
    });

    expect(rig.calls).toContain('resolve-doc:plan.md:{"strategy":"mine"}:r7');
  });
});

describe('ok:cloud:dispatch folder review and staging kinds', () => {
  const REVISION = 'f'.repeat(64);
  const EXPECTATION = { brainUrl: BRAIN, bindingId: 'binding-1', generation: 4 } as const;
  const EXACT = { ...EXPECTATION, reviewId: 'review-1', revision: REVISION } as const;
  const INVALID_REVIEW = {
    ok: false,
    reason: 'invalid-request',
    message: 'That folder sync request is not valid.',
    status: null,
    review: null,
    staleReasons: [],
    missingVariants: [],
  };

  test.each([
    'convert-release',
    'bind-folder',
    'unbind-folder',
    'folder-remove',
    'open-folder',
    'get-folder-state',
    'folder-retry-doc',
    'folder-repair-doc',
    'folder-resolve-doc',
    'folder-conflict-content',
    'folder-history',
    'folder-repair',
    'folder-retry',
    'folder-change',
    'folder-mark-seen',
    'folder-dismiss-activity',
    'folder-safety-status',
    'folder-retired',
    'folder-git-coverage',
    'folder-reconnect',
    'folder-confirm-replacement',
    'folder-reenable',
    'folder-confirm-branches',
    'folder-review-status',
    'folder-review-page',
    'folder-review-refresh',
    'folder-review-keep-paused',
    'folder-review-resume',
    'folder-review-approve',
    'folder-review-reject',
    'folder-review-item',
    'folder-stage-choice',
    'folder-unstage-choice',
  ] as const)('%s refuses another brain and a window without a brain', async (kind) => {
    const rig = makeRig();
    const fields = {
      ...EXACT,
      confirmedFolder: '/chosen',
      issuer: 'https://issuer.example',
      cursor: null,
      itemKey: 'op-1',
      conflictId: 'notes/plan',
      conflictRevision: 'r3',
      path: 'plan.md',
      rowId: 'a7',
      resolution: { strategy: 'mine' as const },
      strategy: 'mine' as const,
      coverageRevision: COVERAGE_REVISION,
      selections: [],
      kind,
    };
    await expect(
      rig.dispatch({
        ...fields,
        brainUrl: 'https://cloud.example/projects/22222222-2222-4222-8222-222222222222',
      }),
    ).rejects.toThrow('only access');
    await expect(rig.dispatch(fields, LOCAL_WINDOW)).rejects.toThrow('only access');
    await expect(rig.dispatch(fields, HOME_WINDOW)).rejects.toThrow('only access');
    expect(rig.calls).toEqual([]);
    await expect(rig.dispatch(fields)).resolves.toHaveProperty('kind', kind);
    expect(rig.calls).toHaveLength(1);
  });

  test('each review and staging kind reaches its manager method with exactly the validated fields', async () => {
    const rig = makeRig();
    const cases: [CloudDispatchRequest, string, Record<string, unknown>][] = [
      [
        { kind: 'folder-review-status', ...EXPECTATION },
        'reviewStatus',
        { bindingId: 'binding-1', generation: 4 },
      ],
      [
        { kind: 'folder-review-page', ...EXPECTATION, revision: REVISION, cursor: null },
        'reviewPage',
        { bindingId: 'binding-1', generation: 4, revision: REVISION, cursor: null },
      ],
      [
        { kind: 'folder-review-refresh', ...EXPECTATION },
        'reviewRefresh',
        { bindingId: 'binding-1', generation: 4 },
      ],
      [
        { kind: 'folder-review-keep-paused', ...EXPECTATION },
        'reviewKeepPaused',
        { bindingId: 'binding-1', generation: 4 },
      ],
      [
        { kind: 'folder-review-resume', ...EXACT },
        'reviewResume',
        { bindingId: 'binding-1', generation: 4, reviewId: 'review-1', revision: REVISION },
      ],
      [
        { kind: 'folder-review-approve', ...EXACT },
        'reviewApprove',
        { bindingId: 'binding-1', generation: 4, reviewId: 'review-1', revision: REVISION },
      ],
      [
        { kind: 'folder-review-reject', ...EXACT },
        'reviewReject',
        { bindingId: 'binding-1', generation: 4, reviewId: 'review-1', revision: REVISION },
      ],
      [
        { kind: 'folder-review-item', ...EXACT, itemKey: 'op-1' },
        'reviewItemContent',
        {
          bindingId: 'binding-1',
          generation: 4,
          reviewId: 'review-1',
          revision: REVISION,
          itemKey: 'op-1',
        },
      ],
      [
        {
          kind: 'folder-stage-choice',
          ...EXPECTATION,
          conflictId: 'notes/plan',
          conflictRevision: 'r3',
          strategy: 'content',
          manualContent: '# merged',
        },
        'stageConflictChoice',
        {
          bindingId: 'binding-1',
          generation: 4,
          conflictId: 'notes/plan',
          conflictRevision: 'r3',
          strategy: 'content',
          manualContent: '# merged',
        },
      ],
      [
        { kind: 'folder-unstage-choice', ...EXPECTATION, conflictId: 'notes/plan' },
        'unstageConflictChoice',
        { bindingId: 'binding-1', generation: 4, conflictId: 'notes/plan' },
      ],
    ];
    for (const [request, method, fields] of cases) {
      await expect(rig.dispatch(request)).resolves.toEqual({
        kind: request.kind,
        result: { ok: true, method },
      });
      expect(rig.calls.at(-1)).toBe(`${method}:${BRAIN}:${JSON.stringify(fields)}`);
    }
  });

  test('a malformed review or staging request answers a typed refusal and never reaches the manager', async () => {
    const rig = makeRig();
    const loose = (request: Record<string, unknown>) =>
      rig.dispatch(request as unknown as CloudDispatchRequest);

    await expect(
      loose({ kind: 'folder-review-status', ...EXPECTATION, generation: -1 }),
    ).resolves.toEqual({ kind: 'folder-review-status', result: INVALID_REVIEW });
    await expect(
      loose({ kind: 'folder-review-approve', ...EXACT, revision: 'latest' }),
    ).resolves.toEqual({ kind: 'folder-review-approve', result: INVALID_REVIEW });
    await expect(
      loose({ kind: 'folder-review-resume', ...EXPECTATION, revision: REVISION }),
    ).resolves.toEqual({ kind: 'folder-review-resume', result: INVALID_REVIEW });
    await expect(
      loose({ kind: 'folder-review-page', ...EXPECTATION, cursor: 'c'.repeat(200) }),
    ).resolves.toEqual({ kind: 'folder-review-page', result: INVALID_REVIEW });
    await expect(loose({ kind: 'folder-review-item', ...EXACT, itemKey: ' ' })).resolves.toEqual({
      kind: 'folder-review-item',
      result: {
        ok: false,
        reason: 'invalid-request',
        message: 'That folder sync request is not valid.',
      },
    });
    const invalidStage = {
      ok: false,
      reason: 'invalid-request',
      message: 'That folder sync request is not valid.',
      status: null,
    };
    await expect(
      loose({
        kind: 'folder-stage-choice',
        ...EXPECTATION,
        conflictId: 'notes/plan',
        conflictRevision: 'r3',
        strategy: 'content',
      }),
    ).resolves.toEqual({ kind: 'folder-stage-choice', result: invalidStage });
    await expect(
      loose({
        kind: 'folder-stage-choice',
        ...EXPECTATION,
        conflictId: 'notes/plan',
        conflictRevision: 'r3',
        strategy: 'force',
      }),
    ).resolves.toEqual({ kind: 'folder-stage-choice', result: invalidStage });
    await expect(loose({ kind: 'folder-unstage-choice', ...EXPECTATION })).resolves.toEqual({
      kind: 'folder-unstage-choice',
      result: invalidStage,
    });

    expect(rig.calls).toEqual([]);
  });
});

describe('ok:cloud:dispatch folder safety kinds', () => {
  const EXPECTATION = { brainUrl: BRAIN, bindingId: 'binding-1', generation: 4 } as const;
  const BRANCHES = {
    brainUrl: BRAIN,
    bindingId: 'binding-1',
    generation: 4,
    coverageRevision: COVERAGE_REVISION,
    selections: [{ coverageRoot: '', branchRef: 'refs/heads/work' }],
  } as const;
  const INVALID = {
    ok: false,
    reason: 'invalid-request',
    message: 'That folder sync request is not valid.',
    status: null,
  };

  test('each safety kind reaches its manager method with the binding id and generation', async () => {
    const rig = makeRig();

    await expect(rig.dispatch({ kind: 'folder-safety-status', brainUrl: BRAIN })).resolves.toEqual({
      kind: 'folder-safety-status',
      result: { ok: true, status: SAFETY_STATUS },
    });
    for (const kind of [
      'folder-reconnect',
      'folder-confirm-replacement',
      'folder-reenable',
    ] as const)
      await expect(rig.dispatch({ kind, ...EXPECTATION })).resolves.toEqual({
        kind,
        result: { ok: true, status: SAFETY_STATUS },
      });
    await expect(rig.dispatch({ kind: 'folder-retired', brainUrl: BRAIN })).resolves.toEqual({
      kind: 'folder-retired',
      result: [],
    });
    await expect(rig.dispatch({ kind: 'folder-git-coverage', brainUrl: BRAIN })).resolves.toEqual({
      kind: 'folder-git-coverage',
      result: {
        ok: false,
        reason: 'root-unavailable',
        message: 'missing',
        status: SAFETY_STATUS,
      },
    });
    await expect(rig.dispatch({ kind: 'folder-confirm-branches', ...BRANCHES })).resolves.toEqual({
      kind: 'folder-confirm-branches',
      result: { ok: true, status: SAFETY_STATUS, policyRevision: 1 },
    });

    const expectation = JSON.stringify({ bindingId: 'binding-1', generation: 4 });
    expect(rig.calls).toEqual(
      expect.arrayContaining([
        `safety-status:${BRAIN}`,
        `reconnect-root:${BRAIN}:${expectation}`,
        `confirm-root-replacement:${BRAIN}:${expectation}`,
        `reenable-folder:${BRAIN}:${expectation}`,
        `retired-folders:${BRAIN}`,
        `git-coverage:${BRAIN}`,
        `confirm-git-coverage:${BRAIN}:${JSON.stringify({
          bindingId: 'binding-1',
          generation: 4,
          coverageRevision: COVERAGE_REVISION,
          selections: [{ coverageRoot: '', branchRef: 'refs/heads/work' }],
        })}`,
      ]),
    );
  });

  test('a malformed safety request answers a typed refusal and never reaches the manager', async () => {
    const rig = makeRig();
    const loose = (request: Record<string, unknown>) =>
      rig.dispatch(request as unknown as CloudDispatchRequest);

    await expect(loose({ kind: 'folder-safety-status', brainUrl: '  ' })).resolves.toEqual({
      kind: 'folder-safety-status',
      result: INVALID,
    });
    await expect(
      loose({ kind: 'folder-reconnect', ...EXPECTATION, generation: -1 }),
    ).resolves.toEqual({ kind: 'folder-reconnect', result: INVALID });
    await expect(
      loose({ kind: 'folder-confirm-replacement', ...EXPECTATION, bindingId: '' }),
    ).resolves.toEqual({ kind: 'folder-confirm-replacement', result: INVALID });
    await expect(
      loose({ kind: 'folder-reenable', ...EXPECTATION, generation: 1.5 }),
    ).resolves.toEqual({ kind: 'folder-reenable', result: INVALID });
    await expect(loose({ kind: 'folder-retired', brainUrl: 42 })).resolves.toEqual({
      kind: 'folder-retired',
      result: [],
    });
    await expect(loose({ kind: 'folder-git-coverage' })).resolves.toEqual({
      kind: 'folder-git-coverage',
      result: INVALID,
    });
    await expect(
      loose({
        kind: 'folder-confirm-branches',
        ...BRANCHES,
        selections: [{ coverageRoot: '', branchRef: '' }],
      }),
    ).resolves.toEqual({
      kind: 'folder-confirm-branches',
      result: { ...INVALID, problems: [], coverageRevision: null },
    });
    await expect(
      loose({ kind: 'folder-confirm-branches', ...BRANCHES, coverageRevision: '' }),
    ).resolves.toMatchObject({ result: { reason: 'invalid-request' } });

    expect(rig.calls).toEqual([]);
  });

  test('a branch answer reaches the request broker with its sender, and a malformed one does not', async () => {
    const answers: unknown[] = [];
    const rig = makeRig(
      'Team notes',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        answer: (senderId, answer) => {
          answers.push({ senderId, answer });
          return true;
        },
      },
    );

    await expect(
      rig.dispatch({ kind: 'folder-branch-answer', requestId: 'request-1', selections: null }),
    ).resolves.toEqual({ kind: 'folder-branch-answer', result: null });
    await expect(
      rig.dispatch(
        {
          kind: 'folder-branch-answer',
          requestId: 'request-2',
          selections: [{ coverageRoot: '', branchRef: 'refs/heads/work' }],
        },
        LOCAL_WINDOW,
      ),
    ).resolves.toEqual({ kind: 'folder-branch-answer', result: null });
    await expect(
      rig.dispatch({
        kind: 'folder-branch-answer',
        requestId: '',
        selections: null,
      }),
    ).resolves.toEqual({ kind: 'folder-branch-answer', result: null });

    expect(answers).toEqual([
      { senderId: CLOUD_WINDOW, answer: { requestId: 'request-1', selections: null } },
      {
        senderId: LOCAL_WINDOW,
        answer: {
          requestId: 'request-2',
          selections: [{ coverageRoot: '', branchRef: 'refs/heads/work' }],
        },
      },
    ]);
  });
});

describe('folder-state broadcast', () => {
  test('folder-state broadcasting sends only to live windows bound to the event brain', () => {
    const rig = makeRig();
    const foreignBrain = 'https://cloud.example/projects/22222222-2222-4222-8222-222222222222';
    const FOREIGN_WINDOW = 71;
    const DEAD_WINDOW = 72;
    const originalSpec = rig.runtime.cloudWindowSpec;
    rig.runtime.cloudWindowSpec = (id) =>
      id === FOREIGN_WINDOW
        ? { ...spec('Other project'), projectUrl: foreignBrain }
        : id === DEAD_WINDOW
          ? spec('Notes')
          : originalSpec(id);
    const windows = [CLOUD_WINDOW, LOCAL_WINDOW, HOME_WINDOW, FOREIGN_WINDOW, DEAD_WINDOW].map(
      (id) => ({ webContents: { id, isDestroyed: () => id === DEAD_WINDOW, send: vi.fn() } }),
    );
    const event = { projectUrl: BRAIN, state: null };
    broadcastCloudFolderState(rig.runtime, windows, event);
    expect(windows[0]?.webContents.send.mock.calls).toEqual([['ok:cloud:folder-state', event]]);
    for (const window of windows.slice(1)) expect(window.webContents.send).not.toHaveBeenCalled();
    for (const window of windows) window.webContents.send.mockClear();
    broadcastCloudFolderState(null, windows, event);
    for (const window of windows) expect(window.webContents.send).not.toHaveBeenCalled();
  });

  test('manager state events reach the broadcaster, and teardown unsubscribes', () => {
    const rig = makeRig();

    rig.folderListener?.({ projectUrl: BRAIN, state: null });
    expect(rig.broadcasts).toEqual([{ projectUrl: BRAIN, state: null }]);

    rig.teardown();
    expect(rig.folderListener).toBeNull();
    expect(removed).toContain('ok:cloud:dispatch');
  });
});

describe('ok:cloud:dispatch agents-catalog', () => {
  test('a window that shows no brain gets the agent list and nothing of the agent host', async () => {
    const rig = makeRig();
    const answer = await rig.dispatch({ kind: 'agents-catalog' }, HOME_WINDOW);
    expect(answer).toEqual({
      kind: 'agents-catalog',
      result: { agents: [], stale: false, registryUnreachable: false, maxThreads: 8 },
    });
  });
});

describe('ok:cloud:dispatch account', () => {
  test('an app window reads the account, asks what a sign-out would leave, and signs out with its choice', async () => {
    const rig = makeRig();
    await expect(rig.dispatch({ kind: 'account-state' }, HOME_WINDOW)).resolves.toEqual({
      kind: 'account-state',
      result: ACCOUNT,
    });
    rig.pending.value = { pending: 1, uploading: 1, online: true };
    await expect(rig.dispatch({ kind: 'account-sign-out-pending' }, HOME_WINDOW)).resolves.toEqual({
      kind: 'account-sign-out-pending',
      result: { pending: 1, uploading: 1, online: true },
    });
    await expect(
      rig.dispatch({ kind: 'account-sign-out', pending: 'discard' }, HOME_WINDOW),
    ).resolves.toEqual({
      kind: 'account-sign-out',
      result: SIGNED_OUT,
    });
    expect(rig.calls).toEqual([
      'account.state',
      'account.signOutPending',
      'account.signOut:discard',
    ]);
  });

  test('every other app window signs out the same way', async () => {
    const rig = makeRig();
    for (const sender of [CLOUD_WINDOW, LOCAL_WINDOW]) {
      await expect(rig.dispatch({ kind: 'account-sign-out' }, sender)).resolves.toEqual({
        kind: 'account-sign-out',
        result: SIGNED_OUT,
      });
      await expect(rig.dispatch({ kind: 'account-sign-out-pending' }, sender)).resolves.toEqual({
        kind: 'account-sign-out-pending',
        result: { pending: 0, uploading: 0, online: true },
      });
    }
    expect(rig.calls.filter((call) => call.startsWith('account.signOut'))).toEqual([
      'account.signOut:keep',
      'account.signOutPending',
      'account.signOut:keep',
      'account.signOutPending',
    ]);
  });

  test('a sender that is not an app window cannot sign the account out or read what it would leave', async () => {
    const rig = makeRig();
    await expect(rig.dispatch({ kind: 'account-sign-out' }, UNTRUSTED_SENDER)).resolves.toEqual({
      kind: 'account-sign-out',
      result: { account: ACCOUNT, outcome: 'kept-on-device', uploadsKept: false },
    });
    await expect(
      rig.dispatch({ kind: 'account-sign-out-pending' }, UNTRUSTED_SENDER),
    ).resolves.toEqual({
      kind: 'account-sign-out-pending',
      result: { pending: 0, uploading: 0, online: false },
    });
    expect(rig.calls).toEqual(['account.state']);
  });
});

test('window status reads and broadcasts follow the running host’s endpoint', async ({
  onTestFinished,
}) => {
  const { main, host } = installWithStandIns({}, 'connecting');
  onTestFinished(() => main.dispose());
  const backgroundHost = {
    ...host,
    start: async () => host.status(),
    addresses: () => null,
    showLog() {},
    iconPlace: async () => null,
    openLoginItemsSettings: async () => {},
  };
  const rig = makeRig(
    'Team notes',
    ASSET_WRITER_NOT_UNDER_TEST,
    ASSET_FILES_NOT_UNDER_TEST,
    ASSET_STATUS_NOT_UNDER_TEST,
    CLOSE_GUARD_NOT_UNDER_TEST,
    ASSET_LINK_LEASES_NOT_UNDER_TEST,
    backgroundHost,
    SYNCED_FILES_NOT_UNDER_TEST,
    undefined,
    undefined,
    main,
  );
  onTestFinished(rig.teardown);

  async function readWithEndpoint(endpoint: HostEndpointRead) {
    const published = Promise.withResolvers<void>();
    const stop = main.mainEndpoint.subscribe(published.resolve);
    host.answerEndpoint(endpoint);
    host.setStatus('running');
    await published.promise;
    stop();
    return {
      read: await rig.dispatch({ kind: 'background-host-status' }),
      pushed: rig.broadcasts.at(-1),
      start: await rig.dispatch({ kind: 'background-host-start' }),
    };
  }

  const unavailable = await readWithEndpoint({ state: 'unavailable' });
  host.setStatus('connecting');
  const available = await readWithEndpoint({
    state: 'available',
    endpoint: {
      origin: 'https://127.0.0.1:43123',
      capability: 'a'.repeat(43),
      fingerprint256: Array(32).fill('AB').join(':'),
    },
  });
  expect({ unavailable, available }).toEqual({
    unavailable: {
      read: { kind: 'background-host-status', result: 'shutdown-unconfirmed' },
      pushed: 'shutdown-unconfirmed',
      start: { kind: 'background-host-start', result: 'shutdown-unconfirmed' },
    },
    available: {
      read: { kind: 'background-host-status', result: 'running' },
      pushed: 'running',
      start: { kind: 'background-host-start', result: 'running' },
    },
  });
});

describe('ok:cloud:dispatch background-host start failures', () => {
  test('a Start that fails in main reaches the renderer with its cause', async () => {
    const rig = makeRig(
      'Team notes',
      ASSET_WRITER_NOT_UNDER_TEST,
      ASSET_FILES_NOT_UNDER_TEST,
      ASSET_STATUS_NOT_UNDER_TEST,
      CLOSE_GUARD_NOT_UNDER_TEST,
      ASSET_LINK_LEASES_NOT_UNDER_TEST,
      {
        start: async () => {
          throw new Error('EACCES: permission denied');
        },
        addresses: () => null,
        showLog() {},
        iconPlace: async () => null,
        openLoginItemsSettings: async () => {},
      },
    );
    await expect(
      rig.dispatch({ kind: 'background-host-start' } as unknown as CloudDispatchRequest),
    ).resolves.toEqual({
      kind: 'background-host-start',
      result: null,
      failed: 'EACCES: permission denied',
    });
  });
});

describe('senderIsMainFrame', () => {
  const main = { frameTreeNodeId: 1 };
  test('the top frame of the window is its main frame', () => {
    expect(senderIsMainFrame({ sender: { mainFrame: main }, senderFrame: main })).toBe(true);
    expect(
      senderIsMainFrame({ sender: { mainFrame: main }, senderFrame: { frameTreeNodeId: 1 } }),
    ).toBe(true);
  });

  test('a subframe, a vanished frame, or a window without a main frame is not', () => {
    expect(
      senderIsMainFrame({ sender: { mainFrame: main }, senderFrame: { frameTreeNodeId: 2 } }),
    ).toBe(false);
    expect(senderIsMainFrame({ sender: { mainFrame: main }, senderFrame: null })).toBe(false);
    expect(senderIsMainFrame({ sender: { mainFrame: null }, senderFrame: main })).toBe(false);
  });
});

function brainView(n: number): WindowView {
  return { kind: 'brain', brain: cloudBrainRef(n), name: 'Team notes' };
}

function brainUrl(n: number): string {
  return cloudBrainBaseUrl(CLOUD_SERVER, brainId(n));
}

function showBrainsIn(rig: Rig, first: WindowView): (next: WindowView) => void {
  let view = first;
  const shown = createShownCloudWindows({
    windowByContents: (id) =>
      id === CLOUD_WINDOW ? { id: CLOUD_WINDOW as AppWindowId, kind: 'main' } : undefined,
    view: () => view,
    noteBrain: () => undefined,
    showing: () => [],
  });
  rig.runtime.cloudWindowSpec = (id) => shown.spec(id);
  return (next) => {
    view = next;
  };
}

describe('ok:cloud:dispatch asset-write', () => {
  const OTHER_BRAIN = 'https://cloud.example/projects/22222222-2222-4222-8222-222222222222';
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
    'base64',
  );

  interface Folders {
    readonly bound: string;
    readonly otherBound: string;
    readonly outside: string;
  }

  let root: string;
  let folders: Folders;
  let handoffs: AssetWriteHandoff[];

  function listTree(dir: string): string[] {
    return readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .map(
        (entry) =>
          `${relative(dir, join(dir, entry)).split(sep).join('/')}:${statSync(join(dir, entry)).size}`,
      )
      .sort();
  }

  function snapshot(): string[][] {
    return [folders.bound, folders.otherBound, folders.outside].map(listTree);
  }

  function assetRig(boundFolders: Readonly<Record<string, string>>): Rig {
    return makeRig(
      'Team notes',
      createAssetWriter({
        writeRoot: (boundUrl) => {
          const folder = boundFolders[boundUrl];
          return folder === undefined
            ? { kind: 'refused', reason: 'staging-unavailable' }
            : { kind: 'folder', folder, projectDir: folder };
        },
        isBound: (boundUrl) => boundFolders[boundUrl] !== undefined,
        rememberAttachmentFolder: () => './',
        publisher: createAssetPublisher(),
        onWritten: (handoff) => handoffs.push(handoff),
      }),
    );
  }

  const PASTE_TARGET = {
    projectUrl: BRAIN,
    parentPath: 'notes/page',
    linksPage: true,
    uploadLimits: CLOUD_UPLOAD_LIMITS,
  };

  function paste(overrides: Record<string, unknown> = {}): CloudDispatchRequest {
    return {
      kind: 'asset-write',
      name: 'photo.png',
      source: { kind: 'bytes', bytes: new Uint8Array(PNG) },
      target: PASTE_TARGET,
      ...overrides,
    } as CloudDispatchRequest;
  }

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-cloud-ipc-asset-')));
    folders = {
      bound: join(root, 'bound'),
      otherBound: join(root, 'other-bound'),
      outside: join(root, 'outside'),
    };
    mkdirSync(join(folders.bound, 'notes'), { recursive: true });
    mkdirSync(folders.otherBound);
    mkdirSync(folders.outside);
    writeFileSync(join(folders.outside, 'photo.png'), PNG);
    mkdirSync(join(folders.outside, '.ssh'));
    writeFileSync(join(folders.outside, '.ssh', 'id_ed25519'), 'not for the cloud\n');
    symlinkSync(folders.outside, join(folders.bound, 'linked'));
    handoffs = [];
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('a cloud window writes into the bound folder of its own brain', async () => {
    const rig = assetRig({ [BRAIN]: folders.bound, [OTHER_BRAIN]: folders.otherBound });

    await expect(rig.dispatch(paste())).resolves.toEqual({
      kind: 'asset-write',
      result: { ok: true, path: 'notes/photo.png', deduped: false },
    });
    expect(listTree(folders.bound)).toContain(`notes/photo.png:${PNG.byteLength}`);
    expect(listTree(folders.otherBound)).toEqual([]);
    expect(handoffs.map((handoff) => [handoff.projectUrl, handoff.relPath])).toEqual([
      [BRAIN, 'notes/photo.png'],
    ]);
  });

  test.each<[string, number, (outside: string) => Record<string, unknown>, string]>([
    ['a window that is not a cloud project window', LOCAL_WINDOW, () => ({}), 'not-cloud-window'],
    [
      'a request naming another project',
      CLOUD_WINDOW,
      () => ({ projectUrl: OTHER_BRAIN }),
      'invalid-request',
    ],
    [
      'a target naming a brain the window does not show',
      CLOUD_WINDOW,
      () => ({ target: { ...PASTE_TARGET, projectUrl: OTHER_BRAIN } }),
      'not-cloud-window',
    ],
    [
      'a target naming no brain',
      CLOUD_WINDOW,
      () => ({ target: { parentPath: 'notes/page', linksPage: true } }),
      'invalid-request',
    ],
    [
      'a dot-dot drop folder',
      CLOUD_WINDOW,
      () => ({ target: { ...PASTE_TARGET, linksPage: false, folder: '../outside' } }),
      'path-escape',
    ],
    [
      'an absolute drop folder',
      CLOUD_WINDOW,
      (outside) => ({ target: { ...PASTE_TARGET, linksPage: false, folder: outside } }),
      'path-escape',
    ],
    [
      'a page path that climbs out of the folder',
      CLOUD_WINDOW,
      () => ({ target: { ...PASTE_TARGET, parentPath: '../../outside/page' } }),
      'path-escape',
    ],
    [
      'an absolute page path',
      CLOUD_WINDOW,
      (outside) => ({ target: { ...PASTE_TARGET, parentPath: `${outside}/page` } }),
      'path-escape',
    ],
    [
      'a Windows drive-absolute page path',
      CLOUD_WINDOW,
      () => ({ target: { ...PASTE_TARGET, parentPath: 'C:/outside/page', linksPage: true } }),
      'path-escape',
    ],
    [
      'a Windows drive-relative page path',
      CLOUD_WINDOW,
      () => ({ target: { ...PASTE_TARGET, parentPath: 'C:outside/page', linksPage: true } }),
      'path-escape',
    ],
    [
      'a Windows backslash-absolute page path',
      CLOUD_WINDOW,
      () => ({ target: { ...PASTE_TARGET, parentPath: 'C:\\outside/page', linksPage: true } }),
      'path-escape',
    ],
    [
      'a Windows UNC page path',
      CLOUD_WINDOW,
      () => ({
        target: {
          ...PASTE_TARGET,
          parentPath: '\\\\server\\share\\outside/page',
          linksPage: true,
        },
      }),
      'path-escape',
    ],
    [
      'a Windows drive-relative drop folder',
      CLOUD_WINDOW,
      () => ({
        target: {
          ...PASTE_TARGET,
          parentPath: 'notes/page',
          linksPage: false,
          folder: 'C:outside',
        },
      }),
      'path-escape',
    ],
    [
      'a drop folder that is a symlink out of the bound folder',
      CLOUD_WINDOW,
      () => ({ target: { ...PASTE_TARGET, linksPage: false, folder: 'linked' } }),
      'path-escape',
    ],
    [
      'a bare path string in place of a file',
      CLOUD_WINDOW,
      (outside) => ({ source: join(outside, 'photo.png') }),
      'invalid-request',
    ],
    [
      'a relative source path',
      CLOUD_WINDOW,
      () => ({ source: { kind: 'path', path: 'photo.png' } }),
      'invalid-request',
    ],
    [
      'a source path with dot-dot segments',
      CLOUD_WINDOW,
      (outside) => ({ source: { kind: 'path', path: `${outside}/../outside/photo.png` } }),
      'invalid-request',
    ],
    [
      'a source carrying both a path and bytes',
      CLOUD_WINDOW,
      (outside) => ({
        source: { kind: 'bytes', bytes: new Uint8Array(PNG), path: join(outside, 'photo.png') },
      }),
      'invalid-request',
    ],
  ])('%s is refused without writing anywhere', async (_label, sender, overrides, reason) => {
    const rig = assetRig({ [BRAIN]: folders.bound, [OTHER_BRAIN]: folders.otherBound });
    const before = snapshot();

    await expect(rig.dispatch(paste(overrides(folders.outside)), sender)).resolves.toEqual({
      kind: 'asset-write',
      result: { ok: false, reason },
    });
    expect(snapshot()).toEqual(before);
    expect(handoffs).toEqual([]);
  });

  test('a fabricated path to a credential file is refused with a path reason, whatever name it is given, without writing anywhere', async () => {
    const rig = assetRig({ [BRAIN]: folders.bound, [OTHER_BRAIN]: folders.otherBound });
    const before = snapshot();

    await expect(
      rig.dispatch(
        paste({ source: { kind: 'path', path: join(folders.outside, '.ssh', 'id_ed25519') } }),
      ),
    ).resolves.toEqual({
      kind: 'asset-write',
      result: { ok: false, reason: 'name-refused', nameReason: 'secret-path' },
    });
    expect(snapshot()).toEqual(before);
    expect(handoffs).toEqual([]);
  });

  test('a write for the brain a window showed at the drop is refused once that window reports another brain, and nothing is written', async () => {
    const rig = assetRig({ [brainUrl(1)]: folders.bound, [brainUrl(2)]: folders.otherBound });
    const report = showBrainsIn(rig, brainView(1));
    const forBrainOne = paste({ target: { ...PASTE_TARGET, projectUrl: brainUrl(1) } });

    await expect(rig.dispatch(forBrainOne)).resolves.toMatchObject({ result: { ok: true } });
    report(brainView(2));
    const before = snapshot();

    await expect(rig.dispatch(forBrainOne)).resolves.toEqual({
      kind: 'asset-write',
      result: { ok: false, reason: 'not-cloud-window' },
    });
    expect(snapshot()).toEqual(before);
    expect(handoffs.map((handoff) => handoff.projectUrl)).toEqual([brainUrl(1)]);
  });

  test('a cloud window whose brain has no bound folder and no staging folder is refused without writing', async () => {
    const rig = assetRig({ [OTHER_BRAIN]: folders.otherBound });
    const before = snapshot();

    await expect(rig.dispatch(paste())).resolves.toEqual({
      kind: 'asset-write',
      result: { ok: false, reason: 'staging-unavailable' },
    });
    expect(snapshot()).toEqual(before);
  });
});

describe('ok:cloud:dispatch asset-retry', () => {
  test('a cloud window retries one of its held files in its own brain, whatever project the request names', async () => {
    const rig = makeRig();

    await expect(
      rig.dispatch({
        kind: 'asset-retry',
        relPath: 'notes/photo.png',
        projectUrl: 'https://cloud.example/projects/other',
      } as never),
    ).resolves.toEqual({ kind: 'asset-retry', result: { ok: true } });
    expect(rig.calls).toEqual([`retry-asset:${BRAIN}:notes/photo.png`]);
  });

  test.each([
    ['a window that is not a cloud project window', LOCAL_WINDOW, 'notes/photo.png'],
    ['a request with no path', CLOUD_WINDOW, ''],
    ['a request whose path is not a string', CLOUD_WINDOW, 7],
  ])('%s retries nothing', async (_label, sender, relPath) => {
    const rig = makeRig();

    await expect(
      rig.dispatch({ kind: 'asset-retry', relPath } as never, sender),
    ).resolves.toMatchObject({ kind: 'asset-retry', result: { ok: false, reason: 'error' } });
    expect(rig.calls).toEqual([]);
  });
});

describe('ok:cloud:dispatch asset-remove and asset-reveal', () => {
  const OTHER_BRAIN = 'https://cloud.example/projects/22222222-2222-4222-8222-222222222222';

  let root: string;
  let bound: string;
  let otherBound: string;
  let outside: string;
  let revealed: string[];
  let drops: PendingDrops;

  function listTree(dir: string): string[] {
    return readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .map((entry) => {
        const stats = lstatSync(join(dir, entry));
        const kind = stats.isSymbolicLink() ? 'link' : stats.isDirectory() ? 'dir' : 'file';
        return `${entry.split(sep).join('/')}:${kind}`;
      })
      .sort();
  }

  function snapshot(): string[][] {
    return [bound, otherBound, outside].map(listTree);
  }

  function filesRig(
    boundFolders: Readonly<Record<string, string>>,
    unlink?: (absolutePath: string) => void,
    onRemoved?: (boundUrl: string, relPath: string) => void,
  ): Rig {
    return makeRig(
      'Team notes',
      ASSET_WRITER_NOT_UNDER_TEST,
      createAssetFileActions({
        roots: (boundUrl) => {
          const folder = boundFolders[boundUrl];
          return folder === undefined ? [] : [{ kind: 'folder', folder }];
        },
        showItemInFolder: (absolutePath) => revealed.push(absolutePath),
        removeGate: drops.gate,
        ...(unlink === undefined ? {} : { unlink }),
        ...(onRemoved === undefined ? {} : { onRemoved }),
      }),
    );
  }

  function bothBrains(): Rig {
    return filesRig({ [BRAIN]: bound, [OTHER_BRAIN]: otherBound });
  }

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-cloud-ipc-asset-files-')));
    bound = join(root, 'bound');
    otherBound = join(root, 'other-bound');
    outside = join(root, 'outside');
    mkdirSync(join(bound, 'notes', 'sub'), { recursive: true });
    mkdirSync(join(otherBound, 'notes'), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(bound, 'notes', 'photo.png'), 'mine');
    writeFileSync(join(bound, 'notes', 'keep.png'), 'mine too');
    writeFileSync(join(bound, 'notes', 'page.md'), '# page\n');
    writeFileSync(join(otherBound, 'notes', 'photo.png'), 'theirs');
    writeFileSync(join(outside, 'photo.png'), 'outside');
    symlinkSync(outside, join(bound, 'linked'));
    symlinkSync(join(bound, 'notes', 'keep.png'), join(bound, 'alias.png'));
    symlinkSync(join(outside, 'photo.png'), join(bound, 'escape.png'));
    symlinkSync(join(bound, 'loop-b'), join(bound, 'loop-a'));
    symlinkSync(join(bound, 'loop-a'), join(bound, 'loop-b'));
    revealed = [];
    drops = pendingDrops();
    drops.pending(BRAIN, 'notes/photo.png', 'mine');
    drops.pending(BRAIN, 'notes/keep.png', 'mine too');
    drops.pending(OTHER_BRAIN, 'notes/photo.png', 'theirs');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('remove deletes the named file in the bound folder of the sending window and nothing else', async () => {
    const rig = bothBrains();
    const before = snapshot();

    await expect(
      rig.dispatch({ kind: 'asset-remove', relPath: 'notes/photo.png' }),
    ).resolves.toEqual({ kind: 'asset-remove', result: { ok: true } });
    expect(snapshot()).toEqual([
      before[0]?.filter((entry) => entry !== 'notes/photo.png:file'),
      before[1],
      before[2],
    ]);
  });

  test('remove hands the contained absolute path to the unlink it was given', async () => {
    const unlinked: string[] = [];
    const rig = filesRig({ [BRAIN]: bound }, (absolutePath) => {
      unlinked.push(absolutePath);
      unlinkSync(absolutePath);
    });

    await rig.dispatch({ kind: 'asset-remove', relPath: 'notes/./photo.png' });

    expect(unlinked).toEqual([join(bound, 'notes', 'photo.png')]);
  });

  test('a removed file is reported once, under its folder-relative path, for the sending brain', async () => {
    const reported: string[] = [];
    const rig = filesRig({ [BRAIN]: bound, [OTHER_BRAIN]: otherBound }, undefined, (url, relPath) =>
      reported.push(`${url}|${relPath}`),
    );

    await rig.dispatch({ kind: 'asset-remove', relPath: 'notes/./photo.png' });

    expect(reported).toEqual([`${BRAIN}|notes/photo.png`]);
  });

  test('a refused or failed remove reports nothing', async () => {
    const reported: string[] = [];
    const rig = filesRig(
      { [BRAIN]: bound },
      () => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      },
      (url, relPath) => reported.push(`${url}|${relPath}`),
    );

    await rig.dispatch({ kind: 'asset-remove', relPath: 'notes/photo.png' });
    await rig.dispatch({ kind: 'asset-remove', relPath: 'notes/page.md' });
    await rig.dispatch({ kind: 'asset-remove', relPath: 'notes/absent.png' });
    await rig.dispatch({ kind: 'asset-remove', relPath: 'notes/photo.png' }, LOCAL_WINDOW);

    expect(reported).toEqual([]);
    expect(existsSync(join(bound, 'notes', 'photo.png'))).toBe(true);
  });

  test('reveal shows the named file of the sending window brain in the file manager', async () => {
    const rig = bothBrains();

    await expect(
      rig.dispatch({ kind: 'asset-reveal', relPath: 'notes/photo.png' }),
    ).resolves.toEqual({ kind: 'asset-reveal', result: { ok: true } });
    expect(revealed).toEqual([join(bound, 'notes', 'photo.png')]);
  });

  const SHARED_REFUSALS: readonly [string, number, () => Record<string, unknown>, string][] = [
    ['a window that is not a cloud project window', LOCAL_WINDOW, () => ({}), 'not-cloud-window'],
    [
      'a request naming another project',
      CLOUD_WINDOW,
      () => ({ projectUrl: OTHER_BRAIN }),
      'invalid-request',
    ],
    ['a path that is not a string', CLOUD_WINDOW, () => ({ relPath: 42 }), 'invalid-request'],
    ['an empty path', CLOUD_WINDOW, () => ({ relPath: '' }), 'invalid-request'],
    ['a dot-dot path', CLOUD_WINDOW, () => ({ relPath: '../outside/photo.png' }), 'path-escape'],
    [
      'an absolute path outside the folder',
      CLOUD_WINDOW,
      () => ({ relPath: join(outside, 'photo.png') }),
      'path-escape',
    ],
    [
      'an absolute path inside the folder',
      CLOUD_WINDOW,
      () => ({ relPath: join(bound, 'notes', 'photo.png') }),
      'path-escape',
    ],
    [
      'a path through a folder symlink out of the bound folder',
      CLOUD_WINDOW,
      () => ({ relPath: 'linked/photo.png' }),
      'path-escape',
    ],
    [
      'a file symlink pointing out of the bound folder',
      CLOUD_WINDOW,
      () => ({ relPath: 'escape.png' }),
      'path-escape',
    ],
    [
      'a file symlink pointing at another file in the bound folder',
      CLOUD_WINDOW,
      () => ({ relPath: 'alias.png' }),
      'path-escape',
    ],
    [
      'a path through a symlink cycle',
      CLOUD_WINDOW,
      () => ({ relPath: 'loop-a/photo.png' }),
      'path-escape',
    ],
    ['a directory', CLOUD_WINDOW, () => ({ relPath: 'notes/sub' }), 'not-a-file'],
    ['the bound folder itself', CLOUD_WINDOW, () => ({ relPath: '.' }), 'not-a-file'],
    [
      'a path through a dot segment and an escaping folder symlink',
      CLOUD_WINDOW,
      () => ({ relPath: 'linked/./photo.png' }),
      'path-escape',
    ],
    [
      'a path that climbs out after a dot segment',
      CLOUD_WINDOW,
      () => ({ relPath: 'notes/./../../outside/photo.png' }),
      'path-escape',
    ],
    [
      'the bound folder through a dot segment',
      CLOUD_WINDOW,
      () => ({ relPath: './' }),
      'not-a-file',
    ],
    ['a file that is not there', CLOUD_WINDOW, () => ({ relPath: 'notes/gone.png' }), 'not-found'],
  ];

  test.each([
    ...SHARED_REFUSALS,
    [
      'a page rather than an asset',
      CLOUD_WINDOW,
      () => ({ relPath: 'notes/page.md' }),
      'not-an-asset',
    ] as const,
  ])(
    'remove of %s is refused without changing any folder',
    async (_label, sender, overrides, reason) => {
      const rig = bothBrains();
      const before = snapshot();

      await expect(
        rig.dispatch(
          {
            kind: 'asset-remove',
            relPath: 'notes/photo.png',
            ...overrides(),
          } as CloudDispatchRequest,
          sender,
        ),
      ).resolves.toEqual({ kind: 'asset-remove', result: { ok: false, reason } });
      expect(snapshot()).toEqual(before);
    },
  );

  test.each(SHARED_REFUSALS)(
    'reveal of %s is refused without showing anything',
    async (_label, sender, overrides, reason) => {
      const rig = bothBrains();

      await expect(
        rig.dispatch(
          {
            kind: 'asset-reveal',
            relPath: 'notes/photo.png',
            ...overrides(),
          } as CloudDispatchRequest,
          sender,
        ),
      ).resolves.toEqual({ kind: 'asset-reveal', result: { ok: false, reason } });
      expect(revealed).toEqual([]);
    },
  );

  test.each(['asset-remove', 'asset-reveal'] as const)(
    '%s for a cloud window whose brain has no bound folder is refused',
    async (kind) => {
      const rig = filesRig({ [OTHER_BRAIN]: otherBound });
      const before = snapshot();

      await expect(rig.dispatch({ kind, relPath: 'notes/photo.png' })).resolves.toEqual({
        kind,
        result: { ok: false, reason: 'not-bound' },
      });
      expect(snapshot()).toEqual(before);
      expect(revealed).toEqual([]);
    },
  );

  test('remove in a folder that refuses changes is a disk refusal and the file stays', async (ctx) => {
    ctx.skip(runningAsRoot, 'root bypasses the chmod refusal this test induces');
    const rig = bothBrains();
    const restoreFolder = restrictFilePermissions(join(bound, 'notes'), 0o555, [
      'DeleteSubdirectoriesAndFiles',
    ]);
    const restoreFile =
      process.platform === 'win32'
        ? restrictFilePermissions(join(bound, 'notes', 'photo.png'), 0o444, ['Delete'])
        : () => {};
    try {
      await expect(
        rig.dispatch({ kind: 'asset-remove', relPath: 'notes/photo.png' }),
      ).resolves.toEqual({ kind: 'asset-remove', result: { ok: false, reason: 'disk' } });
      expect(existsSync(join(bound, 'notes', 'photo.png'))).toBe(true);
    } finally {
      restoreFolder();
      restoreFile();
    }
  });

  test.for(['asset-remove', 'asset-reveal'] as const)(
    '%s in a folder that cannot be searched is a disk refusal',
    async (kind, ctx) => {
      ctx.skip(runningAsRoot, 'root bypasses the chmod refusal this test induces');
      const rig = bothBrains();
      const restoreFolder = restrictFilePermissions(join(bound, 'notes'), 0o000, [
        'ReadData',
        'Traverse',
      ]);
      const restoreFile =
        process.platform === 'win32'
          ? restrictFilePermissions(join(bound, 'notes', 'photo.png'), 0o000, ['ReadAttributes'])
          : () => {};
      try {
        await expect(rig.dispatch({ kind, relPath: 'notes/photo.png' })).resolves.toEqual({
          kind,
          result: { ok: false, reason: 'disk' },
        });
        expect(revealed).toEqual([]);
      } finally {
        restoreFolder();
        restoreFile();
      }
      expect(existsSync(join(bound, 'notes', 'photo.png'))).toBe(true);
    },
  );

  test.each(['asset-remove', 'asset-reveal'] as const)(
    '%s whose bound folder is gone from disk is refused',
    async (kind) => {
      const rig = filesRig({ [BRAIN]: join(root, 'moved-away') });

      await expect(rig.dispatch({ kind, relPath: 'notes/photo.png' })).resolves.toEqual({
        kind,
        result: { ok: false, reason: 'folder-missing' },
      });
      expect(revealed).toEqual([]);
    },
  );
});

describe('ok:cloud:dispatch synced-reveal and synced-open', () => {
  const OTHER_BRAIN = 'https://cloud.example/projects/22222222-2222-4222-8222-222222222222';
  const OTHER_BRAIN_WINDOW = 11;
  const NOTE_WINDOW = 12;

  type Agent = (item: SyncedItem) => SyncedLocation;

  let root: string;
  let bound: string;
  let otherBound: string;
  let outside: string;
  let staging: string;
  let revealed: string[];
  let opened: string[];
  let openAnswer: string;
  let asked: string[];

  function windowSpec(boundUrl: string): CloudWindowSpec {
    return { ...spec('Team notes'), projectUrl: boundUrl };
  }

  function synced(folder: string, relPath: string, entry: SyncedEntry = 'file'): SyncedLocation {
    return { kind: 'synced', folder, relPath, entry };
  }

  function recordAgent(
    folder: string,
    record: Readonly<Record<string, readonly [string, SyncedEntry]>>,
  ): Agent {
    return (item) => {
      if (item.kind === 'root') return synced(folder, '', 'folder');
      const found =
        record[`${item.kind}:${item.kind === 'document' ? item.documentPath : item.relPath}`];
      return found === undefined ? { kind: 'not-in-folder' } : synced(folder, ...found);
    };
  }

  function boundAgent(): Agent {
    return recordAgent(bound, {
      'document:notes': ['Notes.md', 'file'],
      'document:plans/roadmap': ['plans/Roadmap.mdx', 'file'],
      'asset:assets/photo.png': ['assets/photo.png', 'file'],
      'asset:report.docx': ['report.docx', 'file'],
      'asset:logo.svg': ['logo.svg', 'file'],
      'asset:LICENSE': ['LICENSE', 'file'],
      'folder:plans/sub': ['plans/sub', 'folder'],
      'folder:emptied': ['emptied', 'folder'],
    });
  }

  function syncedRig(
    agents: Readonly<Record<string, Agent>>,
    status: BackgroundHostStatus = 'running',
  ): Rig {
    const windows = new Map([
      [CLOUD_WINDOW, windowSpec(BRAIN)],
      [NOTE_WINDOW, windowSpec(BRAIN)],
      [OTHER_BRAIN_WINDOW, windowSpec(OTHER_BRAIN)],
    ]);
    const resolver = createSyncedItemResolver({
      windows: {
        cloudWindowSpec: (id) => (id === undefined ? null : (windows.get(id) ?? null)),
      },
      folderBindings: {
        syncedLocation: async (boundUrl, item) => {
          asked.push(`${boundUrl === BRAIN ? 'project' : 'other'} ${JSON.stringify(item)}`);
          return agents[boundUrl]?.(item) ?? { kind: 'not-bound' };
        },
      },
      backgroundHost: { status: () => status, onStatus: () => () => undefined },
      logger: { info: () => undefined, warn: () => undefined },
    });
    return makeRig(
      'Team notes',
      ASSET_WRITER_NOT_UNDER_TEST,
      ASSET_FILES_NOT_UNDER_TEST,
      ASSET_STATUS_NOT_UNDER_TEST,
      CLOSE_GUARD_NOT_UNDER_TEST,
      ASSET_LINK_LEASES_NOT_UNDER_TEST,
      undefined,
      createSyncedFileActions({
        resolver,
        stagingAreas: [staging, join(bound, 'Library', 'cloud-staging')],
        showItemInFolder: (absolutePath) => revealed.push(absolutePath),
        openSafely: (folder, relPath) =>
          openAssetSafely(
            {
              projectPath: folder,
              platform: process.platform,
              openPath: async (canonical) => {
                opened.push(canonical);
                return openAnswer;
              },
            },
            relPath,
          ),
      }),
    );
  }

  function reveal(rig: Rig, item: unknown, sender: number = CLOUD_WINDOW) {
    return rig.dispatch({ kind: 'synced-reveal', item } as CloudDispatchRequest, sender);
  }

  function open(rig: Rig, item: unknown, sender: number = CLOUD_WINDOW) {
    return rig.dispatch({ kind: 'synced-open', item } as CloudDispatchRequest, sender);
  }

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-cloud-ipc-synced-')));
    bound = join(root, 'bound');
    otherBound = join(root, 'other-bound');
    outside = join(root, 'outside');
    staging = join(root, 'cloud-staging');
    mkdirSync(join(bound, 'plans', 'sub'), { recursive: true });
    mkdirSync(join(bound, 'assets'));
    mkdirSync(join(bound, 'emptied'));
    mkdirSync(join(bound, 'Library', 'cloud-staging', 'account', 'files'), { recursive: true });
    mkdirSync(join(otherBound), { recursive: true });
    mkdirSync(outside);
    mkdirSync(join(staging, 'account', 'files'), { recursive: true });
    writeFileSync(join(bound, 'Notes.md'), '# notes\n');
    writeFileSync(join(bound, 'plans', 'Roadmap.mdx'), '# roadmap\n');
    writeFileSync(join(bound, 'plans', 'sub', 'deep.md'), '# deep\n');
    writeFileSync(join(bound, 'assets', 'photo.png'), 'png');
    writeFileSync(join(bound, 'report.docx'), 'edited here, not uploaded yet');
    writeFileSync(join(bound, 'logo.svg'), '<svg/>');
    writeFileSync(join(bound, 'LICENSE'), 'text');
    writeFileSync(join(bound, 'Library', 'cloud-staging', 'account', 'files', 'shot.png'), 'png');
    writeFileSync(join(otherBound, 'Notes.md'), '# theirs\n');
    writeFileSync(join(outside, 'photo.png'), 'outside');
    writeFileSync(join(staging, 'account', 'files', 'shot.png'), 'staged');
    symlinkSync(join(bound, 'assets', 'photo.png'), join(bound, 'alias.png'));
    symlinkSync(join(outside, 'photo.png'), join(bound, 'escape.png'));
    symlinkSync(outside, join(bound, 'linked'));
    revealed = [];
    opened = [];
    openAnswer = '';
    asked = [];
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("reveal shows the copy the agent reports for the sending window's document, folder, asset or folder root, and opens nothing", async () => {
    const rig = syncedRig({ [BRAIN]: boundAgent() });

    for (const item of [
      { kind: 'document', documentPath: 'notes' },
      { kind: 'document', documentPath: 'plans/roadmap' },
      { kind: 'asset', relPath: 'assets/photo.png' },
      { kind: 'folder', relPath: 'plans/sub' },
      { kind: 'folder', relPath: 'emptied' },
      { kind: 'root' },
    ]) {
      await expect(reveal(rig, item)).resolves.toEqual({
        kind: 'synced-reveal',
        result: { ok: true },
      });
    }
    expect(revealed).toEqual([
      join(bound, 'Notes.md'),
      join(bound, 'plans', 'Roadmap.mdx'),
      join(bound, 'assets', 'photo.png'),
      join(bound, 'plans', 'sub'),
      join(bound, 'emptied'),
      bound,
    ]);
    expect(opened).toEqual([]);
  });

  test('open hands the synced file to the safe open whatever its bytes, and reveals nothing', async () => {
    const rig = syncedRig({ [BRAIN]: boundAgent() });

    await expect(open(rig, { kind: 'document', documentPath: 'notes' })).resolves.toEqual({
      kind: 'synced-open',
      result: { ok: true },
    });
    await expect(open(rig, { kind: 'asset', relPath: 'report.docx' })).resolves.toEqual({
      kind: 'synced-open',
      result: { ok: true },
    });
    expect(opened).toEqual([join(bound, 'Notes.md'), join(bound, 'report.docx')]);
    expect(revealed).toEqual([]);
  });

  test('an open the OS itself fails is refused as a disk failure at the hand-off, logged without the OS message or a path', async () => {
    const rig = syncedRig({ [BRAIN]: boundAgent() });
    openAnswer = 'There is no application set to open the document.';
    logged.length = 0;

    await expect(open(rig, { kind: 'asset', relPath: 'report.docx' })).resolves.toEqual({
      kind: 'synced-open',
      result: { ok: false, reason: 'disk' },
    });
    expect(opened).toEqual([join(bound, 'report.docx')]);
    expect(logged.map((entry) => entry.data)).toEqual([
      {
        request: 'synced-open',
        step: 'hand-off',
        channel: 'ok:cloud:dispatch',
        handler: 'syncedOpen',
        reason: 'disk',
      },
    ]);
  });

  test.each([
    ['a blocklisted extension', 'logo.svg', 'file', 'extension-blocked'],
    ['a file with no extension', 'LICENSE', 'file', 'extension-blocked'],
    ['a folder the agent reports', 'plans/sub', 'folder', 'not-a-file'],
    ['a folder where the agent reports a file', 'plans/sub', 'file', 'not-a-file'],
  ] as const)(
    'open of %s is refused with the safe-open reason and nothing opens',
    async (_label, relPath, entry, reason) => {
      const rig = syncedRig({ [BRAIN]: () => synced(bound, relPath, entry) });

      await expect(open(rig, { kind: 'asset', relPath: 'anything.png' })).resolves.toEqual({
        kind: 'synced-open',
        result: { ok: false, reason },
      });
      expect(opened).toEqual([]);
      expect(revealed).toEqual([]);
    },
  );

  test.each([
    ['a file symlink inside the folder', () => synced(bound, 'alias.png')],
    ['a file symlink leaving the folder', () => synced(bound, 'escape.png')],
    ['a file under a symlinked folder', () => synced(bound, 'linked/photo.png')],
    ['a path that climbs out of the folder', () => synced(bound, '../outside/photo.png')],
    ['an absolute path', () => synced(bound, join(outside, 'photo.png'))],
    ['a folder that is not absolute', () => synced('bound', 'Notes.md')],
    ['the staging area as the folder', () => synced(join(staging, 'account', 'files'), 'shot.png')],
    [
      'the staging area inside the folder',
      () => synced(bound, 'Library/cloud-staging/account/files/shot.png'),
    ],
  ])(
    'a synced path that is %s is refused for reveal and open and no shell function runs',
    async (_label, answer) => {
      const rig = syncedRig({ [BRAIN]: answer });

      await expect(reveal(rig, { kind: 'asset', relPath: 'photo.png' })).resolves.toEqual({
        kind: 'synced-reveal',
        result: { ok: false, reason: 'path-escape' },
      });
      await expect(open(rig, { kind: 'asset', relPath: 'photo.png' })).resolves.toEqual({
        kind: 'synced-open',
        result: { ok: false, reason: 'path-escape' },
      });
      expect(revealed).toEqual([]);
      expect(opened).toEqual([]);
    },
  );

  test.each([
    ['deleted', () => rmSync(join(bound, 'Notes.md')), 'not-found', 'not-found'],
    [
      'replaced by a folder',
      () => {
        rmSync(join(bound, 'Notes.md'));
        mkdirSync(join(bound, 'Notes.md'));
      },
      'not-found',
      'not-a-file',
    ],
    [
      'replaced by a symlink',
      () => {
        rmSync(join(bound, 'Notes.md'));
        symlinkSync(join(outside, 'photo.png'), join(bound, 'Notes.md'));
      },
      'path-escape',
      'path-escape',
    ],
  ] as const)(
    'a synced file %s after the agent answered is refused, never a different file',
    async (_label, change, revealReason, openReason) => {
      const rig = syncedRig({
        [BRAIN]: () => {
          change();
          return synced(bound, 'Notes.md');
        },
      });

      await expect(reveal(rig, { kind: 'document', documentPath: 'notes' })).resolves.toEqual({
        kind: 'synced-reveal',
        result: { ok: false, reason: revealReason },
      });
      rmSync(join(bound, 'Notes.md'), { recursive: true, force: true });
      writeFileSync(join(bound, 'Notes.md'), '# notes\n');
      await expect(open(rig, { kind: 'document', documentPath: 'notes' })).resolves.toEqual({
        kind: 'synced-open',
        result: { ok: false, reason: openReason },
      });
      expect(revealed).toEqual([]);
      expect(opened).toEqual([]);
    },
  );

  test("each cloud window acts only on its own brain's synced folder, a note window is served for its brain, and other senders are refused", async () => {
    const rig = syncedRig({
      [BRAIN]: boundAgent(),
      [OTHER_BRAIN]: recordAgent(otherBound, { 'document:notes': ['Notes.md', 'file'] }),
    });
    const notes = { kind: 'document', documentPath: 'notes' };

    await expect(reveal(rig, notes, OTHER_BRAIN_WINDOW)).resolves.toMatchObject({
      result: { ok: true },
    });
    await expect(open(rig, notes, NOTE_WINDOW)).resolves.toMatchObject({ result: { ok: true } });
    await expect(reveal(rig, notes, LOCAL_WINDOW)).resolves.toEqual({
      kind: 'synced-reveal',
      result: { ok: false, reason: 'not-cloud-window' },
    });
    await expect(open(rig, notes, UNTRUSTED_SENDER)).resolves.toEqual({
      kind: 'synced-open',
      result: { ok: false, reason: 'not-cloud-window' },
    });
    expect(revealed).toEqual([join(otherBound, 'Notes.md')]);
    expect(opened).toEqual([join(bound, 'Notes.md')]);
    expect(asked).toEqual([`other ${JSON.stringify(notes)}`, `project ${JSON.stringify(notes)}`]);
  });

  test.each([
    [
      'a project url beside the item',
      { kind: 'synced-reveal', item: { kind: 'root' }, projectUrl: OTHER_BRAIN },
    ],
    [
      'a folder inside the item',
      { kind: 'synced-reveal', item: { kind: 'asset', relPath: 'photo.png', folder: '/tmp' } },
    ],
    ['a folder to open', { kind: 'synced-open', item: { kind: 'folder', relPath: 'plans' } }],
    ['the folder root to open', { kind: 'synced-open', item: { kind: 'root' } }],
    ['an unknown item kind', { kind: 'synced-reveal', item: { kind: 'project' } }],
    ['an absolute path', { kind: 'synced-reveal', item: { kind: 'asset', relPath: '/etc/hosts' } }],
    ['a drive path', { kind: 'synced-open', item: { kind: 'asset', relPath: 'C:\\x.png' } }],
    [
      'a climbing path',
      { kind: 'synced-reveal', item: { kind: 'folder', relPath: 'plans/../..' } },
    ],
    ['a NUL byte', { kind: 'synced-open', item: { kind: 'document', documentPath: 'no\0tes' } }],
    ['an empty path', { kind: 'synced-reveal', item: { kind: 'document', documentPath: '' } }],
    ['no item', { kind: 'synced-open' }],
  ] as const)(
    'a payload with %s is refused as invalid before the agent is asked',
    async (_label, request) => {
      const rig = syncedRig({ [BRAIN]: boundAgent() });

      await expect(rig.dispatch(request as unknown as CloudDispatchRequest)).resolves.toEqual({
        kind: request.kind,
        result: { ok: false, reason: 'invalid-request' },
      });
      expect(asked).toEqual([]);
      expect(revealed).toEqual([]);
      expect(opened).toEqual([]);
    },
  );

  const OVER_LONG_PATHS = [
    ['one name a megabyte long', 'a'.repeat(1_000_000)],
    ['a hundred thousand characters of short names', `${'plans/'.repeat(20_000)}photo.png`],
    ['fifty thousand control characters', '\u0001'.repeat(50_000)],
  ] as const;

  const PATH_FIELDS = [
    {
      target: 'a reveal of an asset',
      kind: 'synced-reveal',
      handler: 'syncedReveal',
      item: (path: string) => ({ kind: 'asset', relPath: path }),
      pathField: 'item.relPath',
      wellFormed: { kind: 'asset', relPath: 'assets/photo.png' },
      revealedAt: ['assets/photo.png'],
      openedAt: [],
    },
    {
      target: 'an open of an asset',
      kind: 'synced-open',
      handler: 'syncedOpen',
      item: (path: string) => ({ kind: 'asset', relPath: path }),
      pathField: 'item.relPath',
      wellFormed: { kind: 'asset', relPath: 'report.docx' },
      revealedAt: [],
      openedAt: ['report.docx'],
    },
    {
      target: 'a reveal of a document',
      kind: 'synced-reveal',
      handler: 'syncedReveal',
      item: (path: string) => ({ kind: 'document', documentPath: path }),
      pathField: 'item.documentPath',
      wellFormed: { kind: 'document', documentPath: 'notes' },
      revealedAt: ['Notes.md'],
      openedAt: [],
    },
    {
      target: 'an open of a document',
      kind: 'synced-open',
      handler: 'syncedOpen',
      item: (path: string) => ({ kind: 'document', documentPath: path }),
      pathField: 'item.documentPath',
      wellFormed: { kind: 'document', documentPath: 'notes' },
      revealedAt: [],
      openedAt: ['Notes.md'],
    },
    {
      target: 'a reveal of a folder',
      kind: 'synced-reveal',
      handler: 'syncedReveal',
      item: (path: string) => ({ kind: 'folder', relPath: path }),
      pathField: 'item.relPath',
      wellFormed: { kind: 'folder', relPath: 'plans/sub' },
      revealedAt: ['plans/sub'],
      openedAt: [],
    },
  ] as const;

  test.each(
    PATH_FIELDS.flatMap((field) =>
      OVER_LONG_PATHS.map(
        ([shape, path]) => [`${field.target} whose path is ${shape}`, field, path] as const,
      ),
    ),
  )(
    '%s is refused as invalid before the agent is asked, and logged with the field and check that failed but not the path',
    async (_label, field, path) => {
      const rig = syncedRig({ [BRAIN]: boundAgent() });
      logged.length = 0;

      await expect(
        rig.dispatch({
          kind: field.kind,
          item: field.item(path),
        } as unknown as CloudDispatchRequest),
      ).resolves.toEqual({ kind: field.kind, result: { ok: false, reason: 'invalid-request' } });
      await expect(
        rig.dispatch({
          kind: field.kind,
          item: field.wellFormed,
        } as unknown as CloudDispatchRequest),
      ).resolves.toEqual({ kind: field.kind, result: { ok: true } });
      expect(asked).toEqual([`project ${JSON.stringify(field.wellFormed)}`]);
      expect(revealed).toEqual(field.revealedAt.map((relPath) => join(bound, relPath)));
      expect(opened).toEqual(field.openedAt.map((relPath) => join(bound, relPath)));
      expect(logged).toEqual([
        {
          level: 'warn',
          data: {
            request: field.kind,
            fields: `${field.pathField}:too_big`,
            channel: 'ok:cloud:dispatch',
            handler: field.handler,
            reason: 'invalid-request',
          },
          message: 'IPC error: ok:cloud:dispatch — invalid-request',
        },
      ]);
    },
  );

  test("a synced document, asset and folder whose names reach the file system's 255-byte limit are still revealed and opened", async () => {
    const folder = `${'a'.repeat(255)}/${'b'.repeat(255)}`;
    const documentPath = `${folder}/${'d'.repeat(252)}`;
    const document = `${documentPath}.md`;
    const asset = `${folder}/${'c'.repeat(250)}.docx`;
    mkdirSync(join(bound, folder), { recursive: true });
    writeFileSync(join(bound, document), '# deep\n');
    writeFileSync(join(bound, asset), 'docx');
    const rig = syncedRig({
      [BRAIN]: recordAgent(bound, {
        [`document:${documentPath}`]: [document, 'file'],
        [`asset:${asset}`]: [asset, 'file'],
        [`folder:${folder}`]: [folder, 'folder'],
      }),
    });

    for (const item of [
      { kind: 'document', documentPath },
      { kind: 'asset', relPath: asset },
      { kind: 'folder', relPath: folder },
    ]) {
      await expect(reveal(rig, item)).resolves.toEqual({
        kind: 'synced-reveal',
        result: { ok: true },
      });
    }
    for (const item of [
      { kind: 'document', documentPath },
      { kind: 'asset', relPath: asset },
    ]) {
      await expect(open(rig, item)).resolves.toEqual({ kind: 'synced-open', result: { ok: true } });
    }
    expect(revealed).toEqual([join(bound, document), join(bound, asset), join(bound, folder)]);
    expect(opened).toEqual([join(bound, document), join(bound, asset)]);
  });

  test("a reveal and an open whose item paths run to about four thousand characters of short names, past macOS's path limit and within Linux's, reach the agent and return its answer", async () => {
    const deep = 'plans/'.repeat(665);
    const reveals = [
      { kind: 'asset', relPath: `${deep}photo.png` },
      { kind: 'document', documentPath: `${deep}roadmap` },
      { kind: 'folder', relPath: `${deep}sub` },
    ] as const;
    const opens = [
      { kind: 'asset', relPath: `${deep}report.docx` },
      { kind: 'document', documentPath: `${deep}roadmap` },
    ] as const;
    const lengths = [...reveals, ...opens].map((item) =>
      item.kind === 'document' ? item.documentPath.length : item.relPath.length,
    );
    expect(Math.min(...lengths)).toBeGreaterThan(1_024);
    expect(Math.max(...lengths)).toBeLessThan(4_096);
    const rig = syncedRig({ [BRAIN]: boundAgent() });

    for (const item of reveals) {
      await expect(reveal(rig, item)).resolves.toEqual({
        kind: 'synced-reveal',
        result: { ok: false, reason: 'not-in-folder' },
      });
    }
    for (const item of opens) {
      await expect(open(rig, item)).resolves.toEqual({
        kind: 'synced-open',
        result: { ok: false, reason: 'not-in-folder' },
      });
    }
    expect(asked).toEqual([...reveals, ...opens].map((item) => `project ${JSON.stringify(item)}`));
    expect(revealed).toEqual([]);
    expect(opened).toEqual([]);
  });

  test('with the agent not running, folder sync off, the item not synced, the synced folder gone, the agent unable to read it or unable to answer, nothing is revealed or opened', async () => {
    const notes = { kind: 'document', documentPath: 'notes' };
    const cases: readonly [Rig, string][] = [
      [syncedRig({ [BRAIN]: boundAgent() }, 'could-not-start'), 'not-running'],
      [syncedRig({}), 'not-bound'],
      [syncedRig({ [BRAIN]: () => ({ kind: 'not-in-folder' }) }), 'not-in-folder'],
      [syncedRig({ [BRAIN]: () => ({ kind: 'folder-missing' }) }), 'folder-missing'],
      [syncedRig({ [BRAIN]: () => ({ kind: 'disk-error' }) as SyncedLocation }), 'disk'],
      [syncedRig({ [BRAIN]: () => ({ kind: 'unanswered', reason: 'busy' }) }), 'busy'],
      [
        syncedRig({ [BRAIN]: () => synced(join(root, 'moved-away'), 'Notes.md') }),
        'folder-missing',
      ],
    ];

    for (const [rig, reason] of cases) {
      await expect(reveal(rig, notes)).resolves.toEqual({
        kind: 'synced-reveal',
        result: { ok: false, reason },
      });
      await expect(open(rig, notes)).resolves.toEqual({
        kind: 'synced-open',
        result: { ok: false, reason },
      });
    }
    expect(revealed).toEqual([]);
    expect(opened).toEqual([]);
  });

  test('each refused reveal or open logs once at the dispatch handler with its kind, its reason and, for a disk refusal, the step that failed, and a success logs nothing', async () => {
    const agent = boundAgent();
    const rig = syncedRig({
      [BRAIN]: (item) =>
        item.kind === 'asset' && item.relPath === 'locked/shot.png'
          ? ({ kind: 'disk-error' } as SyncedLocation)
          : agent(item),
    });
    logged.length = 0;

    await reveal(rig, { kind: 'document', documentPath: 'not-synced-yet' });
    await open(rig, { kind: 'asset', relPath: 'logo.svg' });
    await reveal(rig, { kind: 'asset', relPath: 'assets/photo.png' });
    await open(rig, { kind: 'asset', relPath: 'locked/shot.png' });

    expect(revealed).toEqual([join(bound, 'assets', 'photo.png')]);
    expect(logged).toEqual([
      {
        level: 'warn',
        data: {
          request: 'synced-reveal',
          channel: 'ok:cloud:dispatch',
          handler: 'syncedReveal',
          reason: 'not-in-folder',
        },
        message: 'IPC error: ok:cloud:dispatch — not-in-folder',
      },
      {
        level: 'warn',
        data: {
          request: 'synced-open',
          channel: 'ok:cloud:dispatch',
          handler: 'syncedOpen',
          reason: 'extension-blocked',
        },
        message: 'IPC error: ok:cloud:dispatch — extension-blocked',
      },
      {
        level: 'warn',
        data: {
          request: 'synced-open',
          step: 'agent',
          channel: 'ok:cloud:dispatch',
          handler: 'syncedOpen',
          reason: 'disk',
        },
        message: 'IPC error: ok:cloud:dispatch — disk',
      },
    ]);
  });

  test('a synced folder that is a symlink loop refuses as a missing folder, not as the item escaping it, and logs the failing step and errno code without paths', async () => {
    const looped = join(root, 'looped');
    symlinkSync(looped, looped);
    const rig = syncedRig({ [BRAIN]: () => synced(looped, 'Notes.md') });
    const notes = { kind: 'document', documentPath: 'notes' };
    logged.length = 0;

    await expect(reveal(rig, notes)).resolves.toEqual({
      kind: 'synced-reveal',
      result: { ok: false, reason: 'folder-missing' },
    });
    await expect(open(rig, notes)).resolves.toEqual({
      kind: 'synced-open',
      result: { ok: false, reason: 'folder-missing' },
    });

    expect(revealed).toEqual([]);
    expect(opened).toEqual([]);
    expect(logged.map((entry) => entry.data)).toEqual([
      {
        request: 'synced-reveal',
        step: 'folder',
        errCode: 'ELOOP',
        channel: 'ok:cloud:dispatch',
        handler: 'syncedReveal',
        reason: 'folder-missing',
      },
      {
        request: 'synced-open',
        step: 'folder',
        errCode: 'ELOOP',
        channel: 'ok:cloud:dispatch',
        handler: 'syncedOpen',
        reason: 'folder-missing',
      },
    ]);
  });
});

describe('ok:cloud:dispatch local-only-list', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-cloud-ipc-local-only-')));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function localOnlyRig(folders: Readonly<Record<string, string>>): Rig {
    return makeRig(
      'Team notes',
      ASSET_WRITER_NOT_UNDER_TEST,
      ASSET_FILES_NOT_UNDER_TEST,
      ASSET_STATUS_NOT_UNDER_TEST,
      CLOSE_GUARD_NOT_UNDER_TEST,
      ASSET_LINK_LEASES_NOT_UNDER_TEST,
      undefined,
      SYNCED_FILES_NOT_UNDER_TEST,
      undefined,
      createLocalOnlyFiles({
        boundFolder: (boundUrl) => folders[boundUrl] ?? null,
        openSafely: async () => {
          throw new Error('opening is not under test');
        },
        showItemInFolder: () => {
          throw new Error('revealing is not under test');
        },
      }),
    );
  }

  test("each cloud window lists only its own brain's linked folder, and a local window is refused", async () => {
    const OTHER_BRAIN = 'https://cloud.example/projects/22222222-2222-4222-8222-222222222222';
    const OTHER_BRAIN_WINDOW = 11;
    const mine = join(root, 'mine');
    const theirs = join(root, 'theirs');
    mkdirSync(mine);
    mkdirSync(theirs);
    writeFileSync(join(mine, '.env'), 'MINE=1\n');
    writeFileSync(join(theirs, '.env.local'), 'THEIRS=1\n');
    const rig = localOnlyRig({ [BRAIN]: mine, [OTHER_BRAIN]: theirs });
    const cloudWindowSpec = rig.runtime.cloudWindowSpec;
    rig.runtime.cloudWindowSpec = (id) =>
      id === OTHER_BRAIN_WINDOW
        ? { ...spec('Other project'), projectUrl: OTHER_BRAIN }
        : cloudWindowSpec(id);
    const request = { kind: 'local-only-list', path: '', limit: 50 } as CloudDispatchRequest;

    await expect(rig.dispatch(request)).resolves.toMatchObject({
      kind: 'local-only-list',
      result: { ok: true, entries: [{ name: '.env', kind: 'file' }] },
    });
    await expect(rig.dispatch(request, OTHER_BRAIN_WINDOW)).resolves.toMatchObject({
      kind: 'local-only-list',
      result: { ok: true, entries: [{ name: '.env.local', kind: 'file' }] },
    });
    await expect(rig.dispatch(request, LOCAL_WINDOW)).resolves.toEqual({
      kind: 'local-only-list',
      result: { ok: false, reason: 'not-cloud-window' },
    });
  });

  test('a linked folder that is a symlink loop logs the failing step and errno code, and a brain with no linked folder logs nothing', async () => {
    const looped = join(root, 'looped');
    symlinkSync(looped, looped);
    const request = { kind: 'local-only-list', path: '', limit: 50 } as CloudDispatchRequest;
    logged.length = 0;

    await expect(localOnlyRig({ [BRAIN]: looped }).dispatch(request)).resolves.toEqual({
      kind: 'local-only-list',
      result: { ok: false, reason: 'disk' },
    });
    await expect(localOnlyRig({}).dispatch(request)).resolves.toEqual({
      kind: 'local-only-list',
      result: { ok: false, reason: 'not-bound' },
    });

    expect(logged.map((entry) => entry.data)).toEqual([
      {
        request: 'local-only-list',
        step: 'folder',
        errCode: 'ELOOP',
        channel: 'ok:cloud:dispatch',
        handler: 'localOnlyList',
        reason: 'disk',
      },
    ]);
  });
});

describe('ok:cloud:dispatch local-render', () => {
  test("answers the sending window's own local files, and nothing to any other window", async () => {
    const rig = makeRig();

    await expect(rig.dispatch({ kind: 'local-render' })).resolves.toEqual({
      kind: 'local-render',
      result: LOCAL_RENDER,
    });
    await expect(rig.dispatch({ kind: 'local-render' }, LOCAL_WINDOW)).resolves.toEqual({
      kind: 'local-render',
      result: null,
    });
  });
});

describe('ok:cloud:dispatch asset-status-seed', () => {
  const OTHER_BRAIN = 'https://cloud.example/projects/22222222-2222-4222-8222-222222222222';

  function relayRig() {
    const sent: { windowId: number; event: unknown }[] = [];
    const relay = createAssetStatusRelay({
      windows: () =>
        [CLOUD_WINDOW, LOCAL_WINDOW].map((id) => ({
          id,
          send: (event) => sent.push({ windowId: id, event }),
        })),
      brainOf: (id) => (id === CLOUD_WINDOW ? BRAIN : null),
    });
    relay.observe(BRAIN, {
      kind: 'upload-status',
      relPath: 'mine.png',
      status: { kind: 'waiting-for-connection' },
    });
    relay.observe(OTHER_BRAIN, {
      kind: 'upload-status',
      relPath: 'theirs.png',
      status: { kind: 'retrying' },
    });
    return { relay, sent };
  }

  test("answers the sending window's project only, never another brain's files", async () => {
    const { relay } = relayRig();
    const rig = makeRig(
      'Team notes',
      ASSET_WRITER_NOT_UNDER_TEST,
      ASSET_FILES_NOT_UNDER_TEST,
      relay,
    );

    await expect(rig.dispatch({ kind: 'asset-status-seed' })).resolves.toEqual({
      kind: 'asset-status-seed',
      result: [{ kind: 'status', relPath: 'mine.png', status: { kind: 'waiting-for-connection' } }],
    });
  });

  test('answers nothing to a window that is not a cloud brain window', async () => {
    const { relay } = relayRig();
    const rig = makeRig(
      'Team notes',
      ASSET_WRITER_NOT_UNDER_TEST,
      ASSET_FILES_NOT_UNDER_TEST,
      relay,
    );

    await expect(rig.dispatch({ kind: 'asset-status-seed' }, LOCAL_WINDOW)).resolves.toEqual({
      kind: 'asset-status-seed',
      result: [],
    });
  });

  test('a file removed through the window leaves the seed and its brain window hears it', async () => {
    const { relay, sent } = relayRig();
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-cloud-ipc-asset-seed-')));
    try {
      writeFileSync(join(root, 'mine.png'), 'bytes');
      const drops = pendingDrops();
      drops.pending(BRAIN, 'mine.png', 'bytes');
      const rig = makeRig(
        'Team notes',
        ASSET_WRITER_NOT_UNDER_TEST,
        createAssetFileActions({
          roots: (boundUrl) => (boundUrl === BRAIN ? [{ kind: 'folder', folder: root }] : []),
          showItemInFolder: () => {},
          removeGate: drops.gate,
          onRemoved: (boundUrl, relPath) => relay.removed(boundUrl, relPath),
        }),
        relay,
      );

      await rig.dispatch({ kind: 'asset-remove', relPath: 'mine.png' });

      await expect(rig.dispatch({ kind: 'asset-status-seed' })).resolves.toEqual({
        kind: 'asset-status-seed',
        result: [],
      });
      expect(sent.at(-1)).toEqual({
        windowId: CLOUD_WINDOW,
        event: { kind: 'removed', relPath: 'mine.png' },
      });
      expect(relay.seed(OTHER_BRAIN)).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('ok:cloud:dispatch asset-link-lease', () => {
  function leaseRig() {
    const forwarded: string[] = [];
    const leases = createAssetLinkLeases({
      lease: (boundUrl, lease) => forwarded.push(`lease ${boundUrl} ${lease.relPath}`),
      release: (boundUrl, lease) => forwarded.push(`release ${boundUrl} ${lease.relPath}`),
    });
    const rig = makeRig('Team notes', undefined, undefined, undefined, undefined, leases);
    return { rig, forwarded };
  }

  const TAKE = {
    kind: 'asset-link-lease',
    projectUrl: BRAIN,
    action: 'take',
    relPath: 'notes/shot.png',
    parentPath: 'notes.md',
  } as const;

  test('a lease is held for the sending window brain until that window is destroyed', async () => {
    const { rig, forwarded } = leaseRig();
    const sender = Object.assign(new EventEmitter(), { id: CLOUD_WINDOW });

    await expect(rig.dispatch(TAKE, sender)).resolves.toEqual({
      kind: 'asset-link-lease',
      result: { ok: true },
    });
    expect(forwarded).toEqual([`lease ${BRAIN} notes/shot.png`]);

    sender.emit('destroyed');
    expect(forwarded).toEqual([`lease ${BRAIN} notes/shot.png`, `release ${BRAIN} notes/shot.png`]);
  });

  test.each([
    ['another brain', brainView(2)],
    ['Home', { kind: 'home', place: null } satisfies WindowView],
  ])(
    'a lease taken while a window shows a brain is released after that window shows %s',
    async (_label, next) => {
      const { rig, forwarded } = leaseRig();
      const report = showBrainsIn(rig, brainView(1));
      const sender = Object.assign(new EventEmitter(), { id: CLOUD_WINDOW });
      const lease = { ...TAKE, projectUrl: brainUrl(1) };

      await rig.dispatch(lease, sender);
      report(next);
      await expect(rig.dispatch({ ...lease, action: 'release' }, sender)).resolves.toEqual({
        kind: 'asset-link-lease',
        result: { ok: true },
      });

      expect(forwarded).toEqual([
        `lease ${brainUrl(1)} notes/shot.png`,
        `release ${brainUrl(1)} notes/shot.png`,
      ]);
    },
  );

  test('a window that is not a cloud window cannot take a lease', async () => {
    const { rig, forwarded } = leaseRig();
    const sender = Object.assign(new EventEmitter(), { id: LOCAL_WINDOW });

    await expect(rig.dispatch(TAKE, sender)).resolves.toEqual({
      kind: 'asset-link-lease',
      result: { ok: false, reason: 'not-cloud-window' },
    });
    sender.emit('destroyed');
    expect(forwarded).toEqual([]);
  });
});

describe('ok:cloud:dispatch close-decision', () => {
  function blockedCloudWindow() {
    const closes: number[] = [];
    const hooks: {
      created?: (window: CloseGuardWindow) => void;
      close?: () => void;
      unload?: (event: { preventDefault(): void }) => void;
    } = {};
    const guard = installCloudCloseGuard({
      onWindowCreated: (listener) => {
        hooks.created = listener;
      },
      onBeforeQuit: () => {},
      canAsk: () => true,
      signal: () => {},
      quit: () => {},
      defer: () => {},
    });
    hooks.created?.({
      webContents: {
        id: CLOUD_WINDOW,
        navigationHistory: { getActiveIndex: () => 0, goToIndex: () => {} },
        reload: () => {},
        reloadIgnoringCache: () => {},
        on: (
          event:
            | 'will-prevent-unload'
            | 'did-start-navigation'
            | 'did-frame-navigate'
            | 'did-navigate-in-page',
          listener,
        ) => {
          if (event === 'will-prevent-unload') hooks.unload = listener;
        },
      },
      on: (event: 'close' | 'closed', listener: () => void) => {
        if (event === 'close') hooks.close = listener;
      },
      close: () => {
        closes.push(CLOUD_WINDOW);
      },
    });
    hooks.close?.();
    hooks.unload?.({ preventDefault: () => {} });
    return { guard, closes };
  }

  test('the window whose close was blocked decides, and leaving closes it', async () => {
    const { guard, closes } = blockedCloudWindow();
    const rig = makeRig(
      'Team notes',
      ASSET_WRITER_NOT_UNDER_TEST,
      ASSET_FILES_NOT_UNDER_TEST,
      ASSET_STATUS_NOT_UNDER_TEST,
      guard,
    );

    await expect(rig.dispatch({ kind: 'close-decision', decision: 'leave' })).resolves.toEqual({
      kind: 'close-decision',
      result: { ok: true },
    });
    expect(closes).toEqual([CLOUD_WINDOW]);
  });

  test('another window cannot decide for the blocked one', async () => {
    const { guard, closes } = blockedCloudWindow();
    const rig = makeRig(
      'Team notes',
      ASSET_WRITER_NOT_UNDER_TEST,
      ASSET_FILES_NOT_UNDER_TEST,
      ASSET_STATUS_NOT_UNDER_TEST,
      guard,
    );

    for (const sender of [LOCAL_WINDOW, HOME_WINDOW]) {
      await expect(
        rig.dispatch({ kind: 'close-decision', decision: 'leave' }, sender),
      ).resolves.toEqual({
        kind: 'close-decision',
        result: { ok: false, reason: 'not-blocked' },
      });
    }
    expect(closes).toEqual([]);
  });
});

test('suggest-folder uses the existing folder manager and bind-folder forwards an explicit destination', async () => {
  const rig = makeRig();
  const suggestFolder = vi.fn(async () => ({
    ok: true as const,
    folder: '/home/test/OpenKnowledge/Team/Notes',
    source: 'default' as const,
  }));
  const bind = vi.fn(async () => ({
    ok: true as const,
    folder: '/home/test/OpenKnowledge/Team/Notes',
  }));
  rig.folderBindings.suggestFolder = suggestFolder;
  rig.folderBindings.bind = bind;
  await expect(rig.dispatch({ kind: 'suggest-folder', brainUrl: BRAIN })).resolves.toMatchObject({
    kind: 'suggest-folder',
    result: { source: 'default' },
  });
  expect(suggestFolder).toHaveBeenCalledWith(BRAIN, 'Team notes');
  await rig.dispatch({
    kind: 'bind-folder',
    brainUrl: BRAIN,
    folder: '/home/test/OpenKnowledge/Team/Notes',
  });
  expect(bind).toHaveBeenCalledWith(BRAIN, 'Team notes', '/home/test/OpenKnowledge/Team/Notes');
});

test('an unsupported host method becomes a typed unavailable suggestion before Electron serialization', async () => {
  const rig = makeRig();
  const unsupported = serveMethodRelay({}, []);
  rig.folderBindings.suggestFolder = async () => {
    await unsupported({ method: 'suggestFolder', args: [] }, {} as never);
    throw new Error('The older host unexpectedly answered');
  };
  await expect(rig.dispatch({ kind: 'suggest-folder', brainUrl: BRAIN })).resolves.toEqual({
    kind: 'suggest-folder',
    result: { ok: false, reason: 'unavailable' },
  });
});

test.each(['suggest-folder', 'bind-folder'] as const)(
  '%s admits only the main frame of the window that owns the brain and logs subframe refusals',
  async (kind) => {
    const rig = makeRig();
    const suggestion = vi.fn(async () => ({
      ok: true as const,
      folder: '/safe/Notes',
      source: 'default' as const,
    }));
    const bind = vi.fn(async () => ({ ok: true as const, folder: '/safe/Notes' }));
    rig.folderBindings.suggestFolder = suggestion;
    rig.folderBindings.bind = bind;
    const handler = handlers.get('ok:cloud:dispatch');
    if (handler === undefined) throw new Error('Dispatch missing');
    const request = {
      kind,
      brainUrl: BRAIN,
      ...(kind === 'bind-folder' ? { folder: '/safe/Notes' } : {}),
    };
    const main = { frameTreeNodeId: 1 };
    for (const event of [
      { sender: { id: UNTRUSTED_SENDER, mainFrame: main }, senderFrame: main },
      { sender: { id: LOCAL_WINDOW, mainFrame: main }, senderFrame: main },
    ]) {
      await expect(handler(event, request)).rejects.toThrow('only access');
    }
    for (const event of [
      { sender: { id: CLOUD_WINDOW, mainFrame: main }, senderFrame: { frameTreeNodeId: 2 } },
      { sender: { id: CLOUD_WINDOW, mainFrame: main }, senderFrame: null },
    ]) {
      await expect(handler(event, request)).resolves.toMatchObject({
        kind,
        result: { ok: false, reason: kind === 'suggest-folder' ? 'lookup' : 'error' },
      });
    }
    for (const sender of [CLOUD_WINDOW, HOME_WINDOW]) {
      await expect(
        rig.dispatch({ ...request, brainUrl: 'https://cloud.example/projects/other' }, sender),
      ).rejects.toThrow('only access');
    }
    for (const boundUrl of [
      `${BRAIN} `,
      `https://cloud.example/projects/other#${'x'.repeat(5_000)}`,
    ]) {
      for (const sender of [CLOUD_WINDOW, LOCAL_WINDOW]) {
        await expect(rig.dispatch({ ...request, brainUrl: boundUrl }, sender)).rejects.toThrow(
          'only access',
        );
      }
    }
    expect(rig.warnings.map((entry) => entry.data)).toEqual(
      ['subframe', 'subframe'].map((reason) => ({
        event: 'desktop-cloud-folder-setup-declined',
        kind,
        reason,
      })),
    );
    expect(suggestion).not.toHaveBeenCalled();
    expect(bind).not.toHaveBeenCalled();
    await expect(rig.dispatch(request, CLOUD_WINDOW)).resolves.toMatchObject({
      kind,
      result: { ok: true },
    });
  },
);

test('device mode refuses Cloud calls and leaves host status available', async () => {
  const rig = makeRig(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    null,
    null,
  );
  await expect(rig.dispatch({ kind: 'account-state' })).rejects.toThrow('Local brains only');
  await expect(rig.dispatch({ kind: 'bind-folder', brainUrl: BRAIN })).rejects.toThrow(
    'Local brains only',
  );
  await expect(rig.dispatch({ kind: 'background-host-status' })).resolves.toMatchObject({
    kind: 'background-host-status',
  });
  expect(rig.calls).toEqual([]);
  rig.teardown();
});

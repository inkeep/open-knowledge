import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { AdmissionReplicaRetentionError } from '../admission-retention.ts';
import { FolderSyncBackupError, FolderSyncStateError } from '../custody-preservation.ts';
import { FolderSyncIdentitySlot } from '../folder-sync/identity.ts';
import { CustodyTooNewError, type DaemonEvent, ResidentLimitError } from '../index.ts';
import {
  classifyFolderHostError,
  type FolderHostHandle,
  type FolderHostIncomingMessage,
  type FolderHostOutgoingMessage,
  type SetupFolderHostDeps,
  setupFolderHost,
} from './folder-host.ts';

class FakeParentPort {
  readonly sent: FolderHostOutgoingMessage[] = [];
  #handler: ((event: { data: unknown }) => void) | null = null;

  on(_event: 'message', handler: (event: { data: unknown }) => void): void {
    this.#handler = handler;
  }

  postMessage(value: FolderHostOutgoingMessage): void {
    this.sent.push(value);
  }

  deliver(msg: FolderHostIncomingMessage): void {
    this.#handler?.({ data: msg });
  }
}

interface FakeCoordinator {
  hasPendingAdmissionRetention: boolean;
  stop: ReturnType<typeof vi.fn>;
  retryDoc: ReturnType<typeof vi.fn>;
  recheckUpload: ReturnType<typeof vi.fn>;
  repairDoc: ReturnType<typeof vi.fn>;
  resolveDoc: ReturnType<typeof vi.fn>;
  conflictContent: ReturnType<typeof vi.fn>;
  history: ReturnType<typeof vi.fn>;
  repairFolder: ReturnType<typeof vi.fn>;
  rescan: ReturnType<typeof vi.fn>;
  uploadNow: ReturnType<typeof vi.fn>;
  removeLinks: ReturnType<typeof vi.fn>;
  leaseLinks: ReturnType<typeof vi.fn>;
  releaseLinks: ReturnType<typeof vi.fn>;
  inheritStatuses: ReturnType<typeof vi.fn>;
  reconcileNow: ReturnType<typeof vi.fn>;
  startNow: ReturnType<typeof vi.fn>;
  drainCheck: ReturnType<typeof vi.fn>;
  endUploads: ReturnType<typeof vi.fn>;
  oweEnds: ReturnType<typeof vi.fn>;
  localCopy: ReturnType<typeof vi.fn>;
  localCopies: ReturnType<typeof vi.fn>;
  safetyStatus: ReturnType<typeof vi.fn>;
  reconnectRoot: ReturnType<typeof vi.fn>;
  confirmRootReplacement: ReturnType<typeof vi.fn>;
  reviewStatus: ReturnType<typeof vi.fn>;
  reviewPage: ReturnType<typeof vi.fn>;
  reviewRefresh: ReturnType<typeof vi.fn>;
  reviewKeepPaused: ReturnType<typeof vi.fn>;
  reviewResume: ReturnType<typeof vi.fn>;
  reviewApprove: ReturnType<typeof vi.fn>;
  stageConflictChoice: ReturnType<typeof vi.fn>;
  unstageConflictChoice: ReturnType<typeof vi.fn>;
  reviewItemContent: ReturnType<typeof vi.fn>;
  disableBinding: ReturnType<typeof vi.fn>;
  reenableBinding: ReturnType<typeof vi.fn>;
  gitCoverage: ReturnType<typeof vi.fn>;
  confirmGitCoverage: ReturnType<typeof vi.fn>;
  syncedLocation: ReturnType<typeof vi.fn>;
}

const REVISION = 'a'.repeat(64);

const HELD_STATUS = {
  bindingId: 'binding-1',
  phase: 'paused',
  generation: 7,
  holds: [{ kind: 'root-missing', since: 1, detail: { cause: 'absent' } }],
  rescanRequired: false,
};

interface DaemonStub {
  module: Awaited<ReturnType<SetupFolderHostDeps['importDaemon']>>;
  readHeaders(): Promise<Readonly<Record<string, string>>>;
  fireAuthFailure(message: string): void;
  emit(event: Parameters<NonNullable<StartConfig['onEvent']>>[0]): void;
  startCalls: StartConfig[];
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  initTelemetry: ReturnType<typeof vi.fn>;
  flushTelemetry: ReturnType<typeof vi.fn>;
  coordinator: FakeCoordinator;
}

type StartConfig = {
  folder: string;
  serverUrl: string;
  workspaceId: string;
  stateDir: string;
  backupsRoot?: string;
  mode?: string;
  principal?: () => string | null;
  transport?: unknown;
  folderSync?: { identity?: unknown };
  onEvent?: (event: { kind: string }) => void;
  onAdmissionRetentionPending?: () => void;
  onAdmissionRetentionSettled?: () => void;
};

class FakeAuthError extends Error {
  constructor(message = 'auth failed') {
    super(message);
    this.name = 'DaemonAuthenticationError';
  }
}

function makeDaemonStub(
  opts: { startError?: unknown; startGate?: Promise<void> } = {},
): DaemonStub {
  const startCalls: StartConfig[] = [];
  const stop = vi.fn(async () => {});
  const coordinator: FakeCoordinator = {
    hasPendingAdmissionRetention: false,
    stop,
    retryDoc: vi.fn(async () => ({ ok: true })),
    recheckUpload: vi.fn(async () => 'wait'),
    repairDoc: vi.fn(async () => ({ ok: true })),
    resolveDoc: vi.fn(async () => ({ ok: true })),
    conflictContent: vi.fn(async () => null),
    history: vi.fn(() => []),
    repairFolder: vi.fn(async () => ({ ok: true })),
    rescan: vi.fn(async () => {}),
    uploadNow: vi.fn(() => ({ kind: 'accepted' })),
    removeLinks: vi.fn(() => ({ kind: 'accepted', links: 2 })),
    leaseLinks: vi.fn(() => ({ kind: 'accepted' })),
    releaseLinks: vi.fn(() => ({ kind: 'refused', reason: 'invalid-lease' })),
    inheritStatuses: vi.fn(() => ({ kind: 'accepted', inherited: 2 })),
    reconcileNow: vi.fn(async () => {}),
    startNow: vi.fn(async () => ({ kind: 'accepted' })),
    drainCheck: vi.fn(async () => ({ kind: 'pending' })),
    endUploads: vi.fn(async () => ({
      kind: 'ended',
      ended: 1,
      unreachable: 0,
      refused: 0,
      owed: 0,
    })),
    oweEnds: vi.fn(async () => ({ kind: 'owed', owed: 2 })),
    localCopy: vi.fn(() => ({
      kind: 'copy',
      copy: { relPath: 'notes/shot.png', state: 'settled', sha256: 'a'.repeat(64) },
    })),
    localCopies: vi.fn(() => ({
      kind: 'copies',
      copies: [{ relPath: 'notes/new.png', state: 'pending' }],
    })),
    safetyStatus: vi.fn(() => HELD_STATUS),
    reconnectRoot: vi.fn(() => ({ ok: true, status: { ...HELD_STATUS, holds: [] } })),
    confirmRootReplacement: vi.fn(() => ({
      ok: false,
      reason: 'stale',
      message: 'changed',
      status: HELD_STATUS,
    })),
    reviewStatus: vi.fn(async () => ({ ok: true, status: HELD_STATUS, review: null })),
    reviewPage: vi.fn(() => ({ ok: false, reason: 'no-review', status: HELD_STATUS })),
    reviewRefresh: vi.fn(async () => ({ ok: true, status: HELD_STATUS, review: null })),
    reviewKeepPaused: vi.fn(() => ({ ok: true, status: HELD_STATUS, keptPausedAtMs: 5 })),
    reviewResume: vi.fn(async () => ({ ok: false, reason: 'not-zero-change' })),
    reviewApprove: vi.fn(async () => ({
      ok: false,
      reason: 'upgrade-required',
      missingVariants: ['document_delete'],
    })),
    stageConflictChoice: vi.fn(async () => ({
      ok: true,
      status: HELD_STATUS,
      staged: { conflictId: 'notes/a', strategy: 'cloud', stagedAtMs: 9 },
    })),
    unstageConflictChoice: vi.fn(async () => ({ ok: true, status: HELD_STATUS })),
    reviewItemContent: vi.fn(async () => ({
      ok: true,
      local: { kind: 'absent' },
      cloud: { kind: 'document', text: '# A\n' },
    })),
    disableBinding: vi.fn(() => ({
      ok: true,
      status: {
        ...HELD_STATUS,
        holds: [{ kind: 'binding-disabled', since: 2, detail: { cause: 'turned-off' } }],
      },
    })),
    reenableBinding: vi.fn(() => ({
      ok: false,
      reason: 'wrong-account',
      message: 'no',
      status: HELD_STATUS,
    })),
    gitCoverage: vi.fn(async () => ({
      ok: true,
      status: HELD_STATUS,
      report: { coverageRevision: 'f'.repeat(64), policyRevision: 0, policyState: 'none' },
    })),
    confirmGitCoverage: vi.fn(async () => ({
      ok: false,
      reason: 'coverage-changed',
      message: 'changed',
      status: HELD_STATUS,
      coverageRevision: 'e'.repeat(64),
    })),
    syncedLocation: vi.fn(async () => ({ kind: 'located', relPath: 'Notes.md', entry: 'file' })),
  };
  let capturedReadHeaders: (() => Promise<Readonly<Record<string, string>>>) | null = null;
  const authFailureListeners = new Set<(err: Error) => void>();
  let capturedOnEvent: ((event: { kind: string }) => void) | null = null;
  const start = vi.fn(async (config: StartConfig) => {
    startCalls.push(config);
    capturedOnEvent = config.onEvent ?? null;
    if (opts.startGate !== undefined) await opts.startGate;
    if (opts.startError !== undefined) throw opts.startError;
    return coordinator;
  });
  const initTelemetry = vi.fn(() => {});
  const flushTelemetry = vi.fn(async () => {});

  const module = {
    DaemonAuthenticationError: FakeAuthError,
    createAuthenticatedTransport: (
      _brainUrl: string,
      readHeaders: () => Promise<Readonly<Record<string, string>>>,
    ) => {
      capturedReadHeaders = readHeaders;
      return {
        fetch: async () => new Response(null),
        onAuthFailure: (listener: (err: Error) => void) => {
          authFailureListeners.add(listener);
          return () => authFailureListeners.delete(listener);
        },
      };
    },
    SyncCoordinator: { start },
    FolderSyncIdentitySlot,
    initDaemonTelemetry: initTelemetry,
    shutdownDaemonTelemetry: flushTelemetry,
  };

  return {
    module: module as unknown as DaemonStub['module'],
    readHeaders: () => {
      if (capturedReadHeaders === null) throw new Error('transport was never built');
      return capturedReadHeaders();
    },
    fireAuthFailure: (message) => {
      for (const listener of authFailureListeners) listener(new FakeAuthError(message));
    },
    emit: (event) => {
      capturedOnEvent?.(event as { kind: string });
    },
    startCalls,
    start,
    stop,
    initTelemetry,
    flushTelemetry,
    coordinator,
  };
}

function makeDeps(
  parentPort: FakeParentPort,
  daemon: DaemonStub,
  overrides: Partial<SetupFolderHostDeps> = {},
): SetupFolderHostDeps & { exit: ReturnType<typeof vi.fn> } {
  const exit = vi.fn((_code: number) => {});
  const base: SetupFolderHostDeps = {
    parentPort,
    importDaemon: async () => daemon.module,
    exit,
    backupsRoot: '/tmp/home/backups',
    parentPid: 4242,
    killProbe: () => {},
    onSignal: () => {},
    setInterval: () => ({ unref: () => {}, clear: () => {} }),
  };
  return { ...base, ...overrides, exit };
}

const INIT: FolderHostIncomingMessage = {
  type: 'init',
  folder: '/tmp/bound',
  serverUrl: 'https://cloud.example/projects/w1',
  workspaceId: 'w1',
  stateDir: '/tmp/state',
  mode: 'two-way',
  headers: { Cookie: 'ok_session=abc' },
  principalId: 'principal-a',
};

describe('classifyFolderHostError', () => {
  test('maps the daemon lock error to locked', () => {
    const err = new Error('folder is locked');
    err.name = 'FolderLockedError';
    expect(classifyFolderHostError(err)).toBe('locked');
  });

  test('maps the daemon authentication error to auth', () => {
    expect(classifyFolderHostError(new FakeAuthError())).toBe('auth');
  });

  test('maps a missing folder to folder-missing', () => {
    const err = Object.assign(new Error('no such dir'), { code: 'ENOENT' });
    expect(classifyFolderHostError(err)).toBe('folder-missing');
  });

  test('maps a sync database written by a newer build to host-too-old', () => {
    expect(classifyFolderHostError(new CustodyTooNewError(9, 7))).toBe('host-too-old');
  });

  test.each(['outdated', 'damaged'] as const)(
    'maps sync records that are %s to their own kind',
    (kind) => {
      expect(
        classifyFolderHostError(new FolderSyncStateError(kind, '/tmp/bound', '/tmp/backup', {})),
      ).toBe(`state-${kind}`);
    },
  );

  test('sync records that could not be backed up are a startup failure, tried again on its own', () => {
    expect(
      classifyFolderHostError(
        new FolderSyncBackupError(
          'damaged',
          '/tmp/bound',
          Object.assign(new Error('gone'), { code: 'ENOENT' }),
        ),
      ),
    ).toBe('startup');
  });

  test('maps anything else to startup', () => {
    expect(classifyFolderHostError(new Error('boom'))).toBe('startup');
    expect(classifyFolderHostError(null)).toBe('startup');
  });

  test('an authentication failure naming the resident limit stays an auth pause', () => {
    expect(classifyFolderHostError(new FakeAuthError('authenticationFailed: resident-limit'))).toBe(
      'auth',
    );
  });

  test('a ResidentLimitError is a cap', () => {
    expect(classifyFolderHostError(new ResidentLimitError('note'))).toBe('cap');
  });

  test('every other authentication failure stays an auth pause', () => {
    expect(classifyFolderHostError(new FakeAuthError('permission-denied'))).toBe('auth');
  });
});

describe('setupFolderHost init', () => {
  test('preserves the authoritative brain root in coordinator startup', async () => {
    const port = new FakeParentPort();
    const daemon = makeDaemonStub();
    const handle = setupFolderHost(makeDeps(port, daemon));
    const message = { ...INIT, projectDir: '/tmp' };
    port.deliver(message);
    await handle.readyPromise;
    expect(daemon.startCalls[0]).toMatchObject({ projectDir: '/tmp' });
  });

  test('starts the coordinator with the init payload and reports ready', async () => {
    const port = new FakeParentPort();
    const daemon = makeDaemonStub();
    const handle = setupFolderHost(makeDeps(port, daemon));

    port.deliver(INIT);
    await handle.readyPromise;

    expect(daemon.startCalls).toHaveLength(1);
    expect(daemon.startCalls[0]).toMatchObject({
      folder: '/tmp/bound',
      serverUrl: 'https://cloud.example/projects/w1',
      workspaceId: 'w1',
      stateDir: '/tmp/state',
      mode: 'two-way',
    });
    expect(daemon.startCalls[0]?.transport).toBeDefined();
    expect(daemon.startCalls[0]?.folderSync?.identity).toBeInstanceOf(FolderSyncIdentitySlot);
    expect(port.sent).toEqual([{ type: 'ready' }]);
  });

  test('an upload-only init starts the coordinator in upload-only mode', async () => {
    const port = new FakeParentPort();
    const daemon = makeDaemonStub();
    const handle = setupFolderHost(makeDeps(port, daemon));

    port.deliver({ ...INIT, mode: 'upload-only' });
    await handle.readyPromise;

    expect(daemon.startCalls.map((config) => config.mode)).toEqual(['upload-only']);
  });

  test('the coordinator reads the principal of the latest credential, and none once the credential is withdrawn', async () => {
    const port = new FakeParentPort();
    const daemon = makeDaemonStub();
    const handle = setupFolderHost(makeDeps(port, daemon));

    port.deliver(INIT);
    await handle.readyPromise;
    const principal = daemon.startCalls[0]?.principal;
    expect(principal?.()).toBe('principal-a');

    port.deliver({
      type: 'credential',
      headers: { Cookie: 'ok_session=b' },
      principalId: 'principal-b',
    });
    expect(principal?.()).toBe('principal-b');

    port.deliver({ type: 'credential', headers: null, principalId: null });
    expect(principal?.()).toBeNull();
  });

  test('a second init is ignored', async () => {
    const port = new FakeParentPort();
    const daemon = makeDaemonStub();
    const handle = setupFolderHost(makeDeps(port, daemon));

    port.deliver(INIT);
    await handle.readyPromise;
    port.deliver(INIT);
    await Promise.resolve();

    expect(daemon.startCalls).toHaveLength(1);
  });

  test('forwards coordinator events verbatim', async () => {
    const port = new FakeParentPort();
    const daemon = makeDaemonStub();
    const handle = setupFolderHost(makeDeps(port, daemon));

    port.deliver(INIT);
    await handle.readyPromise;
    daemon.emit({ kind: 'scan', done: 2, total: 9 } as never);

    expect(port.sent).toContainEqual({
      type: 'event',
      event: { kind: 'scan', done: 2, total: 9 },
    });
  });

  test('forwards per-file upload events verbatim', async () => {
    const port = new FakeParentPort();
    const daemon = makeDaemonStub();
    const handle = setupFolderHost(makeDeps(port, daemon));
    const uploadEvents: DaemonEvent[] = [
      {
        kind: 'upload-status',
        relPath: 'shots/image.png',
        status: { kind: 'leg-paused', cause: 'storage-full' },
      },
      {
        kind: 'upload-status',
        relPath: 'shots/image.png',
        status: { kind: 'held', reason: 'cloud-removed-by-member' },
      },
      {
        kind: 'upload-created',
        relPath: 'shots/image.png',
        reservedPath: 'shots/pasted-20261005-101500.png',
        uploadId: 'upload-7',
        deduped: false,
      },
      {
        kind: 'upload-settled',
        relPath: 'shots/image.png',
        finalPath: 'shots/pasted-20261005-101500.png',
      },
    ];

    port.deliver(INIT);
    await handle.readyPromise;
    for (const event of uploadEvents) daemon.emit(event as never);

    expect(port.sent.filter((message) => message.type === 'event')).toEqual(
      uploadEvents.map((event) => ({ type: 'event', event })),
    );
  });
});

describe('setupFolderHost credentials', () => {
  test('readHeaders resolves the headers pushed at init', async () => {
    const port = new FakeParentPort();
    const daemon = makeDaemonStub();
    const handle = setupFolderHost(makeDeps(port, daemon));

    port.deliver(INIT);
    await handle.readyPromise;

    await expect(daemon.readHeaders()).resolves.toEqual({ Cookie: 'ok_session=abc' });
  });

  test('a later credential push replaces the headers readHeaders resolves', async () => {
    const port = new FakeParentPort();
    const daemon = makeDaemonStub();
    const handle = setupFolderHost(makeDeps(port, daemon));

    port.deliver(INIT);
    await handle.readyPromise;
    port.deliver({
      type: 'credential',
      headers: { Authorization: 'Bearer t2' },
      principalId: 'principal-a',
    });

    await expect(daemon.readHeaders()).resolves.toEqual({ Authorization: 'Bearer t2' });
  });

  test('null headers make readHeaders reject as an authentication failure', async () => {
    const port = new FakeParentPort();
    const daemon = makeDaemonStub();
    const handle = setupFolderHost(makeDeps(port, daemon));

    port.deliver(INIT);
    await handle.readyPromise;
    port.deliver({ type: 'credential', headers: null, principalId: null });

    await expect(daemon.readHeaders()).rejects.toMatchObject({
      name: 'DaemonAuthenticationError',
    });
  });

  test('a credential the cloud rejects is reported so the parent can stop syncing', async () => {
    const port = new FakeParentPort();
    const daemon = makeDaemonStub();
    const handle = setupFolderHost(makeDeps(port, daemon));

    port.deliver(INIT);
    await handle.readyPromise;
    daemon.fireAuthFailure('token rejected');

    expect(port.sent).toContainEqual({ type: 'credential-rejected', message: 'token rejected' });
  });
});

describe('setupFolderHost startup failure', () => {
  test('a locked folder is reported with kind locked and exits non-zero', async () => {
    const lockErr = Object.assign(new Error('folder already bound'), {
      name: 'FolderLockedError',
    });
    const port = new FakeParentPort();
    const daemon = makeDaemonStub({ startError: lockErr });
    const deps = makeDeps(port, daemon);
    const handle = setupFolderHost(deps);

    port.deliver(INIT);
    await expect(handle.readyPromise).rejects.toThrow('folder already bound');

    expect(port.sent).toEqual([{ type: 'error', message: 'folder already bound', kind: 'locked' }]);
    expect(deps.exit).toHaveBeenCalledWith(1);
  });

  test('sync records that cannot be used are reported with the backup the host was told to make', async () => {
    const port = new FakeParentPort();
    const daemon = makeDaemonStub({
      startError: new FolderSyncStateError('outdated', '/tmp/bound', '/tmp/home/backups/w1/1', {}),
    });
    const handle = setupFolderHost(makeDeps(port, daemon));

    port.deliver(INIT);
    await expect(handle.readyPromise).rejects.toThrow('/tmp/home/backups/w1/1');

    expect(daemon.startCalls[0]).toMatchObject({ backupsRoot: '/tmp/home/backups' });
    expect(port.sent).toEqual([
      {
        type: 'error',
        message: expect.stringContaining('An older beta last synced this folder'),
        kind: 'state-outdated',
        syncStateBackup: '/tmp/home/backups/w1/1',
      },
    ]);
  });

  test('a missing folder is reported with kind folder-missing', async () => {
    const port = new FakeParentPort();
    const daemon = makeDaemonStub({
      startError: Object.assign(new Error('ENOENT: no such folder'), { code: 'ENOENT' }),
    });
    const handle = setupFolderHost(makeDeps(port, daemon));

    port.deliver(INIT);
    await expect(handle.readyPromise).rejects.toThrow('ENOENT');

    expect(port.sent[0]).toMatchObject({ type: 'error', kind: 'folder-missing' });
  });
});

describe('setupFolderHost shutdown', () => {
  test('the host starts daemon telemetry before the coordinator and flushes it after the coordinator stops and before it exits', async () => {
    const port = new FakeParentPort();
    const daemon = makeDaemonStub();
    const deps = makeDeps(port, daemon);
    const handle = setupFolderHost(deps);

    port.deliver(INIT);
    await handle.readyPromise;

    expect(daemon.initTelemetry).toHaveBeenCalledTimes(1);
    expect(daemon.initTelemetry.mock.invocationCallOrder[0]).toBeLessThan(
      daemon.start.mock.invocationCallOrder[0] ?? 0,
    );
    expect(daemon.flushTelemetry).not.toHaveBeenCalled();

    await handle.shutdown('shutdown-ipc');

    expect(daemon.flushTelemetry).toHaveBeenCalledTimes(1);
    expect(daemon.stop.mock.invocationCallOrder[0]).toBeLessThan(
      daemon.flushTelemetry.mock.invocationCallOrder[0] ?? 0,
    );
    expect(daemon.flushTelemetry.mock.invocationCallOrder[0]).toBeLessThan(
      deps.exit.mock.invocationCallOrder[0] ?? 0,
    );
  });

  test('a shutdown message stops the coordinator, reports stopped, and exits 0', async () => {
    const port = new FakeParentPort();
    const daemon = makeDaemonStub();
    const deps = makeDeps(port, daemon);
    const handle = setupFolderHost(deps);

    port.deliver(INIT);
    await handle.readyPromise;
    await handle.shutdown('shutdown-ipc');

    expect(daemon.stop).toHaveBeenCalledTimes(1);
    expect(port.sent).toContainEqual({ type: 'stopped' });
    expect(deps.exit).toHaveBeenCalledWith(0);
  });

  test('a shutdown that asks for owed ends records them before the coordinator stops, and a plain shutdown records none', async () => {
    const owing = new FakeParentPort();
    const owingDaemon = makeDaemonStub();
    setupFolderHost(makeDeps(owing, owingDaemon));
    owing.deliver(INIT);
    await vi.waitFor(() => expect(owing.sent).toContainEqual({ type: 'ready' }));

    owing.deliver({ type: 'shutdown', oweEnds: true });
    await vi.waitFor(() => expect(owing.sent).toContainEqual({ type: 'stopped' }));

    expect(owingDaemon.coordinator.oweEnds).toHaveBeenCalledTimes(1);
    expect(owingDaemon.coordinator.oweEnds.mock.invocationCallOrder[0]).toBeLessThan(
      owingDaemon.stop.mock.invocationCallOrder[0] ?? 0,
    );

    const plain = new FakeParentPort();
    const plainDaemon = makeDaemonStub();
    setupFolderHost(makeDeps(plain, plainDaemon));
    plain.deliver(INIT);
    await vi.waitFor(() => expect(plain.sent).toContainEqual({ type: 'ready' }));
    plain.deliver({ type: 'shutdown' });
    await vi.waitFor(() => expect(plain.sent).toContainEqual({ type: 'stopped' }));

    expect(plainDaemon.coordinator.oweEnds).not.toHaveBeenCalled();
    expect(plainDaemon.stop).toHaveBeenCalledTimes(1);
  });

  test('a shutdown whose owed ends cannot be recorded still stops the coordinator and reports why', async () => {
    const port = new FakeParentPort();
    const daemon = makeDaemonStub();
    daemon.coordinator.oweEnds.mockRejectedValueOnce(new Error('custody closed'));
    const deps = makeDeps(port, daemon);
    setupFolderHost(deps);
    port.deliver(INIT);
    await vi.waitFor(() => expect(port.sent).toContainEqual({ type: 'ready' }));

    port.deliver({ type: 'shutdown', oweEnds: true });
    await vi.waitFor(() => expect(port.sent).toContainEqual({ type: 'stopped' }));

    expect(daemon.stop).toHaveBeenCalledTimes(1);
    expect(port.sent).toContainEqual({
      type: 'error',
      message: 'owed ends could not be recorded during shutdown-ipc: custody closed',
    });
  });

  test('a failing stop still reports stopped but exits non-zero', async () => {
    const port = new FakeParentPort();
    const daemon = makeDaemonStub();
    daemon.stop.mockRejectedValueOnce(new Error('drain failed'));
    const deps = makeDeps(port, daemon);
    const handle = setupFolderHost(deps);

    port.deliver(INIT);
    await handle.readyPromise;
    await handle.shutdown('shutdown-ipc');

    expect(port.sent).toContainEqual({
      type: 'error',
      message: 'stop failed during shutdown-ipc: drain failed',
    });
    expect(deps.exit).toHaveBeenCalledWith(1);
  });

  test('a failed admission retention keeps the host alive and retries shutdown before reporting stopped', async () => {
    vi.useFakeTimers();
    onTestFinished(() => vi.useRealTimers());
    const port = new FakeParentPort();
    const daemon = makeDaemonStub();
    const failure = new AdmissionReplicaRetentionError(
      Object.assign(new Error('SYNTHETIC-PRIVATE /private/recovery.db'), { code: 'ENOSPC' }),
    );
    daemon.stop.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
    const deps = makeDeps(port, daemon, {
      setInterval: (callback, ms) => {
        const timer = setInterval(callback, ms);
        return { unref: () => timer.unref(), clear: () => clearInterval(timer) };
      },
    });
    const handle = setupFolderHost(deps);
    port.deliver(INIT);
    await handle.readyPromise;
    await handle.shutdown('shutdown-ipc');
    expect(port.sent).toContainEqual({ type: 'shutdown-pending' });
    expect(port.sent).toContainEqual({
      type: 'error',
      message: 'Local recovery could not be saved before shutdown (storage-full)',
    });
    expect(JSON.stringify(port.sent)).not.toContain('SYNTHETIC-PRIVATE');
    expect(JSON.stringify(port.sent)).not.toContain('/private/recovery.db');
    expect(port.sent).not.toContainEqual({ type: 'stopped' });
    expect(deps.exit).not.toHaveBeenCalled();
    expect(daemon.flushTelemetry).not.toHaveBeenCalled();
    port.deliver({ type: 'command', id: 'pending-stop', command: { kind: 'rescan' } });
    await Promise.resolve();
    expect(port.sent).toContainEqual({
      type: 'command-result',
      id: 'pending-stop',
      ok: false,
      error: 'not-ready',
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(deps.exit).not.toHaveBeenCalled();
    expect(port.sent.filter((message) => message.type === 'error')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(port.sent).toContainEqual({ type: 'stopped' });
    expect(deps.exit).toHaveBeenCalledExactlyOnceWith(0);
    expect(daemon.flushTelemetry).toHaveBeenCalledOnce();
  });

  test('retention discovered during a slow shutdown reaches the parent before the drain finishes', async () => {
    const port = new FakeParentPort();
    const daemon = makeDaemonStub();
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    daemon.stop.mockImplementationOnce(async () => {
      daemon.startCalls[0]?.onAdmissionRetentionPending?.();
      await gate;
    });
    const deps = makeDeps(port, daemon);
    const handle = setupFolderHost(deps);
    port.deliver(INIT);
    await handle.readyPromise;
    const stopping = handle.shutdown('shutdown-ipc');
    try {
      expect(port.sent).toContainEqual({ type: 'shutdown-pending' });
      expect(port.sent).not.toContainEqual({ type: 'stopped' });
      expect(deps.exit).not.toHaveBeenCalled();
    } finally {
      release();
      await stopping;
    }
    expect(deps.exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  test('known unsaved retention reaches the parent before owed ends can block shutdown', async () => {
    const port = new FakeParentPort();
    const daemon = makeDaemonStub();
    daemon.coordinator.hasPendingAdmissionRetention = true;
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    daemon.coordinator.oweEnds.mockImplementationOnce(async () => {
      await gate;
    });
    const deps = makeDeps(port, daemon);
    const handle = setupFolderHost(deps);
    port.deliver(INIT);
    await handle.readyPromise;
    const stopping = handle.shutdown('shutdown-ipc', { oweEnds: true });
    try {
      expect(port.sent).toContainEqual({ type: 'shutdown-pending' });
      expect(daemon.stop).not.toHaveBeenCalled();
      expect(deps.exit).not.toHaveBeenCalled();
    } finally {
      release();
      await stopping;
    }
    expect(deps.exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  test('durable retention reaches the parent before later shutdown work can block', async () => {
    const port = new FakeParentPort();
    const daemon = makeDaemonStub();
    daemon.coordinator.hasPendingAdmissionRetention = true;
    const gate = Promise.withResolvers<void>();
    daemon.stop.mockImplementationOnce(async () => {
      daemon.coordinator.hasPendingAdmissionRetention = false;
      daemon.startCalls[0]?.onAdmissionRetentionSettled?.();
      await gate.promise;
    });
    const deps = makeDeps(port, daemon);
    const handle = setupFolderHost(deps);
    port.deliver(INIT);
    await handle.readyPromise;
    const stopping = handle.shutdown('shutdown-ipc');
    try {
      expect(port.sent).toContainEqual({ type: 'shutdown-pending' });
      expect(port.sent).toContainEqual({ type: 'shutdown-settled' });
      expect(port.sent).not.toContainEqual({ type: 'stopped' });
      expect(deps.exit).not.toHaveBeenCalled();
    } finally {
      gate.resolve();
      await stopping;
    }
  });

  test('parent monitoring survives retention retries and owner loss waits for durable recovery', async () => {
    vi.useFakeTimers();
    onTestFinished(() => vi.useRealTimers());
    const port = new FakeParentPort();
    const daemon = makeDaemonStub();
    const failure = new AdmissionReplicaRetentionError(
      Object.assign(new Error('synthetic recovery failure'), { code: 'ENOSPC' }),
    );
    let storageWritable = false;
    daemon.stop.mockImplementation(async () => {
      if (!storageWritable) throw failure;
    });
    let parentAlive = true;
    const probe = vi.fn(() => {
      if (!parentAlive) throw Object.assign(new Error('parent gone'), { code: 'ESRCH' });
    });
    const deps = makeDeps(port, daemon, {
      parentPollMs: 1_000,
      killProbe: probe,
      setInterval: (callback, ms) => {
        const timer = setInterval(callback, ms);
        return { unref: () => timer.unref(), clear: () => clearInterval(timer) };
      },
    });
    const flushed = Promise.withResolvers<void>();
    daemon.flushTelemetry.mockImplementation(() => flushed.promise);
    onTestFinished(() => flushed.resolve());
    const handle = setupFolderHost(deps);
    port.deliver(INIT);
    await handle.readyPromise;
    await handle.shutdown('shutdown-ipc');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(probe).toHaveBeenCalledOnce();
    parentAlive = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(deps.exit).not.toHaveBeenCalled();
    const messagesAfterOwnerLoss = port.sent.length;
    const attemptsBeforeRecovery = daemon.stop.mock.calls.length;
    storageWritable = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(daemon.stop.mock.calls.length).toBeGreaterThan(attemptsBeforeRecovery);
    expect(daemon.flushTelemetry).toHaveBeenCalledOnce();
    expect(deps.exit).not.toHaveBeenCalled();
    flushed.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(deps.exit).toHaveBeenCalledExactlyOnceWith(0);
    expect(port.sent).toHaveLength(messagesAfterOwnerLoss);
  });

  test('a shutdown during startup still stops the coordinator once it finishes starting', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const port = new FakeParentPort();
    const daemon = makeDaemonStub({ startGate: gate });
    const deps = makeDeps(port, daemon);
    const handle = setupFolderHost(deps);

    port.deliver(INIT);
    await vi.waitFor(() => expect(daemon.startCalls).toHaveLength(1));
    const stopping = handle.shutdown('shutdown-ipc');
    release();
    await stopping;
    await handle.readyPromise;

    expect(daemon.stop).toHaveBeenCalledTimes(1);
    expect(port.sent.some((message) => message.type === 'ready')).toBe(false);
    expect(port.sent).toContainEqual({ type: 'stopped' });
    expect(deps.exit).toHaveBeenCalledWith(0);
  });

  test('a shutdown during a failing startup does not report a stop failure', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const port = new FakeParentPort();
    const daemon = makeDaemonStub({ startGate: gate, startError: new Error('boom') });
    const deps = makeDeps(port, daemon);
    const handle = setupFolderHost(deps);

    port.deliver(INIT);
    await vi.waitFor(() => expect(daemon.startCalls).toHaveLength(1));
    const stopping = handle.shutdown('shutdown-ipc');
    release();
    await stopping;

    expect(daemon.stop).not.toHaveBeenCalled();
    expect(port.sent).toContainEqual({ type: 'stopped' });
    expect(deps.exit).toHaveBeenCalledWith(0);
  });

  test('a second shutdown is a no-op', async () => {
    const port = new FakeParentPort();
    const daemon = makeDaemonStub();
    const deps = makeDeps(port, daemon);
    const handle = setupFolderHost(deps);

    port.deliver(INIT);
    await handle.readyPromise;
    await handle.shutdown('shutdown-ipc');
    await handle.shutdown('SIGTERM');

    expect(daemon.stop).toHaveBeenCalledTimes(1);
    expect(deps.exit).toHaveBeenCalledTimes(1);
  });

  test('the parent-death poll shuts the host down when the parent is gone', async () => {
    const port = new FakeParentPort();
    const daemon = makeDaemonStub();
    let tick: (() => void) | null = null;
    const deps = makeDeps(port, daemon, {
      setInterval: (cb) => {
        tick = cb;
        return { unref: () => {}, clear: () => {} };
      },
      killProbe: () => {
        throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      },
    });
    const handle = setupFolderHost(deps);

    port.deliver(INIT);
    await handle.readyPromise;
    tick?.();
    await vi.waitFor(() => expect(deps.exit).toHaveBeenCalledWith(0));

    expect(daemon.stop).toHaveBeenCalledTimes(1);
  });
});

describe('setupFolderHost commands', () => {
  async function started(): Promise<{
    port: FakeParentPort;
    daemon: DaemonStub;
    handle: FolderHostHandle;
  }> {
    const port = new FakeParentPort();
    const daemon = makeDaemonStub();
    const handle = setupFolderHost(makeDeps(port, daemon));
    port.deliver(INIT);
    await handle.readyPromise;
    port.sent.length = 0;
    return { port, daemon, handle };
  }

  function resultFor(port: FakeParentPort, id: string): FolderHostOutgoingMessage | undefined {
    return port.sent.find((message) => message.type === 'command-result' && message.id === id);
  }

  test('recheck-upload forwards only a relative path and returns the coordinator verdict', async () => {
    const { port, daemon } = await started();
    const relPath = 'notes/Field notes.md';
    port.deliver({
      type: 'command',
      id: 'outside',
      command: { kind: 'recheck-upload', relPath: '../outside.md' },
    });
    expect(resultFor(port, 'outside')).toMatchObject({ ok: false, error: 'invalid-command' });
    port.deliver({ type: 'command', id: 'inside', command: { kind: 'recheck-upload', relPath } });
    await vi.waitFor(() =>
      expect(resultFor(port, 'inside')).toMatchObject({ ok: true, result: 'wait' }),
    );
    expect(daemon.coordinator.recheckUpload).toHaveBeenCalledExactlyOnceWith(relPath);
  });

  test('retry-doc, repair-doc and repair-folder answer with the coordinator result', async () => {
    const { port, daemon } = await started();
    daemon.coordinator.retryDoc.mockResolvedValueOnce({
      ok: false,
      reason: 'offline',
      message: 'no',
    });

    port.deliver({ type: 'command', id: 'c1', command: { kind: 'retry-doc', documentPath: 'a' } });
    port.deliver({ type: 'command', id: 'c2', command: { kind: 'repair-doc', documentPath: 'b' } });
    port.deliver({ type: 'command', id: 'c3', command: { kind: 'repair-folder' } });
    await vi.waitFor(() => expect(resultFor(port, 'c3')).toBeDefined());

    expect(daemon.coordinator.retryDoc).toHaveBeenCalledWith('a');
    expect(daemon.coordinator.repairDoc).toHaveBeenCalledWith('b');
    expect(daemon.coordinator.repairFolder).toHaveBeenCalledWith();
    expect(resultFor(port, 'c1')).toEqual({
      type: 'command-result',
      id: 'c1',
      ok: true,
      result: { ok: false, reason: 'offline', message: 'no' },
    });
    expect(resultFor(port, 'c2')).toMatchObject({ ok: true, result: { ok: true } });
    expect(resultFor(port, 'c3')).toMatchObject({ ok: true, result: { ok: true } });
  });

  test('resolve-doc forwards the chosen resolution verbatim', async () => {
    const { port, daemon } = await started();

    port.deliver({
      type: 'command',
      id: 'c4',
      command: {
        kind: 'resolve-doc',
        documentPath: 'plan',
        resolution: { strategy: 'content', content: '# merged' },
      },
    });
    await vi.waitFor(() => expect(resultFor(port, 'c4')).toBeDefined());

    expect(daemon.coordinator.resolveDoc).toHaveBeenCalledWith(
      'plan',
      { strategy: 'content', content: '# merged' },
      undefined,
    );
  });

  test('resolve-doc forwards the revision the conflict was read at', async () => {
    const { port, daemon } = await started();

    port.deliver({
      type: 'command',
      id: 'c4r',
      command: {
        kind: 'resolve-doc',
        documentPath: 'plan',
        resolution: { strategy: 'mine' },
        revision: 'r7',
      },
    });
    await vi.waitFor(() => expect(resultFor(port, 'c4r')).toBeDefined());

    expect(daemon.coordinator.resolveDoc).toHaveBeenCalledWith('plan', { strategy: 'mine' }, 'r7');
  });

  test('conflict-content, history and rescan answer their own payloads', async () => {
    const { port, daemon } = await started();
    const sides = {
      documentPath: 'plan',
      relPath: 'plan.md',
      base: 'b',
      ours: 'o',
      theirs: 't',
      reason: 'conflict',
      shape: 'both-modified',
    };
    daemon.coordinator.conflictContent.mockResolvedValueOnce(sides);
    daemon.coordinator.history.mockReturnValueOnce([{ incidentId: 'i1' }]);

    port.deliver({
      type: 'command',
      id: 'c5',
      command: { kind: 'conflict-content', documentPath: 'plan' },
    });
    port.deliver({ type: 'command', id: 'c6', command: { kind: 'history' } });
    port.deliver({ type: 'command', id: 'c7', command: { kind: 'rescan' } });
    await vi.waitFor(() => expect(resultFor(port, 'c7')).toBeDefined());

    expect(resultFor(port, 'c5')).toMatchObject({ ok: true, result: sides });
    expect(resultFor(port, 'c6')).toMatchObject({ ok: true, result: [{ incidentId: 'i1' }] });
    expect(resultFor(port, 'c7')).toMatchObject({ ok: true, result: undefined });
    expect(daemon.coordinator.rescan).toHaveBeenCalledWith();
  });

  test('upload-now hands the written file to the coordinator and answers its verdict; reconcile runs one at once', async () => {
    const { port, daemon } = await started();
    daemon.coordinator.uploadNow.mockReturnValueOnce({
      kind: 'refused',
      reason: 'outside-asset-lane',
    });
    const handoff = {
      relPath: 'assets/photo.jpg',
      sha256: 'a'.repeat(64),
      size: 2048,
      mtimeMs: 1_700_000_000_123.5,
      inode: '991',
      pagePath: 'notes/trip',
    };

    port.deliver({ type: 'command', id: 'u1', command: { kind: 'upload-now', ...handoff } });
    port.deliver({ type: 'command', id: 'u2', command: { kind: 'upload-now', ...handoff } });
    port.deliver({ type: 'command', id: 'r1', command: { kind: 'reconcile' } });
    await vi.waitFor(() => expect(resultFor(port, 'r1')).toBeDefined());

    expect(daemon.coordinator.uploadNow).toHaveBeenCalledTimes(2);
    expect(daemon.coordinator.uploadNow).toHaveBeenCalledWith(expect.objectContaining(handoff));
    expect(resultFor(port, 'u1')).toEqual({
      type: 'command-result',
      id: 'u1',
      ok: true,
      result: { kind: 'refused', reason: 'outside-asset-lane' },
    });
    expect(resultFor(port, 'u2')).toMatchObject({ ok: true, result: { kind: 'accepted' } });
    expect(resultFor(port, 'r1')).toMatchObject({ ok: true, result: undefined });
    expect(daemon.coordinator.reconcileNow).toHaveBeenCalledWith();
    expect(daemon.coordinator.rescan).not.toHaveBeenCalled();
  });

  test('remove-links asks the coordinator to remove the links of the removed file and answers its verdict', async () => {
    const { port, daemon } = await started();

    port.deliver({
      type: 'command',
      id: 'x1',
      command: { kind: 'remove-links', relPath: 'notes/photo.jpg', sha256: 'a'.repeat(64) },
    });
    await vi.waitFor(() => expect(resultFor(port, 'x1')).toBeDefined());

    expect(daemon.coordinator.removeLinks).toHaveBeenCalledWith({
      relPath: 'notes/photo.jpg',
      sha256: 'a'.repeat(64),
    });
    expect(resultFor(port, 'x1')).toEqual({
      type: 'command-result',
      id: 'x1',
      ok: true,
      result: { kind: 'accepted', links: 2 },
    });
  });

  test('lease-links and release-links hand the window lease to the coordinator and answer its verdict', async () => {
    const { port, daemon } = await started();

    port.deliver({
      type: 'command',
      id: 'l1',
      command: { kind: 'lease-links', relPath: 'notes/photo.jpg', documentPath: 'notes.md' },
    });
    port.deliver({
      type: 'command',
      id: 'l2',
      command: { kind: 'release-links', relPath: 'notes/photo.jpg', documentPath: 'notes.md' },
    });
    await vi.waitFor(() => expect(resultFor(port, 'l2')).toBeDefined());

    expect(daemon.coordinator.leaseLinks).toHaveBeenCalledWith({
      relPath: 'notes/photo.jpg',
      documentPath: 'notes.md',
    });
    expect(daemon.coordinator.releaseLinks).toHaveBeenCalledWith({
      relPath: 'notes/photo.jpg',
      documentPath: 'notes.md',
    });
    expect(resultFor(port, 'l1')).toMatchObject({ ok: true, result: { kind: 'accepted' } });
    expect(resultFor(port, 'l2')).toMatchObject({
      ok: true,
      result: { kind: 'refused', reason: 'invalid-lease' },
    });
  });

  test('inherit-statuses hands the files main still shows to the coordinator and answers its verdict', async () => {
    const { port, daemon } = await started();

    port.deliver({
      type: 'command',
      id: 'i1',
      command: { kind: 'inherit-statuses', relPaths: ['notes/gone.png', 'notes/kept.png'] },
    });
    await vi.waitFor(() => expect(resultFor(port, 'i1')).toBeDefined());

    expect(daemon.coordinator.inheritStatuses).toHaveBeenCalledWith({
      relPaths: ['notes/gone.png', 'notes/kept.png'],
    });
    expect(resultFor(port, 'i1')).toEqual({
      type: 'command-result',
      id: 'i1',
      ok: true,
      result: { kind: 'accepted', inherited: 2 },
    });
  });

  test('start-now and drain-check ask the coordinator to work its backlog now and to confirm it is drained, and answer its verdicts', async () => {
    const { port, daemon } = await started();
    daemon.coordinator.drainCheck.mockResolvedValueOnce({ kind: 'drained' });

    port.deliver({ type: 'command', id: 's1', command: { kind: 'start-now' } });
    port.deliver({ type: 'command', id: 'd1', command: { kind: 'drain-check' } });
    port.deliver({ type: 'command', id: 'd2', command: { kind: 'drain-check' } });
    await vi.waitFor(() => expect(resultFor(port, 'd2')).toBeDefined());

    expect(daemon.coordinator.startNow).toHaveBeenCalledWith();
    expect(daemon.coordinator.reconcileNow).not.toHaveBeenCalled();
    expect(resultFor(port, 's1')).toEqual({
      type: 'command-result',
      id: 's1',
      ok: true,
      result: { kind: 'accepted' },
    });
    expect(resultFor(port, 'd1')).toMatchObject({ ok: true, result: { kind: 'drained' } });
    expect(resultFor(port, 'd2')).toMatchObject({ ok: true, result: { kind: 'pending' } });
  });

  test('local-copy and local-copies ask the coordinator which files have a local copy and answer what it names', async () => {
    const { port, daemon } = await started();

    port.deliver({
      type: 'command',
      id: 'l1',
      command: { kind: 'local-copy', relPath: 'notes/shot.png' },
    });
    port.deliver({ type: 'command', id: 'l2', command: { kind: 'local-copies' } });
    await vi.waitFor(() => expect(resultFor(port, 'l2')).toBeDefined());

    expect(daemon.coordinator.localCopy).toHaveBeenCalledWith('notes/shot.png');
    expect(resultFor(port, 'l1')).toEqual({
      type: 'command-result',
      id: 'l1',
      ok: true,
      result: {
        kind: 'copy',
        copy: { relPath: 'notes/shot.png', state: 'settled', sha256: 'a'.repeat(64) },
      },
    });
    expect(resultFor(port, 'l2')).toEqual({
      type: 'command-result',
      id: 'l2',
      ok: true,
      result: { kind: 'copies', copies: [{ relPath: 'notes/new.png', state: 'pending' }] },
    });
  });

  test('synced-location asks the coordinator where an item it synced lives and answers what it names', async () => {
    const { port, daemon } = await started();

    port.deliver({
      type: 'command',
      id: 'w1',
      command: { kind: 'synced-location', item: { kind: 'document', documentPath: 'notes' } },
    });
    await vi.waitFor(() => expect(resultFor(port, 'w1')).toBeDefined());

    expect(daemon.coordinator.syncedLocation).toHaveBeenCalledWith({
      kind: 'document',
      documentPath: 'notes',
    });
    expect(resultFor(port, 'w1')).toEqual({
      type: 'command-result',
      id: 'w1',
      ok: true,
      result: { kind: 'located', relPath: 'Notes.md', entry: 'file' },
    });
  });

  test('end-uploads asks the coordinator to end the open uploads with the named mode and answers its tally', async () => {
    const { port, daemon } = await started();

    port.deliver({ type: 'command', id: 'e1', command: { kind: 'end-uploads', mode: 'abandon' } });
    await vi.waitFor(() => expect(resultFor(port, 'e1')).toBeDefined());

    expect(daemon.coordinator.endUploads).toHaveBeenCalledWith('abandon');
    expect(resultFor(port, 'e1')).toEqual({
      type: 'command-result',
      id: 'e1',
      ok: true,
      result: { kind: 'ended', ended: 1, unreachable: 0, refused: 0, owed: 0 },
    });
  });

  test('a command before the coordinator is up answers not-ready', async () => {
    const port = new FakeParentPort();
    const daemon = makeDaemonStub();
    setupFolderHost(makeDeps(port, daemon));

    port.deliver({ type: 'command', id: 'early', command: { kind: 'rescan' } });
    await vi.waitFor(() => expect(resultFor(port, 'early')).toBeDefined());

    expect(resultFor(port, 'early')).toEqual({
      type: 'command-result',
      id: 'early',
      ok: false,
      error: 'not-ready',
    });
    expect(daemon.coordinator.rescan).not.toHaveBeenCalled();
  });

  test('a throwing coordinator answers ok:false with the failure message', async () => {
    const { port, daemon } = await started();
    daemon.coordinator.repairDoc.mockRejectedValueOnce(new Error('custody is locked'));

    port.deliver({ type: 'command', id: 'c8', command: { kind: 'repair-doc', documentPath: 'a' } });
    await vi.waitFor(() => expect(resultFor(port, 'c8')).toBeDefined());

    expect(resultFor(port, 'c8')).toEqual({
      type: 'command-result',
      id: 'c8',
      ok: false,
      error: 'custody is locked',
    });
  });

  test('safety-status, reconnect-root and confirm-root-replacement answer the coordinator verdicts', async () => {
    const { port, daemon } = await started();

    port.deliver({ type: 'command', id: 's1', command: { kind: 'safety-status' } });
    port.deliver({
      type: 'command',
      id: 's2',
      command: { kind: 'reconnect-root', bindingId: 'binding-1', expectedGeneration: 7 },
    });
    port.deliver({
      type: 'command',
      id: 's3',
      command: { kind: 'confirm-root-replacement', bindingId: 'binding-1', expectedGeneration: 6 },
    });
    await vi.waitFor(() => expect(resultFor(port, 's3')).toBeDefined());

    expect(resultFor(port, 's1')).toEqual({
      type: 'command-result',
      id: 's1',
      ok: true,
      result: HELD_STATUS,
    });
    expect(daemon.coordinator.reconnectRoot).toHaveBeenCalledWith({
      bindingId: 'binding-1',
      generation: 7,
    });
    expect(resultFor(port, 's2')).toMatchObject({ ok: true, result: { ok: true } });
    expect(daemon.coordinator.confirmRootReplacement).toHaveBeenCalledWith({
      bindingId: 'binding-1',
      generation: 6,
    });
    expect(resultFor(port, 's3')).toMatchObject({
      ok: true,
      result: { ok: false, reason: 'stale' },
    });
  });

  test('a root command without a binding id or a whole expected generation is refused before it reaches the coordinator', async () => {
    const { port, daemon } = await started();
    const malformed = [
      { kind: 'reconnect-root', expectedGeneration: 7 },
      { kind: 'reconnect-root', bindingId: '', expectedGeneration: 7 },
      { kind: 'reconnect-root', bindingId: 'binding-1', expectedGeneration: 1.5 },
      { kind: 'confirm-root-replacement', bindingId: 'binding-1', expectedGeneration: -1 },
      { kind: 'confirm-root-replacement', bindingId: 'b'.repeat(129), expectedGeneration: 1 },
      { kind: 'confirm-root-replacement', bindingId: 'binding-1', expectedGeneration: '7' },
    ];
    for (const [index, command] of malformed.entries()) {
      port.deliver({
        type: 'command',
        id: `m${index}`,
        command,
      } as unknown as FolderHostIncomingMessage);
    }
    await vi.waitFor(() => expect(resultFor(port, `m${malformed.length - 1}`)).toBeDefined());

    for (const index of malformed.keys()) {
      expect(resultFor(port, `m${index}`)).toEqual({
        type: 'command-result',
        id: `m${index}`,
        ok: false,
        error: 'invalid-command',
      });
    }
    expect(daemon.coordinator.reconnectRoot).not.toHaveBeenCalled();
    expect(daemon.coordinator.confirmRootReplacement).not.toHaveBeenCalled();

    port.deliver({
      type: 'command',
      id: 'ok',
      command: { kind: 'reconnect-root', bindingId: 'binding-1', expectedGeneration: 0 },
    });
    await vi.waitFor(() => expect(resultFor(port, 'ok')).toBeDefined());
    expect(daemon.coordinator.reconnectRoot).toHaveBeenCalledTimes(1);
  });

  test('review commands reach the coordinator with their binding, generation and exact review', async () => {
    const { port, daemon } = await started();
    const expect7 = { bindingId: 'binding-1', expectedGeneration: 7 };
    const commands = [
      { kind: 'review-status', ...expect7 },
      { kind: 'review-page', ...expect7, revision: REVISION, cursor: `${REVISION}:3` },
      { kind: 'review-refresh', ...expect7 },
      { kind: 'review-keep-paused', ...expect7 },
      { kind: 'review-resume', ...expect7, reviewId: 'review-1', revision: REVISION },
      { kind: 'review-approve', ...expect7, reviewId: 'review-1', revision: REVISION },
    ];
    for (const [index, command] of commands.entries())
      port.deliver({ type: 'command', id: `r${index}`, command } as FolderHostIncomingMessage);
    await vi.waitFor(() => expect(resultFor(port, `r${commands.length - 1}`)).toBeDefined());

    const generation = { bindingId: 'binding-1', generation: 7 };
    expect(daemon.coordinator.reviewStatus).toHaveBeenCalledWith(generation);
    expect(daemon.coordinator.reviewPage).toHaveBeenCalledWith({
      ...generation,
      revision: REVISION,
      cursor: `${REVISION}:3`,
    });
    expect(daemon.coordinator.reviewRefresh).toHaveBeenCalledWith(generation);
    expect(daemon.coordinator.reviewKeepPaused).toHaveBeenCalledWith(generation);
    expect(daemon.coordinator.reviewResume).toHaveBeenCalledWith({
      ...generation,
      reviewId: 'review-1',
      revision: REVISION,
    });
    expect(daemon.coordinator.reviewApprove).toHaveBeenCalledWith({
      ...generation,
      reviewId: 'review-1',
      revision: REVISION,
    });
    expect(resultFor(port, 'r5')).toMatchObject({
      ok: true,
      result: { ok: false, reason: 'upgrade-required', missingVariants: ['document_delete'] },
    });
  });

  test('a review command without its binding, generation or exact revision is refused before the coordinator', async () => {
    const { port, daemon } = await started();
    const malformed = [
      { kind: 'review-status', expectedGeneration: 7 },
      { kind: 'review-refresh', bindingId: 'binding-1' },
      { kind: 'review-page', bindingId: 'binding-1', expectedGeneration: 7, revision: 'abc' },
      { kind: 'review-page', bindingId: 'binding-1', expectedGeneration: 7, cursor: 7 },
      { kind: 'review-resume', bindingId: 'binding-1', expectedGeneration: 7, revision: REVISION },
      {
        kind: 'review-approve',
        bindingId: 'binding-1',
        expectedGeneration: 7,
        reviewId: 'review-1',
        revision: 'A'.repeat(64),
      },
      {
        kind: 'review-approve',
        bindingId: 'binding-1',
        expectedGeneration: 7,
        reviewId: '',
        revision: REVISION,
      },
    ];
    for (const [index, command] of malformed.entries())
      port.deliver({
        type: 'command',
        id: `m${index}`,
        command,
      } as unknown as FolderHostIncomingMessage);
    await vi.waitFor(() => expect(resultFor(port, `m${malformed.length - 1}`)).toBeDefined());
    for (const index of malformed.keys())
      expect(resultFor(port, `m${index}`)).toMatchObject({ ok: false, error: 'invalid-command' });
    for (const method of [
      daemon.coordinator.reviewStatus,
      daemon.coordinator.reviewRefresh,
      daemon.coordinator.reviewPage,
      daemon.coordinator.reviewResume,
      daemon.coordinator.reviewApprove,
    ])
      expect(method).not.toHaveBeenCalled();

    port.deliver({
      type: 'command',
      id: 'ok',
      command: { kind: 'review-page', bindingId: 'binding-1', expectedGeneration: 7 },
    });
    await vi.waitFor(() => expect(resultFor(port, 'ok')).toBeDefined());
    expect(daemon.coordinator.reviewPage).toHaveBeenCalledTimes(1);
  });

  test('staging, unstaging and item content reach the coordinator with their exact fields', async () => {
    const { port, daemon } = await started();
    const expect7 = { bindingId: 'binding-1', expectedGeneration: 7 };
    const commands = [
      {
        kind: 'stage-conflict-choice',
        ...expect7,
        conflictId: 'notes/a',
        conflictRevision: 'rev-1',
        strategy: 'cloud',
      },
      {
        kind: 'stage-conflict-choice',
        ...expect7,
        conflictId: 'notes/a',
        conflictRevision: 'rev-1',
        strategy: 'content',
        manualContent: '# Merged\n',
      },
      { kind: 'unstage-conflict-choice', ...expect7, conflictId: 'notes/a' },
      {
        kind: 'review-item-content',
        ...expect7,
        reviewId: 'review-1',
        revision: REVISION,
        itemKey: 'op-3',
      },
      {
        kind: 'review-item-content',
        bindingId: 'binding-1',
        reviewId: 'review-1',
        revision: REVISION,
        itemKey: 'take-cloud:notes/a',
      },
    ];
    for (const [index, command] of commands.entries())
      port.deliver({ type: 'command', id: `s${index}`, command } as FolderHostIncomingMessage);
    await vi.waitFor(() => expect(resultFor(port, `s${commands.length - 1}`)).toBeDefined());
    const generation = { bindingId: 'binding-1', generation: 7 };
    expect(daemon.coordinator.stageConflictChoice.mock.calls).toEqual([
      [{ ...generation, conflictId: 'notes/a', conflictRevision: 'rev-1', strategy: 'cloud' }],
      [
        {
          ...generation,
          conflictId: 'notes/a',
          conflictRevision: 'rev-1',
          strategy: 'content',
          manualContent: '# Merged\n',
        },
      ],
    ]);
    expect(daemon.coordinator.unstageConflictChoice).toHaveBeenCalledWith({
      ...generation,
      conflictId: 'notes/a',
    });
    expect(daemon.coordinator.reviewItemContent.mock.calls).toEqual([
      [{ bindingId: 'binding-1', reviewId: 'review-1', revision: REVISION, itemKey: 'op-3' }],
      [
        {
          bindingId: 'binding-1',
          reviewId: 'review-1',
          revision: REVISION,
          itemKey: 'take-cloud:notes/a',
        },
      ],
    ]);
    expect(resultFor(port, 's0')).toMatchObject({
      ok: true,
      result: { ok: true, staged: { conflictId: 'notes/a', strategy: 'cloud' } },
    });
  });

  test('a staging or item content command with a missing or mismatched field is refused before the coordinator', async () => {
    const { port, daemon } = await started();
    const expect7 = { bindingId: 'binding-1', expectedGeneration: 7 };
    const stage = {
      kind: 'stage-conflict-choice',
      ...expect7,
      conflictId: 'n',
      conflictRevision: 'r',
    };
    const malformed = [
      { ...stage, strategy: 'theirs' },
      { ...stage, strategy: 'content' },
      { ...stage, strategy: 'cloud', manualContent: 'x' },
      { ...stage, strategy: 'mine', conflictRevision: '' },
      {
        kind: 'stage-conflict-choice',
        bindingId: 'binding-1',
        conflictId: 'n',
        conflictRevision: 'r',
        strategy: 'mine',
      },
      { kind: 'unstage-conflict-choice', ...expect7 },
      {
        kind: 'review-item-content',
        bindingId: 'binding-1',
        reviewId: 'r',
        revision: 'abc',
        itemKey: 'k',
      },
      { kind: 'review-item-content', bindingId: 'binding-1', reviewId: 'r', revision: REVISION },
    ];
    for (const [index, command] of malformed.entries())
      port.deliver({
        type: 'command',
        id: `sm${index}`,
        command,
      } as unknown as FolderHostIncomingMessage);
    await vi.waitFor(() => expect(resultFor(port, `sm${malformed.length - 1}`)).toBeDefined());
    for (const index of malformed.keys())
      expect(resultFor(port, `sm${index}`)).toMatchObject({ ok: false, error: 'invalid-command' });
    for (const method of [
      daemon.coordinator.stageConflictChoice,
      daemon.coordinator.unstageConflictChoice,
      daemon.coordinator.reviewItemContent,
    ])
      expect(method).not.toHaveBeenCalled();

    port.deliver({
      type: 'command',
      id: 'ok',
      command: { ...stage, strategy: 'mine' },
    } as FolderHostIncomingMessage);
    await vi.waitFor(() => expect(resultFor(port, 'ok')).toBeDefined());
    expect(daemon.coordinator.stageConflictChoice).toHaveBeenCalledTimes(1);
  });

  test('a disable sent just before shutdown reaches the coordinator before it stops', async () => {
    const { port, daemon } = await started();
    const order: string[] = [];
    daemon.coordinator.disableBinding.mockImplementation(() => {
      order.push('disable');
      return { ok: true, status: HELD_STATUS };
    });
    daemon.stop.mockImplementation(async () => {
      order.push('stop');
    });

    port.deliver({
      type: 'command',
      id: 'd1',
      command: { kind: 'disable-binding', cause: 'turned-off' },
    });
    port.deliver({ type: 'shutdown' });
    await vi.waitFor(() => expect(order).toEqual(['disable', 'stop']));

    expect(daemon.coordinator.disableBinding).toHaveBeenCalledWith('turned-off');
  });

  test('disable and re-enable commands are validated before they reach the coordinator', async () => {
    const { port, daemon } = await started();
    const malformed = [
      { kind: 'disable-binding' },
      { kind: 'disable-binding', cause: 'because' },
      { kind: 'reenable-binding', bindingId: 'binding-1' },
      { kind: 'reenable-binding', bindingId: ' ', expectedGeneration: 3 },
      { kind: 'reenable-binding', bindingId: 'binding-1', expectedGeneration: -2 },
    ];
    for (const [index, command] of malformed.entries()) {
      port.deliver({
        type: 'command',
        id: `x${index}`,
        command,
      } as unknown as FolderHostIncomingMessage);
    }
    await vi.waitFor(() => expect(resultFor(port, `x${malformed.length - 1}`)).toBeDefined());
    for (const index of malformed.keys()) {
      expect(resultFor(port, `x${index}`)).toMatchObject({ ok: false, error: 'invalid-command' });
    }
    expect(daemon.coordinator.disableBinding).not.toHaveBeenCalled();
    expect(daemon.coordinator.reenableBinding).not.toHaveBeenCalled();

    port.deliver({
      type: 'command',
      id: 'e1',
      command: { kind: 'reenable-binding', bindingId: 'binding-1', expectedGeneration: 9 },
    });
    port.deliver({
      type: 'command',
      id: 'e2',
      command: { kind: 'disable-binding', cause: 'changed-folder' },
    });
    await vi.waitFor(() => expect(resultFor(port, 'e2')).toBeDefined());
    expect(daemon.coordinator.reenableBinding).toHaveBeenCalledWith({
      bindingId: 'binding-1',
      generation: 9,
    });
    expect(resultFor(port, 'e1')).toMatchObject({
      ok: true,
      result: { ok: false, reason: 'wrong-account' },
    });
    expect(daemon.coordinator.disableBinding).toHaveBeenCalledWith('changed-folder');
    expect(resultFor(port, 'e2')).toMatchObject({ ok: true, result: { ok: true } });
  });

  test('git-coverage and confirm-git-coverage answer the coordinator verdicts with the expected generation mapped through', async () => {
    const { port, daemon } = await started();
    const selections = [{ coverageRoot: 'repo', branchRef: 'refs/heads/main' }];

    port.deliver({ type: 'command', id: 'g1', command: { kind: 'git-coverage' } });
    port.deliver({
      type: 'command',
      id: 'g2',
      command: {
        kind: 'confirm-git-coverage',
        bindingId: 'binding-1',
        expectedGeneration: 7,
        coverageRevision: 'f'.repeat(64),
        selections,
      },
    });
    await vi.waitFor(() => expect(resultFor(port, 'g2')).toBeDefined());

    expect(resultFor(port, 'g1')).toMatchObject({
      ok: true,
      result: { ok: true, report: { coverageRevision: 'f'.repeat(64) } },
    });
    expect(daemon.coordinator.confirmGitCoverage).toHaveBeenCalledWith({
      bindingId: 'binding-1',
      generation: 7,
      coverageRevision: 'f'.repeat(64),
      selections,
    });
    expect(resultFor(port, 'g2')).toMatchObject({
      ok: true,
      result: { ok: false, reason: 'coverage-changed', coverageRevision: 'e'.repeat(64) },
    });
  });

  test('a malformed confirm-git-coverage is refused before it reaches the coordinator', async () => {
    const { port, daemon } = await started();
    const valid = {
      kind: 'confirm-git-coverage',
      bindingId: 'binding-1',
      expectedGeneration: 7,
      coverageRevision: 'f'.repeat(64),
      selections: [{ coverageRoot: '', branchRef: 'refs/heads/main' }],
    };
    const malformed = [
      { ...valid, bindingId: undefined },
      { ...valid, expectedGeneration: -1 },
      { ...valid, coverageRevision: '' },
      { ...valid, coverageRevision: 'f'.repeat(129) },
      { ...valid, selections: undefined },
      { ...valid, selections: 'refs/heads/main' },
      { ...valid, selections: [{ coverageRoot: '' }] },
      { ...valid, selections: [{ coverageRoot: 3, branchRef: 'refs/heads/main' }] },
      { ...valid, selections: [{ coverageRoot: '', branchRef: '' }] },
      { ...valid, selections: Array.from({ length: 257 }, () => valid.selections[0]) },
    ];
    for (const [index, command] of malformed.entries()) {
      port.deliver({
        type: 'command',
        id: `gm${index}`,
        command,
      } as unknown as FolderHostIncomingMessage);
    }
    await vi.waitFor(() => expect(resultFor(port, `gm${malformed.length - 1}`)).toBeDefined());
    for (const index of malformed.keys()) {
      expect(resultFor(port, `gm${index}`)).toMatchObject({ ok: false, error: 'invalid-command' });
    }
    expect(daemon.coordinator.confirmGitCoverage).not.toHaveBeenCalled();

    port.deliver({ type: 'command', id: 'gok', command: valid } as FolderHostIncomingMessage);
    await vi.waitFor(() => expect(resultFor(port, 'gok')).toBeDefined());
    expect(daemon.coordinator.confirmGitCoverage).toHaveBeenCalledTimes(1);
  });

  test('an unrecognised command kind is answered rather than dropped', async () => {
    const { port } = await started();

    port.deliver({
      type: 'command',
      id: 'c9',
      command: { kind: 'teleport' },
    } as unknown as FolderHostIncomingMessage);
    await vi.waitFor(() => expect(resultFor(port, 'c9')).toBeDefined());

    expect(resultFor(port, 'c9')).toEqual({
      type: 'command-result',
      id: 'c9',
      ok: false,
      error: 'unknown-command',
    });
  });
});

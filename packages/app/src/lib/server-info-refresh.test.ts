import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { ProviderPool } from '../editor/provider-pool';
import { switchBrainScope } from './brain-scope';
import { getFolderSync, setFolderSync } from './folder-sync-store';
import {
  getLegacyConflictNoticeSnapshot,
  resetLegacyConflictNoticeForTests,
} from './legacy-conflict-notice';
import {
  getEarlierBrainsNoticeSnapshot,
  getSetAsideBrainNoticeSnapshot,
  resetLocalHostUpgradeNoticesForTests,
} from './local-host-upgrade-notices';
import { presentPendingBrain } from './pending-brain-presentation';
import { hasBrainRuntime, setBrainRuntime } from './runtime-profile';
import {
  __resetServerCapabilitiesStoreForTests,
  getAdvertisedServerCapabilities,
  isServerInfoFailed,
  isServerInfoRefused,
  subscribeToServerCapabilities,
} from './server-capabilities-store';
import { forgetOpeningServerInfo, readOpeningServerInfo } from './server-info-read';
import {
  createSyncedReconnectGate,
  refreshServerInfo,
  startServerInfoRefresh,
} from './server-info-refresh';
import { setServerInstanceId } from './server-instance-store';
import { serverSkillsRevisionReads, subscribeServerSkillsRevision } from './server-skills-revision';
import { observeServerVersion } from './server-version-store';
import { __resetUploadLimitsForTests, getUploadLimits } from './upload-limits-store';

vi.mock('./documents-events', () => ({
  emitDocumentsChanged: vi.fn(),
}));
vi.mock('./server-instance-store', () => ({
  setServerInstanceId: vi.fn(),
}));
vi.mock('./server-version-store', () => ({
  observeServerVersion: vi.fn(),
}));

describe('createSyncedReconnectGate', () => {
  test('does NOT fire on the first invocation (cold boot)', () => {
    let calls = 0;
    const gate = createSyncedReconnectGate(() => {
      calls += 1;
    });
    gate();
    expect(calls).toBe(0);
  });

  test('fires on the second and every subsequent invocation', () => {
    let calls = 0;
    const gate = createSyncedReconnectGate(() => {
      calls += 1;
    });
    gate();
    expect(calls).toBe(0);
    gate();
    expect(calls).toBe(1);
    gate();
    expect(calls).toBe(2);
    gate();
    expect(calls).toBe(3);
  });

  test('is per-instance — fresh gates start at the cold-boot state', () => {
    let aCalls = 0;
    let bCalls = 0;
    const gateA = createSyncedReconnectGate(() => {
      aCalls += 1;
    });
    const gateB = createSyncedReconnectGate(() => {
      bCalls += 1;
    });
    gateA();
    gateA();
    gateA();
    gateB();
    expect(aCalls).toBe(2);
    expect(bCalls).toBe(0);
    gateB();
    expect(bCalls).toBe(1);
  });

  test('passes the onReconnect callback through verbatim', () => {
    const sentinel = Symbol('reconnect-fired');
    const fired: unknown[] = [];
    const gate = createSyncedReconnectGate(() => {
      fired.push(sentinel);
    });
    gate();
    gate();
    gate();
    expect(fired).toEqual([sentinel, sentinel]);
  });

  test('regression guard — flipping the gate condition would fail this test', () => {
    let calls = 0;
    const gate = createSyncedReconnectGate(() => {
      calls += 1;
    });
    gate();
    expect(calls).toBe(0);
    for (let i = 0; i < 10; i++) gate();
    expect(calls).toBe(10);
  });
});

describe('refreshServerInfo feeds the folder sync store', () => {
  const pool = {
    setExpectedServerInstanceId: () => {},
    setRecoveryDocumentCreation: () => {},
  } as unknown as ProviderPool;
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    setFolderSync(undefined);
  });

  function answer(body: Record<string, unknown>): void {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    ) as never;
  }

  test('a paused folder reaches the store, and a later answer without the field clears it', async () => {
    const paused = {
      kind: 'paused',
      repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
      pauses: [{ kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
      action: 'switch',
    };
    answer({ serverInstanceId: 'srv-1', folderSync: paused });
    await refreshServerInfo(pool, '');
    expect(getFolderSync()).toEqual(paused);

    answer({ serverInstanceId: 'srv-1' });
    await refreshServerInfo(pool, '');
    expect(getFolderSync()).toBeNull();
  });

  test('a malformed folderSync is dropped and the rest of server-info still applies', async () => {
    onTestFinished(() => setBrainRuntime(false));
    expect(hasBrainRuntime()).toBe(false);
    answer({
      serverInstanceId: 'srv-malformed-folder-sync',
      runtimeProfile: 'store-backed',
      folderSync: { kind: 'paused' },
    });
    await refreshServerInfo(pool, '');
    expect(getFolderSync()).toBeNull();
    expect(setServerInstanceId).toHaveBeenCalledWith('srv-malformed-folder-sync');
    expect(hasBrainRuntime()).toBe(true);
  });
});

describe('refreshServerInfo — server version', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.clearAllMocks();
  });

  function stubServerInfo(body: Record<string, unknown>) {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve(body),
      } as Response),
    ) as unknown as typeof globalThis.fetch;
  }

  function createPoolStub() {
    const pool = {
      setExpectedServerInstanceId: vi.fn(),
      setRecoveryDocumentCreation: vi.fn(),
      observeDiskAckBatch: vi.fn(),
    };
    return { pool: pool as unknown as ProviderPool };
  }

  test('hands the server version to the stale tab check', async () => {
    stubServerInfo({ serverInstanceId: 'srv-1', runtimeVersion: '0.83.2', protocolVersion: 2 });
    const { pool } = createPoolStub();

    await refreshServerInfo(pool);

    expect(observeServerVersion).toHaveBeenCalledWith({
      runtimeVersion: '0.83.2',
      protocolVersion: 2,
    });
  });

  test('a server that does not report its version is observed as unversioned', async () => {
    stubServerInfo({ serverInstanceId: 'srv-1' });
    const { pool } = createPoolStub();

    await refreshServerInfo(pool);

    expect(observeServerVersion).toHaveBeenCalledWith({
      runtimeVersion: null,
      protocolVersion: null,
    });
  });

  test('an unreachable server is not observed', async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.reject(new Error('network down')),
    ) as unknown as typeof globalThis.fetch;
    const { pool } = createPoolStub();

    await refreshServerInfo(pool);

    expect(observeServerVersion).not.toHaveBeenCalled();
  });
});

describe('refreshServerInfo carries the advertised upload limits to the upload queue', () => {
  const pool = {
    setExpectedServerInstanceId: () => {},
    setRecoveryDocumentCreation: () => {},
  } as unknown as ProviderPool;
  const originalFetch = globalThis.fetch;
  const advertised = {
    maxSize: 20_971_520,
    singlePartMaxSize: 20_971_520,
    partSize: 8_388_608,
    maxConcurrentParts: 2,
  };

  function serveInfo(body: Record<string, unknown>): void {
    globalThis.fetch = vi.fn(() => Promise.resolve(Response.json(body))) as never;
  }

  afterEach(() => {
    globalThis.fetch = originalFetch;
    __resetUploadLimitsForTests();
  });

  test('a server that advertises limits hands them over as sent', async () => {
    serveInfo({ serverInstanceId: 'srv-1', uploadLimits: advertised });
    await refreshServerInfo(pool, '');
    expect(getUploadLimits()).toEqual({
      maxSize: 20_971_520,
      singlePartMaxSize: 20_971_520,
      partSize: 8_388_608,
      maxConcurrentParts: 2,
    });
  });

  test('an older server without the field leaves the client with no cap of its own', async () => {
    serveInfo({ serverInstanceId: 'srv-1', uploadLimits: advertised });
    await refreshServerInfo(pool, '');
    serveInfo({ serverInstanceId: 'srv-1' });
    await refreshServerInfo(pool, '');
    expect(getUploadLimits()).toBeUndefined();
  });
});

describe('refreshServerInfo carries saved conflicts from an earlier version to the notice', () => {
  const pool = {
    setExpectedServerInstanceId: () => {},
    setRecoveryDocumentCreation: () => {},
  } as unknown as ProviderPool;
  const originalFetch = globalThis.fetch;

  function serveInfo(body: Record<string, unknown>): void {
    globalThis.fetch = vi.fn(() => Promise.resolve(Response.json(body))) as never;
  }

  afterEach(() => {
    globalThis.fetch = originalFetch;
    resetLegacyConflictNoticeForTests();
  });

  test('a host that reports saved conflicts turns the notice on', async () => {
    serveInfo({ serverInstanceId: 'srv-1', legacyConflictRecords: true });
    await refreshServerInfo(pool, '');
    expect(getLegacyConflictNoticeSnapshot()).toBe(true);
  });

  test('a later response without the field turns it off again', async () => {
    serveInfo({ serverInstanceId: 'srv-1', legacyConflictRecords: true });
    await refreshServerInfo(pool, '');
    serveInfo({ serverInstanceId: 'srv-1' });
    await refreshServerInfo(pool, '');
    expect(getLegacyConflictNoticeSnapshot()).toBe(false);
  });
});

describe('refreshServerInfo carries the local host upgrade facts to their notices', () => {
  const pool = {
    setExpectedServerInstanceId: () => {},
    setRecoveryDocumentCreation: () => {},
  } as unknown as ProviderPool;
  const originalFetch = globalThis.fetch;

  function serveInfo(body: Record<string, unknown>): void {
    globalThis.fetch = vi.fn(() => Promise.resolve(Response.json(body))) as never;
  }

  afterEach(() => {
    globalThis.fetch = originalFetch;
    resetLocalHostUpgradeNoticesForTests();
  });

  test('a host that reports a set-aside database and earlier brains turns both notices on', async () => {
    serveInfo({
      serverInstanceId: 'srv-1',
      setAsideBrainDatabase: '/state/projects/older/project.sqlite',
      earlierBrainDatabases: ['/state/projects/earlier/project.sqlite'],
    });
    await refreshServerInfo(pool, '');
    expect(getSetAsideBrainNoticeSnapshot()).toBe('/state/projects/older/project.sqlite');
    expect(getEarlierBrainsNoticeSnapshot()).toEqual(['/state/projects/earlier/project.sqlite']);
  });

  test('an earlier host that names the databases only under their earlier names turns both notices on too', async () => {
    serveInfo({
      serverInstanceId: 'srv-1',
      setAsideProjectDatabase: '/state/projects/older/project.sqlite',
      earlierProjectDatabases: ['/state/projects/earlier/project.sqlite'],
    });
    await refreshServerInfo(pool, '');
    expect(getSetAsideBrainNoticeSnapshot()).toBe('/state/projects/older/project.sqlite');
    expect(getEarlierBrainsNoticeSnapshot()).toEqual(['/state/projects/earlier/project.sqlite']);
  });

  test('a response without the fields, as Cloud and the Node server send, shows neither', async () => {
    serveInfo({
      serverInstanceId: 'srv-1',
      setAsideProjectDatabase: '/state/projects/older/project.sqlite',
      earlierProjectDatabases: ['/state/projects/earlier/project.sqlite'],
    });
    await refreshServerInfo(pool, '');
    serveInfo({ serverInstanceId: 'srv-1' });
    await refreshServerInfo(pool, '');
    expect(getSetAsideBrainNoticeSnapshot()).toBeUndefined();
    expect(getEarlierBrainsNoticeSnapshot()).toBeUndefined();
  });
});

describe('refreshServerInfo — advertised capabilities', () => {
  const pool = {
    setExpectedServerInstanceId: () => {},
    setRecoveryDocumentCreation: () => {},
    observeDiskAckBatch: () => {},
  } as unknown as ProviderPool;
  const originalFetch = globalThis.fetch;

  function serveInfo(body: Record<string, unknown>): void {
    globalThis.fetch = vi.fn(() => Promise.resolve(Response.json(body))) as never;
  }

  afterEach(() => {
    globalThis.fetch = originalFetch;
    __resetServerCapabilitiesStoreForTests();
  });

  test('the brain capabilities, link graph, agent threads and search a host reports reach the store, and a stored file editing setting does not', async () => {
    serveInfo({
      serverInstanceId: 'srv-1',
      runtimeProfile: 'store-backed',
      brainCapabilities: { localFs: true, localGit: false },
      storedFileEditing: 'all',
      linkGraph: true,
      agentThreads: true,
      search: { query: true },
    });
    await refreshServerInfo(pool, '');
    expect(getAdvertisedServerCapabilities()).toEqual({
      brainCapabilities: { localFs: true, localGit: false },
      linkGraph: true,
      agentThreads: true,
      search: { query: true },
    });
    setBrainRuntime(false);
  });

  test('an older server that omits the fields leaves each to the host default', async () => {
    serveInfo({ serverInstanceId: 'srv-1' });
    await refreshServerInfo(pool, '');
    expect(getAdvertisedServerCapabilities()).toEqual({
      brainCapabilities: null,
      linkGraph: null,
      agentThreads: null,
      search: null,
    });
  });

  test('an unreachable server leaves the capabilities unanswered and records the failure', async () => {
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('offline'))) as never;
    await refreshServerInfo(pool, '');
    expect(getAdvertisedServerCapabilities()).toBeNull();
    expect(isServerInfoFailed()).toBe(true);
  });

  test('an error response records the failure too', async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(Response.json({ title: 'unavailable' }, { status: 503 })),
    ) as never;
    await refreshServerInfo(pool, '');
    expect(isServerInfoFailed()).toBe(true);
  });

  test('an answered server-info records no failure, and clears one recorded before it', async () => {
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('offline'))) as never;
    await refreshServerInfo(pool, '');
    expect(isServerInfoFailed()).toBe(true);
    serveInfo({ serverInstanceId: 'srv-1' });
    await refreshServerInfo(pool, '');
    expect(isServerInfoFailed()).toBe(false);
  });

  test('each failure logs one warning naming its reason and no response body', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    globalThis.fetch = vi.fn(() =>
      Promise.reject(new DOMException('timed out', 'TimeoutError')),
    ) as never;
    await refreshServerInfo(pool, '');
    globalThis.fetch = vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))) as never;
    await refreshServerInfo(pool, '');
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(new Response('upstream detail', { status: 502 })),
    ) as never;
    await refreshServerInfo(pool, '');
    globalThis.fetch = vi.fn(() => Promise.resolve(new Response('not json'))) as never;
    await refreshServerInfo(pool, '');
    expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      { event: 'ok-server-info-unavailable', reason: 'timeout', status: null },
      { event: 'ok-server-info-unavailable', reason: 'network', status: null },
      { event: 'ok-server-info-unavailable', reason: 'http', status: 502 },
      { event: 'ok-server-info-unavailable', reason: 'parse', status: null },
    ]);
    warn.mockRestore();
  });
});

describe('startServerInfoRefresh keeps asking until the host answers', () => {
  const pool = {
    setExpectedServerInstanceId: () => {},
    setRecoveryDocumentCreation: () => {},
    observeDiskAckBatch: () => {},
  } as unknown as ProviderPool;
  const originalFetch = globalThis.fetch;
  const answer = {
    serverInstanceId: 'srv-1',
    brainCapabilities: { localFs: true, localGit: false },
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    presentPendingBrain(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
    globalThis.fetch = originalFetch;
    __resetServerCapabilitiesStoreForTests();
    forgetOpeningServerInfo();
  });

  test('the first read takes the opening read another reader started, and later reads ask again', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(Response.json(answer)));
    globalThis.fetch = fetchMock as never;

    const opening = readOpeningServerInfo();
    const stop = startServerInfoRefresh(pool, '', [1_000]);
    await vi.advanceTimersByTimeAsync(0);
    expect((await opening).outcome).toBe('answered');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getAdvertisedServerCapabilities()?.brainCapabilities).toEqual({
      localFs: true,
      localGit: false,
    });

    await refreshServerInfo(pool, '');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    stop();

    const later = startServerInfoRefresh(pool, '', [1_000]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    later();
  });

  test('an answered opening read is not handed to a refresh that starts after the opening', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(Response.json(answer)));
    globalThis.fetch = fetchMock as never;

    expect((await readOpeningServerInfo()).outcome).toBe('answered');
    await vi.advanceTimersByTimeAsync(5_000);
    const stop = startServerInfoRefresh(pool, '', [1_000]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    stop();
  });

  test('an opening read that went unanswered is asked again by the next reader', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockImplementation(() => Promise.resolve(Response.json(answer)));
    globalThis.fetch = fetchMock as never;

    expect((await readOpeningServerInfo()).outcome).toBe('unavailable');
    const stop = startServerInfoRefresh(pool, '', [1_000]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(isServerInfoFailed()).toBe(false);
    stop();
  });

  test('a read that times out is retried after the first delay, and the answer reaches the store', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'))
      .mockImplementation(() => Promise.resolve(Response.json(answer)));
    globalThis.fetch = fetchMock as never;

    const stop = startServerInfoRefresh(pool, '', [1_000, 5_000]);
    await vi.advanceTimersByTimeAsync(0);
    expect(isServerInfoFailed()).toBe(true);
    expect(isServerInfoRefused()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getAdvertisedServerCapabilities()?.brainCapabilities).toEqual({
      localFs: true,
      localGit: false,
    });
    expect(isServerInfoFailed()).toBe(false);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    stop();
  });

  test('does not ask a Brain still being set up, and asks once setup finishes', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(Response.json(answer)));
    globalThis.fetch = fetchMock as never;
    presentPendingBrain('brain-1');

    const stop = startServerInfoRefresh(pool, '', [1_000, 5_000]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(isServerInfoFailed()).toBe(false);

    presentPendingBrain(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getAdvertisedServerCapabilities()?.brainCapabilities).toEqual({
      localFs: true,
      localGit: false,
    });
    stop();
  });

  test('later failures wait the later delays, and the last delay repeats', async () => {
    const fetchMock = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')));
    globalThis.fetch = fetchMock as never;

    const stop = startServerInfoRefresh(pool, '', [1_000, 5_000]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    stop();
  });

  test('stopping cancels a pending retry', async () => {
    const fetchMock = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')));
    globalThis.fetch = fetchMock as never;

    const stop = startServerInfoRefresh(pool, '', [1_000]);
    await vi.advanceTimersByTimeAsync(0);
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('a read stopped mid-flight applies nothing, calls no pool method, and arms no retry', async () => {
    const poolOld = {
      setExpectedServerInstanceId: vi.fn(),
      setRecoveryDocumentCreation: vi.fn(),
      observeDiskAckBatch: vi.fn(),
    } as unknown as ProviderPool;
    let releaseOld: (response: Response) => void = () => {};
    const fetchMock = vi.fn(() => {
      const { promise, resolve } = Promise.withResolvers<Response>();
      releaseOld = resolve;
      return promise;
    });
    globalThis.fetch = fetchMock as never;

    const stop = startServerInfoRefresh(poolOld, '', [1_000]);
    await vi.advanceTimersByTimeAsync(0);
    stop();
    const revisions = vi.fn();
    const unsubscribe = subscribeServerSkillsRevision(revisions);

    const poolNew = {
      setExpectedServerInstanceId: vi.fn(),
      setRecoveryDocumentCreation: vi.fn(),
      observeDiskAckBatch: vi.fn(),
    } as unknown as ProviderPool;
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        Response.json({
          serverInstanceId: 'srv-new',
          brainCapabilities: { localFs: true, localGit: false },
        }),
      ),
    ) as never;
    await refreshServerInfo(poolNew, '');
    expect(getAdvertisedServerCapabilities()?.brainCapabilities).toEqual({
      localFs: true,
      localGit: false,
    });

    releaseOld(
      Response.json({
        serverInstanceId: 'srv-old',
        brainCapabilities: { localFs: true, localGit: true },
      }),
    );
    await vi.advanceTimersByTimeAsync(1);

    expect(getAdvertisedServerCapabilities()?.brainCapabilities).toEqual({
      localFs: true,
      localGit: false,
    });
    expect(poolOld.setExpectedServerInstanceId).not.toHaveBeenCalled();
    expect(poolOld.setRecoveryDocumentCreation).not.toHaveBeenCalled();
    expect(poolOld.observeDiskAckBatch).not.toHaveBeenCalled();
    expect(isServerInfoFailed()).toBe(false);
    expect(revisions).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    unsubscribe();
    stop();
  });

  test('a read stopped mid-flight records no failure and no warning when it then fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let rejectOld: (error: unknown) => void = () => {};
    globalThis.fetch = vi.fn(() => {
      const { promise, reject } = Promise.withResolvers<Response>();
      rejectOld = reject;
      return promise;
    }) as never;

    const revisions = vi.fn();
    const unsubscribe = subscribeServerSkillsRevision(revisions);
    const fetchMock = vi.mocked(globalThis.fetch);
    const stop = startServerInfoRefresh(pool, '', [1_000]);
    await vi.advanceTimersByTimeAsync(0);
    stop();
    rejectOld(new TypeError('Failed to fetch'));
    await vi.advanceTimersByTimeAsync(1);

    expect(isServerInfoFailed()).toBe(false);
    expect(getAdvertisedServerCapabilities()).toBeNull();
    expect(warn).not.toHaveBeenCalled();
    expect(revisions).not.toHaveBeenCalled();
    unsubscribe();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  test('a stop made by a subscriber to the failure it records arms no retry and starts no later read', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(Response.json({ title: 'starting' }, { status: 503 })),
    );
    globalThis.fetch = fetchMock as never;

    let stop: () => void = () => {};
    const unsubscribe = subscribeToServerCapabilities(() => {
      if (isServerInfoFailed()) stop();
    });
    const readsBefore = serverSkillsRevisionReads();
    stop = startServerInfoRefresh(pool, '', [1_000]);
    await vi.advanceTimersByTimeAsync(0);
    expect(isServerInfoFailed()).toBe(true);
    expect(serverSkillsRevisionReads()).toBe(readsBefore + 1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(serverSkillsRevisionReads()).toBe(readsBefore + 1);
    expect(vi.getTimerCount()).toBe(0);
    unsubscribe();
  });

  test("a later pool whose first read is lost retries, though an earlier pool's answer is in the store", async () => {
    const earlierPool = {
      setExpectedServerInstanceId: vi.fn(),
      setRecoveryDocumentCreation: vi.fn(),
      observeDiskAckBatch: vi.fn(),
    } as unknown as ProviderPool;
    globalThis.fetch = vi.fn(() => Promise.resolve(Response.json(answer))) as never;
    await refreshServerInfo(earlierPool, '');
    expect(getAdvertisedServerCapabilities()).not.toBeNull();

    const laterPool = {
      setExpectedServerInstanceId: vi.fn(),
      setRecoveryDocumentCreation: vi.fn(),
      observeDiskAckBatch: vi.fn(),
    } as unknown as ProviderPool;
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'))
      .mockImplementation(() =>
        Promise.resolve(Response.json({ ...answer, serverInstanceId: 'srv-2' })),
      );
    globalThis.fetch = fetchMock as never;

    const stop = startServerInfoRefresh(laterPool, '', [1_000]);
    await vi.advanceTimersByTimeAsync(0);
    expect(laterPool.setExpectedServerInstanceId).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(laterPool.setExpectedServerInstanceId).toHaveBeenCalledWith('srv-2');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    stop();
  });

  test('a host that is still booting (5xx) is asked again', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ title: 'starting' }, { status: 503 }))
      .mockImplementation(() => Promise.resolve(Response.json(answer)));
    globalThis.fetch = fetchMock as never;

    const stop = startServerInfoRefresh(pool, '', [1_000]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getAdvertisedServerCapabilities()).not.toBeNull();
    stop();
  });

  test.each([
    ['a refused session (401)', () => Response.json({ title: 'unauthorized' }, { status: 401 })],
    ['an unknown route (404)', () => Response.json({ title: 'not found' }, { status: 404 })],
    ['a body that is not JSON', () => new Response('not json')],
    ['a body that does not match the schema', () => Response.json({ serverInstanceId: '' })],
  ])(
    '%s cannot become an answer by waiting, so it is read once and not retried',
    async (_label, respond) => {
      const fetchMock = vi.fn(() => Promise.resolve(respond()));
      globalThis.fetch = fetchMock as never;

      const stop = startServerInfoRefresh(pool, '', [1_000]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(isServerInfoFailed()).toBe(true);
      expect(isServerInfoRefused()).toBe(true);
      stop();
    },
  );

  test('a one-off read refused while the loop waits to retry leaves the answer still to come', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ title: 'starting' }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ title: 'unauthorized' }, { status: 401 }))
      .mockImplementation(() => Promise.resolve(Response.json(answer)));
    globalThis.fetch = fetchMock as never;

    const stop = startServerInfoRefresh(pool, '', [1_000]);
    await vi.advanceTimersByTimeAsync(0);
    expect(isServerInfoFailed()).toBe(true);

    await refreshServerInfo(pool, '');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(isServerInfoRefused()).toBe(false);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(getAdvertisedServerCapabilities()?.brainCapabilities).toEqual({
      localFs: true,
      localGit: false,
    });
    stop();
  });

  test('a refused read is forgotten when the project scope switches', async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(Response.json({ title: 'unauthorized' }, { status: 401 })),
    ) as never;

    const stop = startServerInfoRefresh(pool, '', [1_000]);
    await vi.advanceTimersByTimeAsync(0);
    expect(isServerInfoRefused()).toBe(true);

    switchBrainScope({ brainPath: null });
    expect(isServerInfoRefused()).toBe(false);
    expect(isServerInfoFailed()).toBe(false);
    stop();
  });

  test('a first read that answers schedules no retry', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(Response.json(answer)));
    globalThis.fetch = fetchMock as never;

    const stop = startServerInfoRefresh(pool, '', [1_000]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    stop();
  });
});

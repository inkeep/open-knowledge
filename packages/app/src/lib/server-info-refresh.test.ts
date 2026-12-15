import { loneFileDigest } from '@inkeep/openknowledge-core/names';
import type { FolderSync } from '@inkeep/openknowledge-core/schemas/cc1';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  BRAIN_SERVER_FACTS,
  BRAIN_SERVER_STATUS,
  leaveBrowserBrain,
  refusedStatus,
  serveBrainServerReads,
  serveBrainServerStatus,
  showBrowserBrain,
} from '@/test-utils/brain-server-reads.test-helper';
import type { ProviderPool } from '../editor/provider-pool';
import { enterLoneFile, switchBrainScope } from './brain-scope';
import { getFolderSync, setFolderSync } from './folder-sync-store';
import {
  getLegacyConflictNoticeSnapshot,
  resetLegacyConflictNoticeForTests,
} from './legacy-conflict-notice';
import {
  getEarlierBrainsNoticeSnapshot,
  getRebuiltBrainNoticeSnapshot,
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
import { forgetOpeningServerStatus, readOpeningServerStatus } from './server-info-read';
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

const pool = {
  setExpectedServerInstanceId: () => {},
  setRecoveryDocumentCreation: () => {},
  observeDiskAckBatch: () => {},
} as unknown as ProviderPool;

describe('refreshServerInfo', () => {
  beforeEach(showBrowserBrain);
  afterEach(() => {
    leaveBrowserBrain();
    setFolderSync(undefined);
    setBrainRuntime(false);
    vi.clearAllMocks();
    __resetUploadLimitsForTests();
    resetLegacyConflictNoticeForTests();
    resetLocalHostUpgradeNoticesForTests();
    __resetServerCapabilitiesStoreForTests();
  });

  test('a paused folder reaches the store, and a later answer without one clears it', async () => {
    const paused = {
      kind: 'paused',
      repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
      pauses: [{ kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
      action: 'switch',
    } satisfies FolderSync;
    serveBrainServerReads({ status: { folderSync: paused } });
    await refreshServerInfo(pool);
    expect(getFolderSync()).toEqual(paused);

    serveBrainServerReads();
    await refreshServerInfo(pool);
    expect(getFolderSync()).toBeNull();
  });

  test('the saved state vectors reach the pool decoded, and one that is not base64 is skipped', async () => {
    const observeDiskAckBatch = vi.fn();
    serveBrainServerReads({ status: { savedStateVectors: { note: 'AQI=', broken: '%' } } });
    await refreshServerInfo({ ...pool, observeDiskAckBatch } as unknown as ProviderPool);
    expect(observeDiskAckBatch).toHaveBeenCalledWith({ note: new Uint8Array([1, 2]) });
  });

  test('hands the server version to the stale tab check and its instance to the store', async () => {
    serveBrainServerReads({
      server: { serverInstanceId: 'srv-2', runtimeVersion: '0.83.2', protocolVersion: 2 },
    });
    await refreshServerInfo(pool);
    expect(observeServerVersion).toHaveBeenCalledWith({
      runtimeVersion: '0.83.2',
      protocolVersion: 2,
    });
    expect(setServerInstanceId).toHaveBeenCalledWith('srv-2');
  });

  test('a brain whose server facts cannot be read applies nothing', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    vi.stubGlobal('fetch', (url: string) =>
      url.endsWith('/server/status')
        ? Promise.resolve(Response.json({ ...BRAIN_SERVER_STATUS, legacyConflictRecords: true }))
        : Promise.reject(new TypeError('Failed to fetch')),
    );
    expect(await refreshServerInfo(pool)).toBe('unavailable');
    expect(observeServerVersion).not.toHaveBeenCalled();
    expect(getLegacyConflictNoticeSnapshot()).toBe(false);
  });

  test('a server that advertises upload limits hands them over, and one without leaves no cap', async () => {
    serveBrainServerReads({
      server: {
        uploadLimits: {
          maxSize: 20_971_520,
          singlePartMaxSize: 20_971_520,
          basePartSize: 8_388_608,
          maxConcurrentParts: 2,
        },
      },
    });
    await refreshServerInfo(pool);
    expect(getUploadLimits()).toEqual({
      maxSize: 20_971_520,
      singlePartMaxSize: 20_971_520,
      partSize: 8_388_608,
      maxConcurrentParts: 2,
    });

    serveBrainServerReads();
    await refreshServerInfo(pool);
    expect(getUploadLimits()).toBeUndefined();
  });

  test('saved conflicts turn the notice on, and a later answer without them turns it off', async () => {
    serveBrainServerReads({ status: { legacyConflictRecords: true } });
    await refreshServerInfo(pool);
    expect(getLegacyConflictNoticeSnapshot()).toBe(true);

    serveBrainServerReads();
    await refreshServerInfo(pool);
    expect(getLegacyConflictNoticeSnapshot()).toBe(false);
  });

  test('a set-aside database and earlier brains turn both notices on, and a later answer without them turns both off', async () => {
    serveBrainServerReads({
      status: {
        setAsideBrainDatabase: '/state/projects/older/project.sqlite',
        earlierBrainDatabases: ['/state/projects/earlier/project.sqlite'],
      },
    });
    await refreshServerInfo(pool);
    expect(getSetAsideBrainNoticeSnapshot()).toBe('/state/projects/older/project.sqlite');
    expect(getEarlierBrainsNoticeSnapshot()).toEqual(['/state/projects/earlier/project.sqlite']);

    serveBrainServerReads();
    await refreshServerInfo(pool);
    expect(getSetAsideBrainNoticeSnapshot()).toBeUndefined();
    expect(getEarlierBrainsNoticeSnapshot()).toBeUndefined();
  });

  test('on the desktop app, a failed status read keeps the rebuilt-brain notice an earlier answer reported', async () => {
    vi.stubGlobal('window', {
      okDesktop: {},
      location: { origin: 'http://localhost', pathname: '/', protocol: 'http:' },
    });
    enterLoneFile(
      {
        origin: 'http://127.0.0.1:52001',
        documentName: 'notes',
        fileName: 'notes.md',
        path: '/tmp/notes.md',
      },
      await loneFileDigest('/tmp/notes.md'),
    );
    onTestFinished(() => {
      switchBrainScope({ brainPath: null });
    });
    serveBrainServerReads({ status: { rebuildBackup: '/state/backups/rebuilt.sqlite' } });
    await refreshServerInfo(pool);
    expect(getRebuiltBrainNoticeSnapshot()).toBe('/state/backups/rebuilt.sqlite');

    vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    serveBrainServerStatus(async () => refusedStatus(503, 'SERVICE_UNAVAILABLE'));
    await refreshServerInfo(pool);
    expect(getRebuiltBrainNoticeSnapshot()).toBe('/state/backups/rebuilt.sqlite');
  });

  test('local files, the link graph, agent threads and search reach the store', async () => {
    serveBrainServerReads({
      server: { serves: { ...BRAIN_SERVER_FACTS.serves, agentThreads: true, linkGraph: false } },
      status: { localFiles: true },
    });
    await refreshServerInfo(pool);
    expect(getAdvertisedServerCapabilities()).toEqual({
      brainCapabilities: { localFs: true },
      linkGraph: false,
      agentThreads: true,
      search: { query: true },
    });
    expect(hasBrainRuntime()).toBe(true);
  });

  test('a failed read leaves the capabilities unanswered and records it, and an answer clears it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    serveBrainServerStatus(async () => refusedStatus(503, 'SERVICE_UNAVAILABLE'));
    await refreshServerInfo(pool);
    expect(getAdvertisedServerCapabilities()).toBeNull();
    expect(isServerInfoFailed()).toBe(true);

    serveBrainServerReads();
    await refreshServerInfo(pool);
    expect(isServerInfoFailed()).toBe(false);
  });

  test('each failure logs one warning naming its reason and no response body', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => {
      warn.mockRestore();
    });
    const failures: (() => Promise<Response>)[] = [
      () => Promise.reject(new DOMException('timed out', 'TimeoutError')),
      () => Promise.reject(new TypeError('Failed to fetch')),
      () => Promise.resolve(refusedStatus(503, 'SERVICE_UNAVAILABLE')),
      () => Promise.resolve(new Response('not json')),
    ];
    for (const respond of failures) {
      serveBrainServerStatus(respond);
      await refreshServerInfo(pool);
    }
    expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      { event: 'ok-server-info-unavailable', reason: 'timeout', status: null },
      { event: 'ok-server-info-unavailable', reason: 'network', status: null },
      { event: 'ok-server-info-unavailable', reason: 'http', status: 503 },
      { event: 'ok-server-info-unavailable', reason: 'malformed-response', status: null },
    ]);
  });
});

describe('startServerInfoRefresh keeps asking until the host answers', () => {
  const answer = { ...BRAIN_SERVER_STATUS, localFiles: true };

  beforeEach(() => {
    showBrowserBrain();
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    presentPendingBrain(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
    leaveBrowserBrain();
    __resetServerCapabilitiesStoreForTests();
    forgetOpeningServerStatus();
  });

  test('the first read takes the opening read another reader started, and later reads ask again', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(Response.json(answer)));
    serveBrainServerStatus(fetchMock);

    const opening = readOpeningServerStatus();
    const stop = startServerInfoRefresh(pool, [1_000]);
    await vi.advanceTimersByTimeAsync(0);
    expect((await opening).outcome).toBe('answered');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getAdvertisedServerCapabilities()?.brainCapabilities).toEqual({ localFs: true });

    await refreshServerInfo(pool);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    stop();

    const later = startServerInfoRefresh(pool, [1_000]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    later();
  });

  test('an answered opening read is not handed to a refresh that starts after the opening', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(Response.json(answer)));
    serveBrainServerStatus(fetchMock);

    expect((await readOpeningServerStatus()).outcome).toBe('answered');
    await vi.advanceTimersByTimeAsync(5_000);
    const stop = startServerInfoRefresh(pool, [1_000]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    stop();
  });

  test('an opening read that went unanswered is asked again by the next reader', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockImplementation(() => Promise.resolve(Response.json(answer)));
    serveBrainServerStatus(fetchMock);

    expect((await readOpeningServerStatus()).outcome).toBe('unavailable');
    const stop = startServerInfoRefresh(pool, [1_000]);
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
    serveBrainServerStatus(fetchMock);

    const stop = startServerInfoRefresh(pool, [1_000, 5_000]);
    await vi.advanceTimersByTimeAsync(0);
    expect(isServerInfoFailed()).toBe(true);
    expect(isServerInfoRefused()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getAdvertisedServerCapabilities()?.brainCapabilities).toEqual({ localFs: true });
    expect(isServerInfoFailed()).toBe(false);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    stop();
  });

  test('does not ask a Brain still being set up, and asks once setup finishes', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(Response.json(answer)));
    serveBrainServerStatus(fetchMock);
    presentPendingBrain('brain-1');

    const stop = startServerInfoRefresh(pool, [1_000, 5_000]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(isServerInfoFailed()).toBe(false);

    presentPendingBrain(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getAdvertisedServerCapabilities()?.brainCapabilities).toEqual({ localFs: true });
    stop();
  });

  test('later failures wait the later delays, and the last delay repeats', async () => {
    const fetchMock = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')));
    serveBrainServerStatus(fetchMock);

    const stop = startServerInfoRefresh(pool, [1_000, 5_000]);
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
    serveBrainServerStatus(fetchMock);

    const stop = startServerInfoRefresh(pool, [1_000]);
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
    serveBrainServerStatus(fetchMock);

    const stop = startServerInfoRefresh(poolOld, [1_000]);
    await vi.advanceTimersByTimeAsync(0);
    stop();
    const revisions = vi.fn();
    const unsubscribe = subscribeServerSkillsRevision(revisions);

    const poolNew = {
      setExpectedServerInstanceId: vi.fn(),
      setRecoveryDocumentCreation: vi.fn(),
      observeDiskAckBatch: vi.fn(),
    } as unknown as ProviderPool;
    serveBrainServerReads({ status: { localFiles: true } });
    await refreshServerInfo(poolNew);
    expect(getAdvertisedServerCapabilities()?.brainCapabilities).toEqual({ localFs: true });

    releaseOld(Response.json(BRAIN_SERVER_STATUS));
    await vi.advanceTimersByTimeAsync(1);

    expect(getAdvertisedServerCapabilities()?.brainCapabilities).toEqual({ localFs: true });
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
    const fetchMock = vi.fn(() => {
      const { promise, reject } = Promise.withResolvers<Response>();
      rejectOld = reject;
      return promise;
    });
    serveBrainServerStatus(fetchMock);

    const revisions = vi.fn();
    const unsubscribe = subscribeServerSkillsRevision(revisions);
    const stop = startServerInfoRefresh(pool, [1_000]);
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
    const fetchMock = vi.fn(() => Promise.resolve(refusedStatus(503, 'SERVICE_UNAVAILABLE')));
    serveBrainServerStatus(fetchMock);

    let stop: () => void = () => {};
    const unsubscribe = subscribeToServerCapabilities(() => {
      if (isServerInfoFailed()) stop();
    });
    const readsBefore = serverSkillsRevisionReads();
    stop = startServerInfoRefresh(pool, [1_000]);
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
    serveBrainServerReads();
    await refreshServerInfo(earlierPool);
    expect(getAdvertisedServerCapabilities()).not.toBeNull();

    const laterPool = {
      setExpectedServerInstanceId: vi.fn(),
      setRecoveryDocumentCreation: vi.fn(),
      observeDiskAckBatch: vi.fn(),
    } as unknown as ProviderPool;
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'))
      .mockImplementation(() => Promise.resolve(Response.json(answer)));
    serveBrainServerStatus(fetchMock, { serverInstanceId: 'srv-2' });

    const stop = startServerInfoRefresh(laterPool, [1_000]);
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
      .mockResolvedValueOnce(refusedStatus(503, 'SERVICE_UNAVAILABLE'))
      .mockImplementation(() => Promise.resolve(Response.json(answer)));
    serveBrainServerStatus(fetchMock);

    const stop = startServerInfoRefresh(pool, [1_000]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getAdvertisedServerCapabilities()).not.toBeNull();
    stop();
  });

  test('a malformed answer, which a proxy in the way can send, is asked again', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('not json'))
      .mockResolvedValueOnce(Response.json({ localFiles: 'yes' }))
      .mockImplementation(() => Promise.resolve(Response.json(answer)));
    serveBrainServerStatus(fetchMock);

    const stop = startServerInfoRefresh(pool, [1_000]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(getAdvertisedServerCapabilities()?.brainCapabilities).toEqual({ localFs: true });
    stop();
  });

  test.each([
    ['a refused session (401)', () => refusedStatus(401, 'UNAUTHORIZED')],
    ['an unknown route (404)', () => refusedStatus(404, 'NOT_FOUND')],
  ])(
    '%s cannot become an answer by waiting, so it is read once and not retried',
    async (_label, respond) => {
      const fetchMock = vi.fn(() => Promise.resolve(respond()));
      serveBrainServerStatus(fetchMock);

      const stop = startServerInfoRefresh(pool, [1_000]);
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
      .mockResolvedValueOnce(refusedStatus(503, 'SERVICE_UNAVAILABLE'))
      .mockResolvedValueOnce(refusedStatus(401, 'UNAUTHORIZED'))
      .mockImplementation(() => Promise.resolve(Response.json(answer)));
    serveBrainServerStatus(fetchMock);

    const stop = startServerInfoRefresh(pool, [1_000]);
    await vi.advanceTimersByTimeAsync(0);
    expect(isServerInfoFailed()).toBe(true);

    await refreshServerInfo(pool);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(isServerInfoRefused()).toBe(false);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(getAdvertisedServerCapabilities()?.brainCapabilities).toEqual({ localFs: true });
    stop();
  });

  test('a refused read is forgotten when the project scope switches', async () => {
    serveBrainServerStatus(() => Promise.resolve(refusedStatus(401, 'UNAUTHORIZED')));

    const stop = startServerInfoRefresh(pool, [1_000]);
    await vi.advanceTimersByTimeAsync(0);
    expect(isServerInfoRefused()).toBe(true);

    switchBrainScope({ brainPath: null });
    expect(isServerInfoRefused()).toBe(false);
    expect(isServerInfoFailed()).toBe(false);
    stop();
  });

  test('a first read that answers schedules no retry', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(Response.json(answer)));
    serveBrainServerStatus(fetchMock);

    const stop = startServerInfoRefresh(pool, [1_000]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    stop();
  });
});

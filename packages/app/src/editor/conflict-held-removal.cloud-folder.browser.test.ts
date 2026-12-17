import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import type {
  CloudFolderActivityRow,
  CloudFolderPhase,
  CloudFolderState,
  CloudFolderStateEvent,
  CloudFolderStuckDoc,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { readCloudConflict, subscribeCloudConflicts } from '@/hooks/use-conflicts';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { _resetCloudFolderState, subscribeCloudFolderState } from '@/lib/cloud-folder-state';
import {
  createConflictHeldRemoval,
  HELD_UNDETERMINED_CONFLICT_LIMIT_MS,
  UNDETERMINED_CONFLICT_LIMIT_MS,
} from './conflict-held-removal';

const CLOUD_SERVER = 'https://ok.example.com';
const BRAIN_ID = '33333333-3333-4333-8333-333333333333';
const BRAIN_URL = cloudBrainBaseUrl(CLOUD_SERVER, BRAIN_ID);

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}
const DOC = 'people/Untitled';
const SINCE = 1_700_000_000_000;

function stuckConflict(): CloudFolderStuckDoc {
  return {
    incidentId: 'incident-1',
    documentPath: DOC,
    relPath: `${DOC}.md`,
    reason: 'conflict',
    owner: 'user',
    shape: 'modify-delete',
    detail: null,
    attempts: 0,
    since: SINCE,
    nextRetryAt: null,
  };
}

function unstuckRow(at: number): CloudFolderActivityRow {
  return {
    id: `a${at}`,
    path: `${DOC}.md`,
    kind: 'unstuck',
    at,
    detail: null,
    reason: 'resolved',
    unseen: false,
  };
}

function folderState(
  stuck: readonly CloudFolderStuckDoc[],
  options: { activity?: readonly CloudFolderActivityRow[]; phase?: CloudFolderPhase } = {},
): CloudFolderState {
  return {
    projectUrl: BRAIN_URL,
    folder: '/Users/ada/Cloud notes',
    phase: options.phase ?? (stuck.length > 0 ? 'needs-attention' : 'up-to-date'),
    pauseReason: null,
    progress: null,
    pending: 0,
    stuck: [...stuck],
    reachable: true,
    unseen: 0,
    activity: [...(options.activity ?? [])],
    lastError: null,
    updatedAt: SINCE,
  };
}

const bridgeListeners = new Set<(event: CloudFolderStateEvent) => void>();
let resolveSeed: (state: CloudFolderState | null) => void = () => {};
let rejectSeed: (error: Error) => void = () => {};

function publish(state: CloudFolderState | null): void {
  for (const listener of bridgeListeners) listener({ projectUrl: BRAIN_URL, state });
}

function installCloudWindow(): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      platform: 'darwin',
      config: {},
      cloud: {
        getFolderState: () => {
          const { promise, resolve, reject } = Promise.withResolvers<CloudFolderState | null>();
          resolveSeed = resolve;
          rejectSeed = reject;
          return promise;
        },
        onFolderState: (listener: (event: CloudFolderStateEvent) => void) => {
          bridgeListeners.add(listener);
          return () => bridgeListeners.delete(listener);
        },
      },
    },
  });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer(CLOUD_SERVER)), accountId: 'usr_ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Cloud notes',
  });
}

function rig() {
  const calls: string[] = [];
  const removal = createConflictHeldRemoval({
    read: readCloudConflict,
    subscribe: subscribeCloudConflicts,
    reconnect: (documentPath) => calls.push(`reconnect ${documentPath}`),
    remove: (documentPath, hadOpenProvider) =>
      calls.push(`remove ${documentPath} ${hadOpenProvider}`),
  });
  return { removal, calls };
}

async function seedWith(state: CloudFolderState | null): Promise<void> {
  resolveSeed(state);
  await Promise.resolve();
}

async function failSeed(): Promise<void> {
  rejectSeed(new Error('folder state unavailable'));
  await Promise.resolve();
  await Promise.resolve();
}

async function seededElsewhere(state: CloudFolderState): Promise<() => void> {
  const stop = subscribeCloudFolderState(BRAIN_URL, () => {});
  await seedWith(state);
  return stop;
}

describe('a deleted-page refusal on a cloud brain', () => {
  beforeEach(() => {
    installCloudWindow();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    _resetCloudFolderState();
    bridgeListeners.clear();
    switchBrainScope({ brainPath: null });
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    vi.restoreAllMocks();
  });

  test('closes a page that has no conflict', async () => {
    const stop = await seededElsewhere(folderState([]));
    const { removal, calls } = rig();

    removal.docDeleted({ documentPath: DOC, hadOpenProvider: true });

    expect(calls).toEqual([`remove ${DOC} true`]);
    stop();
  });

  test('holds a page whose conflict is already showing, and reconnects it once the conflict is resolved', async () => {
    const stop = await seededElsewhere(folderState([stuckConflict()]));
    const { removal, calls } = rig();

    removal.docDeleted({ documentPath: DOC, hadOpenProvider: true });
    removal.docDeleted({ documentPath: DOC, hadOpenProvider: true });
    expect(calls).toEqual([]);

    publish(folderState([], { activity: [unstuckRow(SINCE + 5)] }));
    expect(calls).toEqual([`reconnect ${DOC}`]);

    removal.docDeleted({ documentPath: DOC, hadOpenProvider: true });
    expect(calls).toEqual([`reconnect ${DOC}`, `remove ${DOC} true`]);
    stop();
  });

  test('waits for the folder state when the refusal lands before it is read', async () => {
    const { removal, calls } = rig();

    removal.docDeleted({ documentPath: DOC, hadOpenProvider: true });
    expect(calls).toEqual([]);

    await seedWith(folderState([]));
    expect(calls).toEqual([`remove ${DOC} true`]);
  });

  test('keeps waiting while the folder state could not be read or the sync host is still starting', async () => {
    const { removal, calls } = rig();
    removal.docDeleted({ documentPath: DOC, hadOpenProvider: true });

    await failSeed();
    publish(folderState([], { phase: 'starting' }));
    expect(calls).toEqual([]);

    publish(folderState([stuckConflict()]));
    publish(folderState([], { phase: 'starting', activity: [unstuckRow(SINCE - 1)] }));
    publish(folderState([], { phase: 'error' }));
    expect(calls).toEqual([]);
  });

  test('closes a held page when the folder state goes away, since no resolution can follow', async () => {
    const stop = await seededElsewhere(folderState([stuckConflict()]));
    const { removal, calls } = rig();
    removal.docDeleted({ documentPath: DOC, hadOpenProvider: false });

    publish(null);

    expect(calls).toEqual([`remove ${DOC} false`]);
    expect(console.warn).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'removal.conflict-hold-ended',
        kind: 'deleted',
        fromDocumentPath: DOC,
        cause: 'no-folder-state',
      }),
    );
    stop();
  });

  test('reconnects a held page whose conflict is gone from a settled folder state without a resolution record', async () => {
    const stop = await seededElsewhere(folderState([stuckConflict()]));
    const { removal, calls } = rig();
    removal.docDeleted({ documentPath: DOC, hadOpenProvider: true });

    publish(folderState([]));

    expect(calls).toEqual([`reconnect ${DOC}`]);
    expect(console.warn).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'removal.conflict-hold-cleared-unresolved',
        kind: 'deleted',
        fromDocumentPath: DOC,
      }),
    );
    stop();
  });

  test('closes the page once the folder state stays undetermined past the limit, counted from the refusal however many snapshots arrive', async () => {
    vi.useFakeTimers();
    const { removal, calls } = rig();
    removal.docDeleted({ documentPath: DOC, hadOpenProvider: true });
    await failSeed();

    vi.advanceTimersByTime(UNDETERMINED_CONFLICT_LIMIT_MS / 2);
    publish(folderState([], { phase: 'starting' }));
    vi.advanceTimersByTime(UNDETERMINED_CONFLICT_LIMIT_MS / 2 - 1);
    publish(folderState([], { phase: 'downloading' }));
    expect(calls).toEqual([]);
    vi.advanceTimersByTime(1);

    expect(calls).toEqual([`remove ${DOC} true`]);
    expect(bridgeListeners.size).toBe(0);
    expect(console.warn).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'removal.conflict-hold-ended',
        kind: 'deleted',
        fromDocumentPath: DOC,
        cause: 'state-unavailable',
        why: 'downloading',
      }),
    );
  });

  test('closes a held page whose sync host stays down past the held limit, counting from its last conflict reading', async () => {
    vi.useFakeTimers();
    const { removal, calls } = rig();
    removal.docDeleted({ documentPath: DOC, hadOpenProvider: true });
    await seedWith(folderState([stuckConflict()]));

    publish(folderState([], { phase: 'starting' }));
    vi.advanceTimersByTime(HELD_UNDETERMINED_CONFLICT_LIMIT_MS - 1);
    publish(folderState([stuckConflict()]));
    publish(folderState([], { phase: 'paused' }));
    vi.advanceTimersByTime(HELD_UNDETERMINED_CONFLICT_LIMIT_MS / 2);
    publish(folderState([], { phase: 'error' }));
    vi.advanceTimersByTime(HELD_UNDETERMINED_CONFLICT_LIMIT_MS / 2 - 1);
    expect(calls).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(calls).toEqual([`remove ${DOC} true`]);
    expect(console.warn).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'removal.conflict-hold-ended',
        kind: 'deleted',
        fromDocumentPath: DOC,
        cause: 'state-unavailable',
        why: 'error',
      }),
    );
  });

  test('closes the page at once when the desktop has no folder state to read', () => {
    const cloud = (window.okDesktop as unknown as { cloud: { getFolderState?: unknown } }).cloud;
    delete cloud.getFolderState;
    const { removal, calls } = rig();

    removal.docDeleted({ documentPath: DOC, hadOpenProvider: true });

    expect(calls).toEqual([`remove ${DOC} true`]);
    expect(bridgeListeners.size).toBe(0);
  });

  test('stops listening to the folder state when disposed', async () => {
    const { removal, calls } = rig();
    removal.docDeleted({ documentPath: DOC, hadOpenProvider: false });
    await seedWith(folderState([stuckConflict()]));
    expect(bridgeListeners.size).toBe(1);

    removal.dispose();
    expect(bridgeListeners.size).toBe(0);

    publish(folderState([], { activity: [unstuckRow(SINCE + 5)] }));
    expect(calls).toEqual([]);
  });
});

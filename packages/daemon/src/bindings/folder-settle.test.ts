import type {
  CloudFolderState,
  CloudFolderStateEvent,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { expect, onTestFinished, test, vi } from 'vitest';
import { type SettlingManager, settleFolderPass } from './folder-settle.ts';

const BRAIN_URL = 'https://cloud.example/brains/brn_settle';

function folderState(overrides: Partial<CloudFolderState>): CloudFolderState {
  return {
    projectUrl: BRAIN_URL,
    folder: '/synthetic/notes',
    phase: 'up-to-date',
    pauseReason: null,
    progress: null,
    pending: 0,
    stuck: [],
    reachable: true,
    unseen: 0,
    activity: [],
    lastError: null,
    lastSyncedAt: null,
    updatedAt: 1,
    ...overrides,
  };
}

function manager(state: CloudFolderState, scanned: boolean): SettlingManager & { scans: number } {
  const fake = {
    scans: 0,
    syncPassState: () => state,
    onState: () => () => undefined,
    rescan: async () => {
      fake.scans += 1;
      return scanned;
    },
  };
  return fake;
}

const pass = (fake: SettlingManager) =>
  settleFolderPass(fake, BRAIN_URL, {
    deadline: 0,
    signal: new AbortController().signal,
    now: () => 1,
    quietMs: 0,
  });

test('an up-to-date folder counts as synced once a second rescan after the quiet window finds nothing new', async () => {
  const fake = manager(folderState({}), true);
  expect((await pass(fake)).outcome).toEqual({ kind: 'settled' });
  expect(fake.scans).toBe(2);
});

test('an edit whose change event arrives after the first rescan is not counted as synced', async () => {
  const settling = {
    ...folderState({}),
    safety: { phase: 'settling', settling: { generation: 2 } },
  } as unknown as CloudFolderState;
  let state = folderState({});
  const fake = {
    scans: 0,
    syncPassState: () => state,
    onState: () => () => undefined,
    rescan: async () => {
      fake.scans += 1;
      if (fake.scans === 2) state = settling;
      return true;
    },
  };
  expect((await pass(fake)).outcome).toEqual({ kind: 'progressing' });
  expect(fake.scans).toBe(2);
});

function afterEdit(edit: number, phase: 'settling' | 'ready'): CloudFolderState {
  return folderState({
    updatedAt: edit,
    safety: {
      bindingId: null,
      generation: edit,
      phase,
      holds: [],
      rescanRequired: false,
      settling: {
        phase: phase === 'settling' ? 'settling' : 'settled',
        generation: edit,
        outboundOpen: false,
        waitingSinceMs: null,
        activePath: null,
        pendingRelevance: 0,
        rescanRequired: false,
        hintCount: 0,
      },
    },
  });
}

function folderWithLateEvents(
  edits: readonly { readonly seenAfterMs: number; readonly syncedAfterMs: number }[],
): SettlingManager {
  let state = folderState({});
  const listeners = new Set<(event: CloudFolderStateEvent) => void>();
  const show = (next: CloudFolderState) => {
    state = next;
    for (const listener of listeners) listener({ projectUrl: BRAIN_URL, state: next });
  };
  edits.forEach((edit, index) => {
    setTimeout(() => show(afterEdit(index + 1, 'settling')), edit.seenAfterMs);
    setTimeout(() => show(afterEdit(index + 1, 'ready')), edit.syncedAfterMs);
  });
  return {
    syncPassState: () => state,
    onState: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    rescan: async () => true,
  };
}

test('edits already on disk whose change events arrive during the quiet window are synced before the pass answers synced', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], fakeNodeBuiltins: true });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const start = Date.now();
  const firstSyncedAfterMs = 1200;
  const quietMs = 1000;
  const folder = folderWithLateEvents([
    { seenAfterMs: 500, syncedAfterMs: firstSyncedAfterMs },
    { seenAfterMs: 1500, syncedAfterMs: 1700 },
  ]);
  const answer = settleFolderPass(folder, BRAIN_URL, {
    deadline: start + 60_000,
    signal: new AbortController().signal,
    quietMs,
  });
  await vi.runAllTimersAsync();
  expect(await answer).toEqual({ outcome: { kind: 'settled' }, state: afterEdit(2, 'ready') });
  expect(Date.now()).toBeGreaterThanOrEqual(start + firstSyncedAfterMs + quietMs);
});

test('a pass with too little time left for the quiet window answers that it is still syncing', async () => {
  const fake = manager(folderState({}), true);
  const outcome = await settleFolderPass(fake, BRAIN_URL, {
    deadline: 500,
    signal: new AbortController().signal,
    now: () => 1,
    quietMs: 1000,
  });
  expect(outcome.outcome).toEqual({ kind: 'progressing' });
  expect(fake.scans).toBe(1);
});

test('an up-to-date folder whose rescan did not run is not counted as synced', async () => {
  const fake = manager(folderState({}), false);
  expect((await pass(fake)).outcome).toEqual({ kind: 'progressing' });
  expect(fake.scans).toBe(1);
});

test('a folder that is stopped still reports what stops it when its rescan did not run', async () => {
  const fake = manager(folderState({ phase: 'error' }), false);
  expect((await pass(fake)).outcome).toEqual({ kind: 'blocked', code: 'error', retryable: false });
});

import type { CloudFolderState } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  createRemoteFolderBindingManager,
  type FolderRelayEvent,
} from '@inkeep/openknowledge-daemon/bindings';
import { describe, expect, onTestFinished, test } from 'vitest';
import type { CloudAssetDrops } from '../state-store.ts';
import { createAssetDropRegistry } from './asset-drops.ts';
import { createAssetStatusRelay } from './asset-status-relay.ts';
import { followFolderState } from './folder-state-follower.ts';

const BRAIN = 'https://cloud.example/projects/11111111-1111-4111-8111-111111111111';
const ALICE_FOLDER = '/Users/alice/Notes';
const BOB_FOLDER = '/Users/bob/Notes';

function folderState(folder: string): CloudFolderState {
  return {
    projectUrl: BRAIN,
    folder,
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
    updatedAt: 0,
  };
}

function rig() {
  let stored: CloudAssetDrops = {};
  const relay = createAssetStatusRelay({ windows: () => [], brainOf: () => BRAIN });
  const drops = createAssetDropRegistry({
    load: () => stored,
    save: (next) => {
      stored = next;
    },
    tracked: relay.tracked,
  });
  const follow = followFolderState({ relay, drops });
  return { relay, drops, follow };
}

function aliceUploadPending(r: ReturnType<typeof rig>): void {
  r.follow({ projectUrl: BRAIN, state: folderState(ALICE_FOLDER) });
  r.drops.written({
    projectUrl: BRAIN,
    relPath: 'notes/shot.png',
    sha256: 'a'.repeat(64),
    deduped: false,
    root: { kind: 'folder', folder: ALICE_FOLDER },
  });
  r.relay.observe(
    BRAIN,
    {
      kind: 'upload-status',
      relPath: 'notes/shot.png',
      status: { kind: 'waiting-for-connection' },
    },
    'folder',
  );
}

describe('a brain whose folder changes hands between accounts', () => {
  test("the second account's first seed carries none of the first account's files, and the first account's kept upload stays removable", () => {
    const r = rig();
    aliceUploadPending(r);
    expect(r.relay.seed(BRAIN).map((entry) => entry.relPath)).toEqual(['notes/shot.png']);

    r.follow({ projectUrl: BRAIN, state: folderState(BOB_FOLDER) });

    expect(r.relay.seed(BRAIN)).toEqual([]);
    expect(r.drops.dropAt(BRAIN, 'notes/shot.png')?.sha256).toBe('a'.repeat(64));
    expect(
      r.drops.pendingAt(BRAIN, [{ kind: 'folder', folder: ALICE_FOLDER }]).map((p) => p.relPath),
    ).toEqual(['notes/shot.png']);
  });

  test('a later snapshot of the same folder keeps its file statuses', () => {
    const r = rig();
    aliceUploadPending(r);

    r.follow({ projectUrl: BRAIN, state: folderState(ALICE_FOLDER) });

    expect(r.relay.seed(BRAIN).map((entry) => entry.relPath)).toEqual(['notes/shot.png']);
  });

  test('an unbound brain loses its folder statuses and its folder drops', () => {
    const r = rig();
    aliceUploadPending(r);

    r.follow({ projectUrl: BRAIN, state: null });

    expect(r.relay.seed(BRAIN)).toEqual([]);
    expect(r.drops.dropAt(BRAIN, 'notes/shot.png')).toBeNull();
  });

  test("a reconnect that finds the brain in the second account's folder drops the first account's file statuses and keeps its upload removable", async () => {
    const r = rig();
    let deliver: (event: FolderRelayEvent) => void = () => {};
    const remote = createRemoteFolderBindingManager({
      request: (kind) =>
        kind === 'folder-states'
          ? Promise.resolve([{ projectUrl: BRAIN, state: folderState(BOB_FOLDER) }])
          : Promise.reject(new Error('no relayed call is expected')),
      roots: {
        loadBindings: () => [],
        currentPrincipal: () => 'principal-bob',
        stagingRoots: {
          locate: (brainUrl, account) => ({
            projectUrl: brainUrl,
            account,
            root: '/tmp/staging',
            folder: '/tmp/staging/files',
          }),
          record: () => undefined,
          recorded: () => false,
          forget: () => undefined,
          list: () => [],
        },
        realpath: (folder) => folder,
        logger: { error: () => undefined },
      },
      subscribe: (listener) => {
        deliver = listener;
        return () => undefined;
      },
    });
    onTestFinished(() => remote.dispose());
    remote.onState(r.follow);
    remote.onDaemonEvent((brainUrl, event, root) => r.relay.observe(brainUrl, event, root));
    deliver({ kind: 'state', projectUrl: BRAIN, state: folderState(ALICE_FOLDER) });
    r.drops.written({
      projectUrl: BRAIN,
      relPath: 'notes/shot.png',
      sha256: 'a'.repeat(64),
      deduped: false,
      root: { kind: 'folder', folder: ALICE_FOLDER },
    });
    deliver({
      kind: 'daemon',
      projectUrl: BRAIN,
      event: {
        kind: 'upload-status',
        relPath: 'notes/shot.png',
        status: { kind: 'waiting-for-connection' },
      },
      root: 'folder',
    });
    expect(r.relay.seed(BRAIN).map((entry) => entry.relPath)).toEqual(['notes/shot.png']);

    await remote.refresh();

    expect(r.relay.seed(BRAIN)).toEqual([]);
    expect(r.drops.dropAt(BRAIN, 'notes/shot.png')?.sha256).toBe('a'.repeat(64));
  });
});

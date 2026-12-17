import type { CloudAssetStatusEvent } from '@inkeep/openknowledge-core/desktop-bridge';
import type { DaemonEvent } from '@inkeep/openknowledge-daemon';
import { describe, expect, test } from 'vitest';
import { offlineRenameEvent } from '../../../../../test-support/offline-rename.test-helper.ts';
import { type AssetStatusRelayDeps, createAssetStatusRelay } from './asset-status-relay.ts';

const BRAIN_A = 'https://cloud.example/projects/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BRAIN_B = 'https://cloud.example/projects/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const WINDOW_A = 11;
const SECOND_WINDOW_A = 12;
const WINDOW_B = 21;
const LOCAL_WINDOW = 31;

const BRAIN_OF_WINDOW: ReadonlyMap<number, string> = new Map([
  [WINDOW_A, BRAIN_A],
  [SECOND_WINDOW_A, BRAIN_A],
  [WINDOW_B, BRAIN_B],
]);

function rig(overrides: Partial<AssetStatusRelayDeps> = {}) {
  const received = new Map<number, CloudAssetStatusEvent[]>();
  const open = [WINDOW_A, WINDOW_B, LOCAL_WINDOW];
  const windows = () =>
    open.map((id) => ({
      id,
      send: (event: CloudAssetStatusEvent) => {
        received.set(id, [...(received.get(id) ?? []), event]);
      },
    }));
  const relay = createAssetStatusRelay({
    windows,
    brainOf: (id) => BRAIN_OF_WINDOW.get(id) ?? null,
    ...overrides,
  });
  return {
    relay,
    open,
    receivedBy: (id: number) => received.get(id) ?? [],
  };
}

const waiting = (relPath: string): DaemonEvent => ({
  kind: 'upload-status',
  relPath,
  status: { kind: 'waiting-for-connection' },
});

describe('daemon file events reach only their own brain windows', () => {
  test("brain A's file status reaches A's window and never B's window or a local window", () => {
    const { relay, receivedBy } = rig();

    relay.observe(BRAIN_A, waiting('notes/shot.png'));

    expect(receivedBy(WINDOW_A)).toEqual([
      { kind: 'status', relPath: 'notes/shot.png', status: { kind: 'waiting-for-connection' } },
    ]);
    expect(receivedBy(WINDOW_B)).toEqual([]);
    expect(receivedBy(LOCAL_WINDOW)).toEqual([]);
  });

  test('every open window of the brain receives the event', () => {
    const { relay, open, receivedBy } = rig();
    open.push(SECOND_WINDOW_A);

    relay.observe(BRAIN_A, waiting('shot.png'));

    expect(receivedBy(WINDOW_A)).toHaveLength(1);
    expect(receivedBy(SECOND_WINDOW_A)).toEqual(receivedBy(WINDOW_A));
  });

  test('each daemon upload event kind is forwarded in its window shape', () => {
    const { relay, receivedBy } = rig();
    const events: DaemonEvent[] = [
      { kind: 'upload-status', relPath: 'a.png', status: { kind: 'settling' } },
      { kind: 'upload-status', relPath: 'a.png', status: { kind: 'retrying' } },
      {
        kind: 'upload-status',
        relPath: 'a.png',
        status: { kind: 'leg-paused', cause: 'storage-full' },
      },
      {
        kind: 'upload-status',
        relPath: 'b.png',
        status: { kind: 'held', reason: 'cloud-removed-by-member' },
      },
      {
        kind: 'upload-status',
        relPath: 'c.png',
        status: { kind: 'held', reason: 'cloud-rejected', cloudCopyKept: true },
      },
      {
        kind: 'upload-created',
        relPath: 'a.png',
        reservedPath: 'a-1.png',
        uploadId: 'up-1',
        deduped: false,
      },
      { kind: 'upload-settled', relPath: 'a.png', finalPath: 'a-1.png' },
      { kind: 'upload-status', relPath: 'b.png', status: { kind: 'gone' } },
    ];

    for (const event of events) relay.observe(BRAIN_A, event);

    expect(receivedBy(WINDOW_A)).toEqual([
      { kind: 'status', relPath: 'a.png', status: { kind: 'settling' } },
      { kind: 'status', relPath: 'a.png', status: { kind: 'retrying' } },
      { kind: 'status', relPath: 'a.png', status: { kind: 'leg-paused', cause: 'storage-full' } },
      {
        kind: 'status',
        relPath: 'b.png',
        status: { kind: 'held', reason: 'cloud-removed-by-member' },
      },
      {
        kind: 'status',
        relPath: 'c.png',
        status: { kind: 'held', reason: 'cloud-rejected', cloudCopyKept: true },
      },
      {
        kind: 'created',
        relPath: 'a.png',
        reservedPath: 'a-1.png',
        uploadId: 'up-1',
        deduped: false,
      },
      { kind: 'settled', relPath: 'a.png', finalPath: 'a-1.png' },
      { kind: 'removed', relPath: 'b.png' },
    ]);
  });

  test('daemon events about documents, renames and reachability are not forwarded', () => {
    const { relay, receivedBy } = rig();

    relay.observe(BRAIN_A, { kind: 'created', documentPath: 'page', relPath: 'page.md' });
    relay.observe(BRAIN_A, { kind: 'renamed', from: 'a.png', to: 'b.png', direction: 'remote' });
    relay.observe(BRAIN_A, { kind: 'reachability', reachable: false, detail: null });
    relay.observe(BRAIN_A, waiting('c.png'));

    expect(receivedBy(WINDOW_A)).toEqual([
      { kind: 'status', relPath: 'c.png', status: { kind: 'waiting-for-connection' } },
    ]);
  });
});

describe('the status seed for a reopened or reloaded window', () => {
  test('a pending rename identifies its cloud source in both the live window and the seed', () => {
    const { relay, receivedBy } = rig();
    relay.observe(BRAIN_A, offlineRenameEvent, 'folder');
    const expected = [
      {
        kind: 'status',
        root: 'folder',
        relPath: offlineRenameEvent.relPath,
        status: offlineRenameEvent.status,
      },
    ];
    expect(receivedBy(WINDOW_A)).toEqual(expected);
    expect(relay.seed(BRAIN_A)).toEqual(expected);
  });

  test("answers only the asked brain's files, and nothing for a window with no brain", () => {
    const { relay } = rig();
    relay.observe(BRAIN_A, waiting('a.png'));
    relay.observe(BRAIN_B, waiting('b.png'));

    expect(relay.seed(BRAIN_A)).toEqual([
      { kind: 'status', relPath: 'a.png', status: { kind: 'waiting-for-connection' } },
    ]);
    expect(relay.seed(BRAIN_B)).toEqual([
      { kind: 'status', relPath: 'b.png', status: { kind: 'waiting-for-connection' } },
    ]);
    expect(relay.seed(null)).toEqual([]);
  });

  test('keeps the latest state per file, ordered by path', () => {
    const { relay } = rig();
    relay.observe(BRAIN_A, waiting('z.png'));
    relay.observe(BRAIN_A, waiting('a.png'));
    relay.observe(BRAIN_A, {
      kind: 'upload-status',
      relPath: 'z.png',
      status: { kind: 'retrying' },
    });
    relay.observe(BRAIN_A, {
      kind: 'upload-created',
      relPath: 'a.png',
      reservedPath: 'pasted-20261005-120000.png',
      uploadId: 'up-1',
      deduped: false,
    });

    expect(relay.seed(BRAIN_A)).toEqual([
      {
        kind: 'created',
        relPath: 'a.png',
        reservedPath: 'pasted-20261005-120000.png',
        uploadId: 'up-1',
        deduped: false,
      },
      { kind: 'status', relPath: 'z.png', status: { kind: 'retrying' } },
    ]);
  });

  test('a file leaves the seed when it settles, leaves the folder, or is deduped at create', () => {
    const { relay } = rig();
    for (const relPath of ['settled.png', 'gone.png', 'deduped.png', 'kept.png']) {
      relay.observe(BRAIN_A, waiting(relPath));
    }

    relay.observe(BRAIN_A, {
      kind: 'upload-settled',
      relPath: 'settled.png',
      finalPath: 'settled.png',
    });
    relay.observe(BRAIN_A, {
      kind: 'upload-status',
      relPath: 'gone.png',
      status: { kind: 'gone' },
    });
    relay.observe(BRAIN_A, {
      kind: 'upload-created',
      relPath: 'deduped.png',
      reservedPath: 'deduped.png',
      uploadId: null,
      deduped: true,
    });

    expect(relay.seed(BRAIN_A).map((entry) => entry.relPath)).toEqual(['kept.png']);
  });

  test('a file removed through the window leaves the seed and every brain window hears it', () => {
    const { relay, receivedBy } = rig();
    relay.observe(BRAIN_A, {
      kind: 'upload-created',
      relPath: 'a.png',
      reservedPath: 'a.png',
      uploadId: 'up-1',
      deduped: false,
    });

    relay.removed(BRAIN_A, 'a.png');

    expect(relay.seed(BRAIN_A)).toEqual([]);
    expect(receivedBy(WINDOW_A).at(-1)).toEqual({ kind: 'removed', relPath: 'a.png' });
    expect(receivedBy(WINDOW_B)).toEqual([]);
  });

  test("forgetting an unbound brain's synced folder clears its folder files, tells its windows, and keeps its staged files and other brains'", () => {
    const { relay, receivedBy } = rig();
    relay.observe(BRAIN_A, waiting('a.png'), 'folder');
    relay.observe(BRAIN_A, waiting('b.png'), 'folder');
    relay.observe(BRAIN_A, waiting('staged.png'), 'staging');
    relay.observe(BRAIN_B, waiting('c.png'), 'folder');

    relay.forget(BRAIN_A, 'folder');

    expect(relay.seed(BRAIN_A)).toEqual([
      {
        kind: 'status',
        relPath: 'staged.png',
        root: 'staging',
        status: { kind: 'waiting-for-connection' },
      },
    ]);
    expect(receivedBy(WINDOW_A).slice(-2)).toEqual([
      { kind: 'removed', relPath: 'a.png' },
      { kind: 'removed', relPath: 'b.png' },
    ]);
    expect(relay.seed(BRAIN_B).map((entry) => entry.relPath)).toEqual(['c.png']);
    expect(receivedBy(WINDOW_B)).toHaveLength(1);
  });

  test('each file status and created upload names the root its daemon uploads from', () => {
    const { relay, receivedBy } = rig();
    relay.observe(BRAIN_A, waiting('staged.png'), 'staging');
    relay.observe(
      BRAIN_A,
      {
        kind: 'upload-created',
        relPath: 'synced.png',
        reservedPath: 'synced.png',
        uploadId: 'up-1',
        deduped: false,
      },
      'folder',
    );

    expect(receivedBy(WINDOW_A)).toEqual([
      {
        kind: 'status',
        relPath: 'staged.png',
        root: 'staging',
        status: { kind: 'waiting-for-connection' },
      },
      {
        kind: 'created',
        relPath: 'synced.png',
        root: 'folder',
        reservedPath: 'synced.png',
        uploadId: 'up-1',
        deduped: false,
      },
    ]);
  });

  test('tracks a file only while the daemon reports it waiting, uploading or held in that brain', () => {
    const { relay } = rig();
    relay.observe(BRAIN_A, waiting('waiting.png'));
    relay.observe(BRAIN_A, {
      kind: 'upload-created',
      relPath: 'uploading.png',
      reservedPath: 'uploading.png',
      uploadId: 'up-1',
      deduped: false,
    });
    relay.observe(BRAIN_A, {
      kind: 'upload-status',
      relPath: 'held.png',
      status: { kind: 'held', reason: 'too-large' },
    });
    relay.observe(BRAIN_A, {
      kind: 'upload-created',
      relPath: 'deduped.png',
      reservedPath: 'deduped.png',
      uploadId: null,
      deduped: true,
    });
    relay.observe(BRAIN_A, waiting('settled.png'));
    relay.observe(BRAIN_A, {
      kind: 'upload-settled',
      relPath: 'settled.png',
      finalPath: 'settled.png',
    });

    expect(
      ['waiting.png', 'uploading.png', 'held.png', 'deduped.png', 'settled.png'].filter((relPath) =>
        relay.tracked(BRAIN_A, relPath),
      ),
    ).toEqual(['waiting.png', 'uploading.png', 'held.png']);
    expect(relay.tracked(BRAIN_B, 'waiting.png')).toBe(false);
  });
});

describe('telling the write-to-link timer that a window got the reserved path', () => {
  const created = (relPath: string): DaemonEvent => ({
    kind: 'upload-created',
    relPath,
    reservedPath: relPath,
    uploadId: 'up-1',
    deduped: false,
  });

  test('reports a created event once a window of the brain received it', () => {
    const delivered: string[] = [];
    const { relay } = rig({
      onCreatedDelivered: (brainUrl, relPath) => delivered.push(`${brainUrl}|${relPath}`),
    });

    relay.observe(BRAIN_A, created('a.png'));
    relay.observe(BRAIN_A, waiting('b.png'));

    expect(delivered).toEqual([`${BRAIN_A}|a.png`]);
  });

  test('reports nothing when no window of the brain is open', () => {
    const delivered: string[] = [];
    const { relay, open } = rig({
      onCreatedDelivered: (brainUrl, relPath) => delivered.push(`${brainUrl}|${relPath}`),
    });
    open.splice(open.indexOf(WINDOW_A), 1);

    relay.observe(BRAIN_A, created('a.png'));

    expect(delivered).toEqual([]);
    expect(relay.seed(BRAIN_A).map((entry) => entry.relPath)).toEqual(['a.png']);
  });
});

describe('the files main still shows, for a restarted daemon to answer for', () => {
  test('lists every file the brain tracks, ordered by path, and none of a file that left or of another brain', () => {
    const { relay } = rig();
    relay.observe(BRAIN_A, waiting('z.png'));
    relay.observe(BRAIN_A, {
      kind: 'upload-status',
      relPath: 'held.png',
      status: { kind: 'held', reason: 'too-large' },
    });
    relay.observe(BRAIN_A, {
      kind: 'upload-created',
      relPath: 'uploading.png',
      reservedPath: 'uploading.png',
      uploadId: 'up-1',
      deduped: false,
    });
    relay.observe(BRAIN_A, waiting('gone.png'));
    relay.observe(BRAIN_A, {
      kind: 'upload-status',
      relPath: 'gone.png',
      status: { kind: 'gone' },
    });
    relay.observe(BRAIN_B, waiting('b.png'));

    expect(relay.trackedPaths(BRAIN_A)).toEqual(['held.png', 'uploading.png', 'z.png']);
    expect(relay.trackedPaths(BRAIN_B)).toEqual(['b.png']);
    expect(relay.trackedPaths('https://cloud.example/projects/none')).toEqual([]);
  });
});

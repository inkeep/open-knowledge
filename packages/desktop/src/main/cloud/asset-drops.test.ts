import { beforeEach, describe, expect, test } from 'vitest';
import type { CloudAssetDrops } from '../state-store.ts';
import {
  ASSET_DROPS_KEPT_PER_BRAIN,
  type AssetDropRegistry,
  assetRemoveGate,
  createAssetDropRegistry,
} from './asset-drops.ts';
import { createAssetStatusRelay } from './asset-status-relay.ts';

const BRAIN = 'https://cloud.example/projects/11111111-1111-4111-8111-111111111111';
const OTHER_BRAIN = 'https://cloud.example/projects/22222222-2222-4222-8222-222222222222';
const DIGEST = 'a'.repeat(64);
const OTHER_DIGEST = 'b'.repeat(64);
const BOUND = '/Users/me/Notes';

function written(relPath: string, overrides: { projectUrl?: string; sha256?: string } = {}) {
  return {
    projectUrl: overrides.projectUrl ?? BRAIN,
    relPath,
    sha256: overrides.sha256 ?? DIGEST,
    deduped: false,
    root: { kind: 'folder', folder: BOUND } as const,
  };
}

describe('createAssetDropRegistry', () => {
  let stored: CloudAssetDrops;
  let clock: number;
  let drops: AssetDropRegistry;

  function registry(): AssetDropRegistry {
    return createAssetDropRegistry({
      load: () => stored,
      save: (next) => {
        stored = next;
      },
      now: () => clock,
      tracked: () => false,
    });
  }

  beforeEach(() => {
    stored = {};
    clock = 1_000;
    drops = registry();
  });

  test('a file the app wrote is remembered across a relaunch', () => {
    drops.written(written('notes/shot.png'));

    expect(registry().dropAt(BRAIN, 'notes/shot.png')).toEqual({
      sha256: DIGEST,
      writtenMs: 1_000,
      folder: BOUND,
      root: 'folder',
    });
    expect(registry().dropAt(OTHER_BRAIN, 'notes/shot.png')).toBeNull();
    expect(registry().dropAt(BRAIN, 'notes/other.png')).toBeNull();
  });

  test('a write that linked bytes already on disk records nothing', () => {
    drops.written({ ...written('notes/shot.png'), deduped: true });

    expect(drops.dropAt(BRAIN, 'notes/shot.png')).toBeNull();
    expect(stored).toEqual({});
  });

  test('a later write at the same name replaces the remembered bytes', () => {
    drops.written(written('notes/shot.png'));
    clock = 2_000;
    drops.written(written('notes/shot.png', { sha256: OTHER_DIGEST }));

    expect(drops.dropAt(BRAIN, 'notes/shot.png')).toEqual({
      sha256: OTHER_DIGEST,
      writtenMs: 2_000,
      folder: BOUND,
      root: 'folder',
    });
  });

  test('a drop is forgotten once it settles, leaves the folder, or the cloud already had it', () => {
    drops.written(written('settled.png'));
    drops.written(written('gone.png'));
    drops.written(written('deduped.png'));
    drops.written(written('uploading.png'));

    drops.observe(BRAIN, { kind: 'upload-settled', relPath: 'settled.png', finalPath: 'x.png' });
    drops.observe(BRAIN, {
      kind: 'upload-status',
      relPath: 'gone.png',
      status: { kind: 'gone' },
    });
    drops.observe(BRAIN, {
      kind: 'upload-created',
      relPath: 'deduped.png',
      reservedPath: 'deduped.png',
      uploadId: null,
      deduped: true,
    });
    drops.observe(BRAIN, {
      kind: 'upload-created',
      relPath: 'uploading.png',
      reservedPath: 'uploading-1.png',
      uploadId: 'upload-1',
      deduped: false,
    });
    drops.observe(BRAIN, {
      kind: 'upload-status',
      relPath: 'uploading.png',
      status: { kind: 'held', reason: 'name-refused' },
    });

    expect(Object.keys(stored[BRAIN] ?? {})).toEqual(['uploading.png']);
  });

  test('a kept-both move carries the drop to its sibling name', () => {
    drops.written(written('shot.png'));
    drops.observe(BRAIN, {
      kind: 'notice',
      reason: 'asset-kept-both',
      doc: 'shot.png',
      detail: 'shot.png.sync-conflict-20261005-123456-peer',
    });

    expect(drops.dropAt(BRAIN, 'shot.png')).toBeNull();
    expect(drops.dropAt(BRAIN, 'shot.png.sync-conflict-20261005-123456-peer')).toEqual({
      sha256: DIGEST,
      writtenMs: 1_000,
      folder: BOUND,
      root: 'folder',
    });
  });

  test('other notices and kept-both moves of files the app never wrote change nothing', () => {
    drops.written(written('shot.png'));
    const before = stored;

    drops.observe(BRAIN, {
      kind: 'notice',
      reason: 'asset-rename-target-occupied',
      doc: 'shot.png',
      detail: 'Shot.png',
    });
    drops.observe(BRAIN, {
      kind: 'notice',
      reason: 'asset-kept-both',
      doc: 'finder.png',
      detail: 'finder.png.sync-conflict-20261005-123456-peer',
    });

    expect(stored).toBe(before);
  });

  test('a removed drop is forgotten, and unbinding forgets only that brain’s synced-folder drops, keeping its staged ones', () => {
    const staging = '/Users/me/Library/Application Support/OK/cloud-staging/aaaa/bbbb/files';
    drops.written(written('a.png'));
    drops.written(written('b.png'));
    drops.written({ ...written('staged.png'), root: { kind: 'staging', folder: staging } });
    drops.written(written('a.png', { projectUrl: OTHER_BRAIN }));
    stored = {
      ...stored,
      [BRAIN]: { ...stored[BRAIN], 'legacy.png': { sha256: DIGEST, writtenMs: 500 } },
    };

    drops.removed(BRAIN, 'a.png');
    expect(Object.keys(stored[BRAIN] ?? {})).toEqual(['b.png', 'staged.png', 'legacy.png']);

    drops.forget(BRAIN, 'folder');
    expect(stored).toEqual({
      [BRAIN]: {
        'staged.png': { sha256: DIGEST, writtenMs: 1_000, folder: staging, root: 'staging' },
      },
      [OTHER_BRAIN]: {
        'a.png': { sha256: DIGEST, writtenMs: 1_000, folder: BOUND, root: 'folder' },
      },
    });

    drops.forget(BRAIN, 'staging');
    expect(Object.keys(stored)).toEqual([OTHER_BRAIN]);
  });

  test('the pending drops of an account are the ones written into its roots, and drops recorded before roots were kept count as the synced folder’s', () => {
    const staging = '/Users/me/Library/Application Support/OK/cloud-staging/aaaa/bbbb/files';
    const otherStaging = '/Users/me/Library/Application Support/OK/cloud-staging/cccc/bbbb/files';
    drops.written(written('bound.png'));
    drops.written({ ...written('staged.png'), root: { kind: 'staging', folder: staging } });
    drops.written({ ...written('theirs.png'), root: { kind: 'staging', folder: otherStaging } });
    stored = {
      ...stored,
      [BRAIN]: { ...stored[BRAIN], 'legacy.png': { sha256: DIGEST, writtenMs: 500 } },
    };

    expect(
      [
        ...drops.pendingIn(BRAIN, [
          { kind: 'folder', folder: BOUND },
          { kind: 'staging', folder: staging },
        ]),
      ].sort(),
    ).toEqual(['bound.png', 'legacy.png', 'staged.png']);
    expect(drops.pendingIn(BRAIN, [{ kind: 'staging', folder: staging }])).toEqual(['staged.png']);
    expect(drops.pendingIn(BRAIN, [])).toEqual([]);
    expect(drops.pendingIn(OTHER_BRAIN, [{ kind: 'folder', folder: BOUND }])).toEqual([]);
  });

  test('each pending drop is placed in the one root it was written into, carrying whatever that root is labelled with, and a drop recorded before roots were kept goes to the first synced folder only', () => {
    const staging = '/Users/me/Library/Application Support/OK/cloud-staging/aaaa/bbbb/files';
    const shared = '/Users/me/Documents/Shared';
    drops.written(written('bound.png'));
    drops.written({ ...written('staged.png'), root: { kind: 'staging', folder: staging } });
    drops.written({ ...written('elsewhere.png'), root: { kind: 'folder', folder: '/nowhere' } });
    stored = {
      ...stored,
      [BRAIN]: { ...stored[BRAIN], 'legacy.png': { sha256: DIGEST, writtenMs: 500 } },
    };
    const roots = [
      { kind: 'staging', folder: staging, account: 'aaaa' },
      { kind: 'folder', folder: shared, account: null },
      { kind: 'folder', folder: BOUND, account: 'cccc' },
    ] as const;

    expect(
      drops
        .pendingAt(BRAIN, roots)
        .map(({ relPath, root }) => [relPath, root.account])
        .sort(),
    ).toEqual([
      ['bound.png', 'cccc'],
      ['legacy.png', null],
      ['staged.png', 'aaaa'],
    ]);
  });

  test('only the newest drops of a brain are kept', () => {
    for (let index = 0; index <= ASSET_DROPS_KEPT_PER_BRAIN; index += 1) {
      clock = 10_000 - index;
      drops.written(written(`drop-${index}.png`));
    }

    const kept = Object.keys(stored[BRAIN] ?? {});
    expect(kept).toHaveLength(ASSET_DROPS_KEPT_PER_BRAIN);
    expect(kept).not.toContain(`drop-${ASSET_DROPS_KEPT_PER_BRAIN}.png`);
    expect(kept).toContain('drop-0.png');
  });

  test('a drop the daemon still reports as pending stays removable however many newer drops follow it', () => {
    const relay = createAssetStatusRelay({ windows: () => [], brainOf: () => null });
    drops = createAssetDropRegistry({
      load: () => stored,
      save: (next) => {
        stored = next;
      },
      now: () => clock,
      tracked: relay.tracked,
    });
    const gate = assetRemoveGate({ relay, drops });
    drops.written(written('offline/first.png'));
    relay.observe(BRAIN, {
      kind: 'upload-status',
      relPath: 'offline/first.png',
      status: { kind: 'waiting-for-connection' },
    });

    for (let index = 0; index <= ASSET_DROPS_KEPT_PER_BRAIN; index += 1) {
      clock += 1;
      drops.written(written(`settled-unseen-${index}.png`));
    }

    expect(gate(BRAIN, 'offline/first.png')).toEqual({ kind: 'drop', sha256: DIGEST });
    const kept = Object.keys(stored[BRAIN] ?? {});
    expect(kept).toHaveLength(ASSET_DROPS_KEPT_PER_BRAIN + 1);
    expect(kept).not.toContain('settled-unseen-0.png');
    expect(kept).toContain(`settled-unseen-${ASSET_DROPS_KEPT_PER_BRAIN}.png`);
  });
});

describe('assetRemoveGate', () => {
  test('a remembered drop the daemon still reports is removable with its remembered bytes', () => {
    let stored: CloudAssetDrops = {};
    const relay = createAssetStatusRelay({ windows: () => [], brainOf: () => null });
    const drops = createAssetDropRegistry({
      load: () => stored,
      save: (next) => {
        stored = next;
      },
      tracked: relay.tracked,
    });
    const gate = assetRemoveGate({ relay, drops });
    drops.written(written('shot.png'));

    expect(gate(BRAIN, 'shot.png')).toEqual({ kind: 'refused', reason: 'not-pending' });

    relay.observe(BRAIN, {
      kind: 'upload-status',
      relPath: 'shot.png',
      status: { kind: 'retrying' },
    });
    relay.observe(BRAIN, {
      kind: 'upload-status',
      relPath: 'finder.png',
      status: { kind: 'retrying' },
    });

    expect(gate(BRAIN, 'shot.png')).toEqual({ kind: 'drop', sha256: DIGEST });
    expect(gate(BRAIN, 'finder.png')).toEqual({ kind: 'refused', reason: 'not-a-drop' });
    expect(gate(OTHER_BRAIN, 'shot.png')).toEqual({ kind: 'refused', reason: 'not-pending' });
  });
});

import { beforeEach, describe, expect, test } from 'vitest';
import type { UploadNowHandoff } from '../index.ts';
import {
  ASSET_HANDOFFS_KEPT_PER_BRAIN,
  type AssetHandoffRecords,
  createAssetHandoffQueue,
  parseAssetHandoffs,
} from './asset-handoffs.ts';
import type { AssetHandoffQueue } from './folder-bindings.ts';

const BRAIN = 'https://cloud.example/projects/11111111-1111-4111-8111-111111111111';
const OTHER_BRAIN = 'https://cloud.example/projects/22222222-2222-4222-8222-222222222222';
const STAGED = { kind: 'staging', folder: '/userData/cloud-staging/aaaa/bbbb/files' } as const;
const OTHER_ACCOUNT = {
  kind: 'staging',
  folder: '/userData/cloud-staging/cccc/bbbb/files',
} as const;
const SYNCED = { kind: 'folder', folder: '/Users/me/Notes' } as const;

const DROP: UploadNowHandoff = {
  relPath: 'notes/shot.png',
  sha256: 'a'.repeat(64),
  size: 2048,
  mtimeMs: 1_700_000_000_000,
  inode: '77',
  pagePath: 'notes',
  pageId: 'doc-1',
};

describe('createAssetHandoffQueue', () => {
  let stored: AssetHandoffRecords;
  let clock: number;
  let queue: AssetHandoffQueue;

  function relaunch(): AssetHandoffQueue {
    return createAssetHandoffQueue({
      load: () => stored,
      save: (next) => {
        stored = next;
      },
      now: () => clock,
      logger: { warn: () => undefined },
    });
  }

  beforeEach(() => {
    stored = {};
    clock = 1_000;
    queue = relaunch();
  });

  test('a held hand-off is waiting for its own root after a relaunch, page id included, and for no other root', () => {
    queue.hold(BRAIN, STAGED, DROP);

    expect(relaunch().pending(BRAIN, STAGED)).toEqual([DROP]);
    expect(relaunch().pending(BRAIN, OTHER_ACCOUNT)).toEqual([]);
    expect(relaunch().pending(BRAIN, SYNCED)).toEqual([]);
    expect(relaunch().pending(OTHER_BRAIN, STAGED)).toEqual([]);
  });

  test('a hand-off an earlier build saved under the /projects/ address is waiting under the /brains/ address', () => {
    queue.hold(BRAIN, STAGED, DROP);
    const { pagePath, ...file } = DROP;
    const savedByEarlierBuild = {
      [BRAIN]: [
        { ...file, pageDocName: pagePath, root: STAGED.kind, folder: STAGED.folder, heldMs: clock },
      ],
    };
    expect(JSON.parse(JSON.stringify(stored))).toEqual(savedByEarlierBuild);
    stored = parseAssetHandoffs(savedByEarlierBuild);
    const brainAddress = BRAIN.replace('/projects/', '/brains/');

    expect(relaunch().pending(brainAddress, STAGED)).toEqual([DROP]);
    expect(Object.keys(stored)).toEqual([brainAddress]);
  });

  test('a hand-off without a page id comes back without one', () => {
    const { pageId: _dropped, ...unlinked } = { ...DROP, pagePath: null };

    queue.hold(BRAIN, SYNCED, unlinked);

    expect(relaunch().pending(BRAIN, SYNCED)).toEqual([unlinked]);
    expect(Object.hasOwn(relaunch().pending(BRAIN, SYNCED)[0] ?? {}, 'pageId')).toBe(false);
  });

  test('holding the same file for the same page again replaces the waiting hand-off in place', () => {
    const other: UploadNowHandoff = { ...DROP, relPath: 'notes/other.png' };
    const redropped: UploadNowHandoff = { ...DROP, sha256: 'b'.repeat(64), inode: '78' };
    const otherPage: UploadNowHandoff = { ...DROP, pagePath: 'elsewhere' };

    queue.hold(BRAIN, STAGED, DROP);
    queue.hold(BRAIN, STAGED, other);
    queue.hold(BRAIN, STAGED, redropped);
    queue.hold(BRAIN, STAGED, otherPage);

    expect(queue.pending(BRAIN, STAGED)).toEqual([redropped, other, otherPage]);
  });

  test('an acknowledged hand-off leaves the queue, but a newer one for the same file stays', () => {
    const redropped: UploadNowHandoff = { ...DROP, sha256: 'b'.repeat(64), inode: '78' };
    queue.hold(BRAIN, STAGED, DROP);
    queue.hold(BRAIN, SYNCED, DROP);

    queue.hold(BRAIN, STAGED, redropped);
    queue.delivered(BRAIN, STAGED, DROP);
    expect(queue.pending(BRAIN, STAGED)).toEqual([redropped]);

    queue.delivered(BRAIN, STAGED, redropped);
    expect(queue.pending(BRAIN, STAGED)).toEqual([]);
    expect(queue.pending(BRAIN, SYNCED)).toEqual([DROP]);
  });

  test('the last hand-off of a brain leaves nothing stored for it', () => {
    queue.hold(BRAIN, STAGED, DROP);
    queue.hold(OTHER_BRAIN, STAGED, DROP);

    queue.delivered(BRAIN, STAGED, DROP);

    expect(Object.keys(stored)).toEqual([OTHER_BRAIN]);
  });

  test('dropping a file removes its hand-offs for every page in that root only', () => {
    queue.hold(BRAIN, STAGED, DROP);
    queue.hold(BRAIN, STAGED, { ...DROP, pagePath: 'elsewhere' });
    queue.hold(BRAIN, STAGED, { ...DROP, relPath: 'notes/kept.png' });
    queue.hold(BRAIN, OTHER_ACCOUNT, DROP);

    queue.dropFile(BRAIN, STAGED, DROP.relPath);

    expect(queue.pending(BRAIN, STAGED)).toEqual([{ ...DROP, relPath: 'notes/kept.png' }]);
    expect(queue.pending(BRAIN, OTHER_ACCOUNT)).toEqual([DROP]);
  });

  test('dropping a root removes every hand-off written into it and nothing else', () => {
    queue.hold(BRAIN, SYNCED, DROP);
    queue.hold(BRAIN, SYNCED, { ...DROP, relPath: 'notes/second.png' });
    queue.hold(BRAIN, STAGED, DROP);

    queue.dropRoot(BRAIN, SYNCED);

    expect(queue.pending(BRAIN, SYNCED)).toEqual([]);
    expect(queue.pending(BRAIN, STAGED)).toEqual([DROP]);
  });

  test('a brain keeps only its newest hand-offs once it holds more than the cap', () => {
    for (let index = 0; index <= ASSET_HANDOFFS_KEPT_PER_BRAIN; index += 1) {
      clock = 1_000 + index;
      queue.hold(BRAIN, STAGED, { ...DROP, relPath: `drop-${index}.png` });
    }

    const kept = queue.pending(BRAIN, STAGED).map((handoff) => handoff.relPath);
    expect(kept).toHaveLength(ASSET_HANDOFFS_KEPT_PER_BRAIN);
    expect(kept[0]).toBe('drop-1.png');
    expect(kept.at(-1)).toBe(`drop-${ASSET_HANDOFFS_KEPT_PER_BRAIN}.png`);
  });

  test('a hand-off dropped past the cap before the daemon took it is reported, once per drop, with its brain', () => {
    const warnings: Record<string, unknown>[] = [];
    const reporting = createAssetHandoffQueue({
      load: () => stored,
      save: (next) => {
        stored = next;
      },
      now: () => clock,
      logger: { warn: (obj) => warnings.push(obj) },
    });
    for (let index = 0; index < ASSET_HANDOFFS_KEPT_PER_BRAIN; index += 1) {
      clock = 1_000 + index;
      reporting.hold(BRAIN, STAGED, { ...DROP, relPath: `drop-${index}.png` });
    }
    expect(warnings).toEqual([]);

    clock += 1;
    reporting.hold(BRAIN, STAGED, { ...DROP, relPath: 'one-too-many.png' });

    expect(warnings).toEqual([{ projectUrl: BRAIN, evicted: 1 }]);
  });
});

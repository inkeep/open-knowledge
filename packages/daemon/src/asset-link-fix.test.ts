import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import type { AssetHttp } from './asset-http.ts';
import { AssetLinkFixer } from './asset-link-fix.ts';
import {
  type AssetId,
  PATH_ADMITTED,
  PATH_EXCLUDED,
  type PathAdmission,
  pathFold,
  type RelPath,
  sha256Bytes,
} from './asset-model.ts';
import { CustodyStore } from './custody-store.ts';

const WS = 'excluded-links';
const PATH = 'private.png' as RelPath;
const FOLD = pathFold(PATH);
const SHA = sha256Bytes(new Uint8Array([1, 2, 3]));

function createRig(assetAdmission: (path: RelPath) => PathAdmission = () => PATH_ADMITTED) {
  vi.useFakeTimers();
  const folder = mkdtempSync(join(tmpdir(), 'ok-excluded-links-'));
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const store = CustodyStore.open(join(folder, 'custody.db'), { logger });
  const http = {
    rewriteAssetLinks: vi
      .fn<AssetHttp['rewriteAssetLinks']>()
      .mockResolvedValue({ kind: 'transient' }),
    removeAssetLinks: vi
      .fn<AssetHttp['removeAssetLinks']>()
      .mockResolvedValue({ kind: 'transient' }),
    pageNames: vi.fn<AssetHttp['pageNames']>(),
  };
  const clock = { nowMs: 0 };
  const fixer = new AssetLinkFixer({
    workspaceId: WS,
    custody: store.assets,
    http,
    schedule: (fn) => fn(),
    now: () => clock.nowMs,
    ladder: [10_000],
    random: () => 0.5,
    logger,
    mode: 'upload-only',
    assetAdmission,
    isAssetBusy: () => false,
  });
  onTestFinished(async () => {
    await fixer.stop();
    store.close();
    rmSync(folder, { recursive: true, force: true });
    vi.useRealTimers();
  });
  const record = (documentPath: string, relPath = PATH) =>
    store.assets.recordLink(WS, { relPath, documentPath, sha256: SHA, createdMs: 0 });
  return { custody: store.assets, fixer, http, logger, record, clock };
}

test.each(['before-rewrite', 'after-rewrite'] as const)(
  'saved drop settlement %s retires its completed link using the followed file identity',
  async (order) => {
    const rig = createRig();
    const hints = { ino: '17', size: 4, mtimeMs: 23 };
    const savedSha = sha256Bytes(new Uint8Array([4, 5, 6, 7]));
    const reserved = 'reserved.png' as RelPath;
    const link = rig.custody.recordLink(WS, {
      relPath: PATH,
      documentPath: 'notes',
      sha256: SHA,
      createdMs: 0,
      localHints: hints,
    });
    rig.fixer.retarget([link], reserved, 'naming', { fold: FOLD, sha256: savedSha });
    rig.http.rewriteAssetLinks.mockResolvedValue({
      kind: 'answered',
      rewritten: ['notes'],
      skipped: [],
    });
    const settle = () => {
      rig.custody.settle(WS, {
        assetId: 'saved-drop' as AssetId,
        relPath: PATH,
        sha256: savedSha,
        byteLength: hints.size,
        hints,
      });
      rig.fixer.settled([FOLD, pathFold(reserved)], reserved, { fold: FOLD, sha256: savedSha });
    };
    if (order === 'before-rewrite') settle();
    await rig.fixer.flushRemovals();
    if (order === 'after-rewrite') settle();
    expect(rig.http.rewriteAssetLinks).toHaveBeenCalledTimes(1);
    expect(rig.custody.linksOf(WS, FOLD)).toEqual([]);
    expect(rig.custody.linksOf(WS, pathFold(reserved))).toEqual([]);
  },
);

test.each(['missing', 'different'] as const)(
  'a %s followed-file identity cannot retire a link merely because another hash settled',
  async (identity) => {
    const rig = createRig();
    const hints = { ino: '17', size: 4, mtimeMs: 23 };
    const reserved = 'reserved.png' as RelPath;
    rig.custody.recordLink(WS, {
      relPath: PATH,
      documentPath: 'notes',
      sha256: SHA,
      createdMs: 0,
      ...(identity === 'different' ? { localHints: { ...hints, ino: '18' } } : {}),
    });
    rig.custody.planLinkFix(WS, FOLD, 'notes', { to: reserved, trigger: 'naming' });
    rig.custody.settle(WS, {
      assetId: 'unrelated-drop' as AssetId,
      relPath: PATH,
      sha256: sha256Bytes(new Uint8Array([4, 5, 6, 7])),
      byteLength: hints.size,
      hints,
    });
    rig.http.rewriteAssetLinks.mockResolvedValue({
      kind: 'answered',
      rewritten: ['notes'],
      skipped: [],
    });
    await rig.fixer.flushRemovals();
    expect(rig.custody.linksOf(WS, FOLD)).toHaveLength(1);
    expect(rig.custody.linksOf(WS, pathFold(reserved))).toHaveLength(1);
  },
);

function plannedFix(rig: ReturnType<typeof createRig>) {
  const reserved = 'reserved.png' as RelPath;
  const link = rig.custody.recordLink(WS, {
    relPath: PATH,
    documentPath: 'notes',
    sha256: SHA,
    createdMs: 0,
    pageId: 'page-notes',
  });
  rig.fixer.retarget([link], reserved, 'naming', { fold: FOLD, sha256: SHA });
  return { reserved, link };
}

test('a rewrite acknowledged for one source path keeps the repair of another source in the same page', async () => {
  const rig = createRig();
  const { reserved } = plannedFix(rig);
  const other = rig.custody.recordLink(WS, {
    relPath: 'other.png' as RelPath,
    documentPath: 'notes',
    sha256: SHA,
    createdMs: 0,
    pageId: 'page-notes',
  });
  rig.custody.relocateLinks(WS, [other], PATH);
  const relocated = rig.custody.linkAt(WS, other.relPathFold, 'notes');
  if (relocated === null) throw new Error('the second source link is missing');
  rig.fixer.retarget([relocated], reserved, 'naming', { fold: other.relPathFold, sha256: SHA });
  rig.custody.settle(WS, {
    assetId: 'reserved-drop' as AssetId,
    relPath: reserved,
    sha256: SHA,
    byteLength: 3,
    hints: { ino: '31', size: 3, mtimeMs: 1 },
  });
  rig.http.rewriteAssetLinks
    .mockResolvedValueOnce({ kind: 'answered', rewritten: ['notes'], skipped: [] })
    .mockResolvedValue({ kind: 'transient' });
  rig.fixer.pump();
  await vi.waitFor(() => expect(rig.http.rewriteAssetLinks).toHaveBeenCalledTimes(2));
  const pending = [FOLD, other.relPathFold].filter(
    (fold) => rig.custody.linkAt(WS, fold, 'notes')?.fix?.to === reserved,
  );
  expect(pending).toHaveLength(1);
});

test('an already_linked skip fixes the link instead of retrying it', async () => {
  const rig = createRig();
  const { reserved } = plannedFix(rig);
  rig.http.rewriteAssetLinks.mockResolvedValue({
    kind: 'answered',
    rewritten: [],
    skipped: [{ path: 'notes', reason: 'already_linked' }],
  });

  await rig.fixer.flushRemovals();

  expect(rig.custody.linkAt(WS, FOLD, 'notes')).toBeNull();
  expect(rig.custody.linkAt(WS, pathFold(reserved), 'notes')).toMatchObject({ fix: null });
});

test('a not_found skip looks the page up and retires a page that is gone', async () => {
  const rig = createRig();
  plannedFix(rig);
  rig.http.rewriteAssetLinks.mockResolvedValue({
    kind: 'answered',
    rewritten: [],
    skipped: [{ path: 'notes', reason: 'not_found' }],
  });
  rig.http.pageNames.mockResolvedValue({ kind: 'listed', names: new Map(), complete: true });

  await rig.fixer.flushRemovals();

  expect(rig.http.pageNames).toHaveBeenCalledTimes(1);
  expect(rig.custody.linksOf(WS, FOLD)).toEqual([]);
});

test('a not_linked skip records the page as not linking the drop', async () => {
  const rig = createRig();
  plannedFix(rig);
  rig.http.rewriteAssetLinks.mockResolvedValue({
    kind: 'answered',
    rewritten: [],
    skipped: [{ path: 'notes', reason: 'not_linked' }],
  });

  await rig.fixer.flushRemovals();

  expect(rig.custody.linkAt(WS, FOLD, 'notes')).toMatchObject({ notLinkedSinceMs: 0 });
});

test('a refused link edit that names a retry time is tried again after it, spread above it by up to 40%', async () => {
  const rig = createRig();
  plannedFix(rig);
  rig.http.rewriteAssetLinks.mockResolvedValue({ kind: 'transient', retryAfterMs: 60_000 });

  await rig.fixer.flushRemovals();
  expect(rig.http.rewriteAssetLinks).toHaveBeenCalledTimes(1);

  rig.clock.nowMs = 60_000;
  await rig.fixer.flushRemovals();
  expect(rig.http.rewriteAssetLinks).toHaveBeenCalledTimes(1);

  rig.clock.nowMs = 84_000;
  await rig.fixer.flushRemovals();
  expect(rig.http.rewriteAssetLinks).toHaveBeenCalledTimes(2);
});

test('a document lease that ends while the server asks for a wait does not send the link edit before that wait', async () => {
  const rig = createRig();
  plannedFix(rig);
  rig.http.rewriteAssetLinks.mockResolvedValue({ kind: 'transient', retryAfterMs: 60_000 });
  await rig.fixer.flushRemovals();
  expect(rig.http.rewriteAssetLinks).toHaveBeenCalledTimes(1);

  rig.clock.nowMs = 1_000;
  rig.fixer.lease(FOLD, 'notes');
  rig.fixer.release(FOLD, 'notes');
  await rig.fixer.flushRemovals();
  expect(rig.http.rewriteAssetLinks).toHaveBeenCalledTimes(1);

  rig.clock.nowMs = 60_000;
  await rig.fixer.flushRemovals();
  expect(rig.http.rewriteAssetLinks).toHaveBeenCalledTimes(2);
});

test('a skip whose reason this daemon does not know still retries the fix', async () => {
  const rig = createRig();
  const { reserved } = plannedFix(rig);
  rig.http.rewriteAssetLinks.mockResolvedValue({
    kind: 'answered',
    rewritten: [],
    skipped: [{ path: 'notes', reason: 'a-reason-from-a-later-release' }],
  });

  await rig.fixer.flushRemovals();

  expect(rig.http.rewriteAssetLinks).toHaveBeenCalledTimes(1);
  expect(rig.custody.linkAt(WS, FOLD, 'notes')).toMatchObject({
    fix: { to: reserved, trigger: 'naming' },
  });
  expect(rig.custody.linkAt(WS, FOLD, 'notes')?.notLinkedSinceMs).toBeUndefined();

  rig.clock.nowMs = 60_000;
  await rig.fixer.flushRemovals();

  expect(rig.http.rewriteAssetLinks).toHaveBeenCalledTimes(2);
  expect(rig.http.rewriteAssetLinks.mock.calls[1]?.slice(0, 3)).toEqual(
    rig.http.rewriteAssetLinks.mock.calls[0]?.slice(0, 3),
  );
});

test('exclusion forgets idle, fixing and removing links without editing their pages or unrelated links', () => {
  const rig = createRig();
  rig.record('removing');
  rig.custody.markLinksRemoved(WS, FOLD, SHA);
  rig.record('idle');
  rig.record('fixing');
  rig.custody.planLinkFix(WS, FOLD, 'fixing', { to: 'renamed.png' as RelPath, trigger: 'naming' });
  rig.record('unrelated', 'public.png' as RelPath);
  rig.custody.moveLink(WS, FOLD, 'fixing', 'renamed.png' as RelPath, {
    to: 'final.png' as RelPath,
    trigger: 'naming',
  });
  rig.logger.info.mockClear();

  rig.fixer.excluded(FOLD);

  expect(rig.custody.linksOf(WS, FOLD)).toEqual([]);
  expect(rig.custody.linksOf(WS, pathFold('public.png'))).toHaveLength(1);
  expect(rig.http.rewriteAssetLinks).not.toHaveBeenCalled();
  expect(rig.http.removeAssetLinks).not.toHaveBeenCalled();
  expect(rig.logger.info.mock.calls.map(([event]) => event)).toEqual([
    { event: 'asset.link-record.excluded' },
    { event: 'asset.link-record.excluded' },
    { event: 'asset.link-record.excluded' },
  ]);
});

test('exclusion preserves a link from an admitted local path whose cloud path matches the excluded fold', () => {
  const rig = createRig();
  rig.record('private-notes');
  rig.record('public-notes', 'public.png' as RelPath);
  rig.custody.moveLink(WS, pathFold('public.png'), 'public-notes', PATH, null);
  const publicLink = rig.custody.linkAt(WS, FOLD, 'public-notes');

  rig.fixer.excluded(FOLD);

  expect(rig.custody.linkAt(WS, FOLD, 'private-notes')).toBeNull();
  expect(rig.custody.linkAt(WS, FOLD, 'public-notes')).toEqual(publicLink);
  expect(rig.custody.linksOf(WS, pathFold('public.png'))).toEqual([publicLink]);
});

test.each(['fix', 'remove'] as const)(
  'pending %s work pauses for an unavailable spelling check and follows recovered admission without an upload row',
  async (kind) => {
    let admitted: boolean | null = null;
    const rig = createRig(() =>
      admitted === null
        ? { kind: 'unavailable', error: new Error('spelling check unavailable') }
        : admitted
          ? PATH_ADMITTED
          : PATH_EXCLUDED,
    );
    const queue = () => {
      rig.record('notes');
      if (kind === 'fix') {
        rig.custody.planLinkFix(WS, FOLD, 'notes', {
          to: 'renamed.png' as RelPath,
          trigger: 'naming',
        });
      } else {
        rig.custody.markLinksRemoved(WS, FOLD, SHA);
      }
    };
    queue();
    const pending = rig.custody.linksOf(WS, FOLD);
    await rig.fixer.flushRemovals();
    expect(rig.custody.linksOf(WS, FOLD)).toEqual(pending);
    expect(rig.http.rewriteAssetLinks).not.toHaveBeenCalled();
    expect(rig.http.removeAssetLinks).not.toHaveBeenCalled();

    admitted = false;
    await rig.fixer.flushRemovals();
    expect(rig.custody.linksOf(WS, FOLD)).toEqual([]);
    expect(rig.http.rewriteAssetLinks).not.toHaveBeenCalled();
    expect(rig.http.removeAssetLinks).not.toHaveBeenCalled();

    queue();
    admitted = true;
    await rig.fixer.flushRemovals();
    const calls = kind === 'fix' ? rig.http.rewriteAssetLinks : rig.http.removeAssetLinks;
    expect(calls).toHaveBeenCalledTimes(1);
  },
);

test.each(['fix', 'remove'] as const)(
  'exclusion clears a %s retry so a newly registered link with the same key runs immediately',
  async (kind) => {
    const rig = createRig();
    const queue = () => {
      rig.record('notes');
      if (kind === 'fix') {
        rig.custody.planLinkFix(WS, FOLD, 'notes', {
          to: 'renamed.png' as RelPath,
          trigger: 'naming',
        });
      } else {
        rig.custody.markLinksRemoved(WS, FOLD, SHA);
      }
    };
    const calls = kind === 'fix' ? rig.http.rewriteAssetLinks : rig.http.removeAssetLinks;
    queue();
    await rig.fixer.flushRemovals();
    expect(calls).toHaveBeenCalledTimes(1);
    await rig.fixer.flushRemovals();
    expect(calls).toHaveBeenCalledTimes(1);

    rig.fixer.excluded(FOLD);
    expect(rig.custody.linksOf(WS, FOLD)).toEqual([]);
    queue();
    await rig.fixer.flushRemovals();

    expect(calls).toHaveBeenCalledTimes(2);
  },
);

test.each([false, true])(
  'a different file settling at the old name preserves an already planned link fix and retires only an idle stale link (lineage %s)',
  (lineage) => {
    const rig = createRig();
    rig.custody.recordLink(WS, {
      relPath: PATH,
      documentPath: 'planned',
      sha256: SHA,
      createdMs: 0,
      ...(lineage ? { localHints: { ino: '7', size: 3, mtimeMs: 1 } } : {}),
    });
    rig.record('idle');
    rig.custody.planLinkFix(WS, FOLD, 'planned', {
      to: 'retained.png' as RelPath,
      trigger: 'naming',
    });
    const planned = rig.custody.linkAt(WS, FOLD, 'planned');

    rig.fixer.settled([FOLD], PATH, { fold: FOLD, sha256: sha256Bytes(Uint8Array.of(4, 5, 6)) });

    expect(rig.custody.linkAt(WS, FOLD, 'planned')).toEqual(planned);
    expect(rig.custody.linkAt(WS, FOLD, 'idle')).toBeNull();
    expect(rig.http.rewriteAssetLinks).not.toHaveBeenCalled();
  },
);

test('a refused repair preserves a document excluded from the request by another target owner', async () => {
  const rig = createRig();
  const target = 'reserved.png' as RelPath;
  for (const documentPath of ['blocked', 'allowed']) {
    rig.record(documentPath);
    rig.custody.planLinkFix(WS, FOLD, documentPath, { to: target, trigger: 'naming' });
  }
  const otherOwner = rig.custody.recordLink(WS, {
    relPath: target,
    documentPath: 'blocked',
    sha256: sha256Bytes(new Uint8Array([7, 8, 9])),
    pageId: 'another-page',
    createdMs: 0,
  });
  rig.http.rewriteAssetLinks.mockResolvedValue({ kind: 'refused' });
  await rig.fixer.flushRemovals();
  expect(rig.http.rewriteAssetLinks).toHaveBeenCalledExactlyOnceWith(
    PATH,
    target,
    ['allowed'],
    expect.any(AbortSignal),
  );
  expect(rig.custody.linkAt(WS, FOLD, 'blocked')).toMatchObject({
    fix: { to: target, trigger: 'naming' },
  });
  expect(rig.custody.linkAt(WS, pathFold(target), 'blocked')).toEqual(otherOwner);
  expect(rig.custody.linkAt(WS, FOLD, 'allowed')).toBeNull();
});

test('an old acknowledgment preserves a replacement page repair at the same path and byte digest', async () => {
  const rig = createRig();
  const { reserved } = plannedFix(rig);
  const response = Promise.withResolvers<Awaited<ReturnType<AssetHttp['rewriteAssetLinks']>>>();
  rig.http.rewriteAssetLinks.mockReturnValue(response.promise);
  rig.fixer.pump();
  const replacement = rig.custody.recordLink(WS, {
    relPath: PATH,
    documentPath: 'notes',
    sha256: SHA,
    pageId: 'replacement-page',
    createdMs: 1,
  });
  rig.custody.planLinkFix(WS, replacement.relPathFold, replacement.documentPath, {
    to: reserved,
    trigger: 'naming',
  });
  const before = rig.custody.linkAt(WS, FOLD, 'notes');
  rig.http.rewriteAssetLinks.mockResolvedValue({ kind: 'transient' });
  response.resolve({ kind: 'answered', rewritten: ['notes'], skipped: [] });
  await rig.fixer.flushRemovals();
  expect(rig.custody.linkAt(WS, FOLD, 'notes')).toEqual(before);
  await vi.waitFor(() => expect(rig.http.rewriteAssetLinks).toHaveBeenCalledTimes(2));
});

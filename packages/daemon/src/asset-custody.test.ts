import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  type AssetId,
  type AssetSettlement,
  type CloudEtag,
  DEFAULT_CHURN_ATTEMPTS,
  movedInCloud,
  type PathFold,
  type RelPath,
  type Sha256Hex,
  type StatHints,
  settledEtag,
  startedByAnother,
  UNKNOWN_CLOUD_SPELLING,
} from './asset-model.ts';
import { CustodyStore } from './custody-store.ts';
import type { FileId } from './file-id.ts';
import type { DaemonLogger } from './logger.ts';

const WS = 'ws-1';
const SHA_A = 'a'.repeat(64) as Sha256Hex;
const SHA_B = 'b'.repeat(64) as Sha256Hex;
const SHA_C = 'c'.repeat(64) as Sha256Hex;
const LOGO = 'asset-logo' as AssetId;
const PHOTO = 'asset-photo' as AssetId;
const NFC_PATH = 'img/café.png'.normalize('NFC') as RelPath;
const NFD_PATH = 'img/café.png'.normalize('NFD') as RelPath;
const SILENT: DaemonLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

describe('AssetCustody', () => {
  let dir: string;
  let store: CustodyStore;
  const dbPath = () => join(dir, 'custody.db');

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ok-daemon-asset-custody-'));
    store = CustodyStore.open(dbPath(), { logger: SILENT });
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test('a settlement is claimed without hints, confirmed, moved, re-settled and forgotten', () => {
    expect(NFD_PATH).not.toBe(NFC_PATH);
    const assets = store.assets;
    const claim = { assetId: LOGO, relPath: NFD_PATH, sha256: SHA_A, byteLength: 42 };

    expect(assets.claim(WS, claim)).toEqual({
      assetId: 'asset-logo',
      relPath: NFD_PATH,
      relPathFold: NFC_PATH,
      sha256: SHA_A,
      byteLength: 42,
      hints: null,
      seq: 1,
    });
    expect(assets.claim(WS, claim).seq).toBe(1);
    expect(assets.byFold(WS, NFC_PATH as string as PathFold)?.relPath).toBe(NFD_PATH);

    expect(assets.confirm(WS, LOGO, { ino: '77', size: 42, mtimeMs: 1000.5 })).toEqual({
      assetId: 'asset-logo',
      relPath: NFD_PATH,
      relPathFold: NFC_PATH,
      sha256: SHA_A,
      byteLength: 42,
      hints: { ino: '77', size: 42, mtimeMs: 1000.5 },
      seq: 2,
    });

    assets.move(WS, LOGO, 'brand/logo.png' as RelPath);
    expect(assets.byFold(WS, NFC_PATH as string as PathFold)).toBeNull();
    expect(assets.byAssetId(WS, LOGO)).toEqual({
      assetId: 'asset-logo',
      relPath: 'brand/logo.png',
      relPathFold: 'brand/logo.png',
      sha256: SHA_A,
      byteLength: 42,
      hints: { ino: '77', size: 42, mtimeMs: 1000.5 },
      seq: 3,
    });

    assets.settleBytes(WS, LOGO, {
      sha256: SHA_B,
      byteLength: 50,
      hints: { ino: '78', size: 50, mtimeMs: 3000 },
    });
    expect(assets.byInode(WS, '77')).toEqual([]);
    expect(assets.bySha256(WS, SHA_A)).toEqual([]);
    expect(assets.byInode(WS, '78').map((s) => [s.assetId, s.sha256, s.byteLength, s.seq])).toEqual(
      [['asset-logo', SHA_B, 50, 4]],
    );
    expect(assets.bySha256(WS, SHA_B).map((s) => s.relPath)).toEqual(['brand/logo.png']);

    assets.forget(WS, LOGO);
    expect(assets.byAssetId(WS, LOGO)).toBeNull();
    expect(assets.confirm(WS, LOGO, { ino: '1', size: 1, mtimeMs: 1 })).toBeNull();
  });

  test('settle upserts a whole row, minting seq 1 for a new asset and bumping an existing one', () => {
    const assets = store.assets;
    const row = {
      assetId: PHOTO,
      relPath: NFD_PATH,
      sha256: SHA_A,
      byteLength: 9,
      hints: { ino: '5', size: 9, mtimeMs: 10 },
    };

    expect(assets.settle(WS, row)).toEqual({ ...row, relPathFold: NFC_PATH, seq: 1 });
    expect(
      assets.settle(WS, {
        ...row,
        relPath: 'moved.png' as RelPath,
        sha256: SHA_B,
        hints: { ino: '6', size: 9, mtimeMs: 11 },
      }),
    ).toEqual({
      assetId: 'asset-photo',
      relPath: 'moved.png',
      relPathFold: 'moved.png',
      sha256: SHA_B,
      byteLength: 9,
      hints: { ino: '6', size: 9, mtimeMs: 11 },
      seq: 2,
    });
    expect(assets.byFold(WS, NFC_PATH as string as PathFold)).toBeNull();
    expect(assets.bySha256(WS, SHA_B).map((s) => s.relPath)).toEqual(['moved.png']);
  });

  test('the settlement list follows its own writes, a rolled-back write, another workspace and another connection', () => {
    const assets = store.assets;
    expect(assets.settlements(WS)).toEqual([]);
    assets.claim(WS, { assetId: LOGO, relPath: NFC_PATH, sha256: SHA_A, byteLength: 1 });
    const paths = () => assets.settlements(WS).map((s) => [s.assetId, s.relPath]);
    expect(paths()).toEqual([['asset-logo', NFC_PATH]]);

    expect(() =>
      assets.atomically(() => {
        assets.claim(WS, {
          assetId: PHOTO,
          relPath: 'p.png' as RelPath,
          sha256: SHA_B,
          byteLength: 2,
        });
        expect(paths()).toEqual([
          ['asset-logo', NFC_PATH],
          ['asset-photo', 'p.png'],
        ]);
        throw new Error('rolled back');
      }),
    ).toThrow('rolled back');
    expect(paths()).toEqual([['asset-logo', NFC_PATH]]);

    assets.claim('ws-2', {
      assetId: PHOTO,
      relPath: 'q.png' as RelPath,
      sha256: SHA_C,
      byteLength: 3,
    });
    expect(assets.settlements('ws-2').map((s) => s.relPath)).toEqual(['q.png']);
    expect(paths()).toEqual([['asset-logo', NFC_PATH]]);

    const other = new DatabaseSync(dbPath());
    try {
      other
        .prepare('UPDATE asset_custody SET rel_path = ?, rel_path_fold = ? WHERE asset_id = ?')
        .run('elsewhere.png', 'elsewhere.png', LOGO);
    } finally {
      other.close();
    }
    expect(paths()).toEqual([['asset-logo', 'elsewhere.png']]);

    assets.forget(WS, LOGO);
    expect(paths()).toEqual([]);
  });

  test('settlements survive a reopen and stay scoped to their workspace', () => {
    store.assets.claim(WS, { assetId: LOGO, relPath: NFC_PATH, sha256: SHA_A, byteLength: 1 });
    store.assets.claim('ws-2', {
      assetId: PHOTO,
      relPath: 'photo.png' as RelPath,
      sha256: SHA_C,
      byteLength: 2,
    });
    store.close();
    store = CustodyStore.open(dbPath(), { logger: SILENT });

    expect(store.assets.settlements(WS).map((s) => [s.assetId, s.relPath, s.hints])).toEqual([
      ['asset-logo', NFC_PATH, null],
    ]);
    expect(store.assets.bySha256(WS, SHA_C)).toEqual([]);
    expect(store.assets.byAssetId('ws-2', PHOTO)?.relPath).toBe('photo.png');
  });

  test('the upload limits a workspace last applied survive a reopen, a newer record replaces them, and another workspace has none', () => {
    const first = { maxSize: 64, singlePartMaxSize: 16, partSize: 8, maxConcurrentParts: 2 };
    const second = { maxSize: 128, singlePartMaxSize: 32, partSize: 16, maxConcurrentParts: 4 };
    expect(store.assets.uploadLimits(WS)).toBeNull();

    store.assets.recordUploadLimits(WS, first);
    store.close();
    store = CustodyStore.open(dbPath(), { logger: SILENT });
    expect(store.assets.uploadLimits(WS)).toEqual(first);

    store.assets.recordUploadLimits(WS, second);
    expect(store.assets.uploadLimits(WS)).toEqual(second);
    expect(store.assets.uploadLimits('ws-2')).toBeNull();
  });

  test('a hold keeps its first-seen time across reopening and releases by subject', () => {
    const assets = store.assets;
    const pathSubject = { kind: 'path', fold: 'movies/big.mov' as PathFold } as const;
    assets.openHold(WS, {
      subject: pathSubject,
      relPath: 'movies/big.mov' as RelPath,
      reason: 'too-large',
      fingerprint: { kind: 'stat', hints: { ino: '1', size: 4_000_000_000, mtimeMs: 5 } },
      firstSeenMs: 100,
    });
    expect(
      assets.openHold(WS, {
        subject: pathSubject,
        relPath: 'movies/big.mov' as RelPath,
        reason: 'too-large',
        fingerprint: { kind: 'bytes', sha256: SHA_C },
        firstSeenMs: 900,
      }),
    ).toEqual({
      subject: { kind: 'path', fold: 'movies/big.mov' },
      relPath: 'movies/big.mov',
      reason: 'too-large',
      fingerprint: { kind: 'bytes', sha256: SHA_C },
      firstSeenMs: 100,
    });
    assets.openHold(WS, {
      subject: { kind: 'asset', assetId: PHOTO },
      relPath: 'photo.png' as RelPath,
      reason: 'cloud-copy-damaged',
      fingerprint: { kind: 'record', sha256: SHA_A, path: 'photo.png' as RelPath },
      firstSeenMs: 200,
    });
    assets.openHold(WS, {
      subject: { kind: 'path', fold: 'a:b.png' as PathFold },
      relPath: 'a:b.png' as RelPath,
      reason: 'name-refused',
      fingerprint: { kind: 'name', path: 'a:b.png' as RelPath },
      firstSeenMs: 300,
    });

    expect(assets.holds(WS)).toEqual([
      {
        subject: { kind: 'asset', assetId: 'asset-photo' },
        relPath: 'photo.png',
        reason: 'cloud-copy-damaged',
        fingerprint: { kind: 'record', sha256: SHA_A, path: 'photo.png' },
        firstSeenMs: 200,
      },
      {
        subject: { kind: 'path', fold: 'a:b.png' },
        relPath: 'a:b.png',
        reason: 'name-refused',
        fingerprint: { kind: 'name', path: 'a:b.png' },
        firstSeenMs: 300,
      },
      {
        subject: { kind: 'path', fold: 'movies/big.mov' },
        relPath: 'movies/big.mov',
        reason: 'too-large',
        fingerprint: { kind: 'bytes', sha256: SHA_C },
        firstSeenMs: 100,
      },
    ]);

    assets.releaseHold(WS, { kind: 'asset', assetId: PHOTO });
    expect(assets.holdFor(WS, { kind: 'asset', assetId: PHOTO })).toBeNull();
    expect(assets.holds(WS).map((h) => h.relPath)).toEqual(['a:b.png', 'movies/big.mov']);
  });

  test('a stored-spelling hold preserves its recovery fingerprint across a reopen', () => {
    const hold = {
      subject: { kind: 'path', fold: NFC_PATH as PathFold },
      relPath: NFC_PATH,
      reason: 'permission',
      fingerprint: { kind: 'spelling' },
      firstSeenMs: 200,
    } as const;

    expect(store.assets.openHold(WS, hold)).toEqual(hold);
    store.close();
    store = CustodyStore.open(dbPath(), { logger: SILENT });
    expect(store.assets.holds(WS)).toEqual([hold]);
    expect(store.assets.holdFor(WS, hold.subject)).toEqual(hold);
    store.assets.releaseHold(WS, hold.subject);
    expect(store.assets.holds(WS)).toEqual([]);
  });

  test('a record hold on a copy stored in parts keeps the etag it pinned across a reopen', () => {
    const partsEtag = `"sha256-parts-8388608-${SHA_B}"` as CloudEtag;
    const hold = {
      subject: { kind: 'asset', assetId: PHOTO },
      relPath: 'clips/clip.png' as RelPath,
      reason: 'cloud-copy-damaged',
      fingerprint: {
        kind: 'record',
        sha256: null,
        path: 'clips/clip.png' as RelPath,
        etag: partsEtag,
      },
      firstSeenMs: 200,
    } as const;

    expect(store.assets.openHold(WS, hold)).toEqual(hold);
    store.close();
    store = CustodyStore.open(dbPath(), { logger: SILENT });
    expect(store.assets.holds(WS)).toEqual([hold]);
    expect(store.assets.holdFor(WS, hold.subject)).toEqual(hold);
  });

  test('record holds an earlier daemon stored without an etag still read back', () => {
    const raw = new DatabaseSync(dbPath());
    const insert = raw.prepare('INSERT INTO asset_hold VALUES (?, ?, ?, ?, ?, ?)');
    insert.run(
      WS,
      `asset:${PHOTO}`,
      'clips/clip.png',
      'cloud-copy-damaged',
      '{"kind":"record","sha256":null,"path":"clips/clip.png"}',
      100,
    );
    insert.run(
      WS,
      `asset:${LOGO}`,
      'logo.png',
      'cloud-redirected',
      `{"kind":"record","sha256":"${SHA_A}","path":"logo.png"}`,
      200,
    );
    raw.close();

    expect(store.assets.holds(WS)).toEqual([
      {
        subject: { kind: 'asset', assetId: LOGO },
        relPath: 'logo.png',
        reason: 'cloud-redirected',
        fingerprint: expect.objectContaining({ kind: 'record', sha256: SHA_A, path: 'logo.png' }),
        firstSeenMs: 200,
      },
      {
        subject: { kind: 'asset', assetId: PHOTO },
        relPath: 'clips/clip.png',
        reason: 'cloud-copy-damaged',
        fingerprint: expect.objectContaining({
          kind: 'record',
          sha256: null,
          path: 'clips/clip.png',
        }),
        firstSeenMs: 100,
      },
    ]);
  });

  test('a hold for an upload the cloud ended reads back with its cause after a reopen', () => {
    store.assets.openHold(WS, {
      subject: { kind: 'path', fold: 'removed.png' as PathFold },
      relPath: 'removed.png' as RelPath,
      reason: 'cloud-removed-by-member',
      fingerprint: { kind: 'bytes', sha256: SHA_A },
      firstSeenMs: 100,
    });
    store.assets.openHold(WS, {
      subject: { kind: 'path', fold: 'gone/photo.png' as PathFold },
      relPath: 'gone/photo.png' as RelPath,
      reason: 'cloud-folder-deleted',
      fingerprint: { kind: 'bytes', sha256: SHA_B },
      firstSeenMs: 200,
    });
    store.close();
    store = CustodyStore.open(dbPath(), { logger: SILENT });

    expect(store.assets.holds(WS).map((hold) => [hold.relPath, hold.reason])).toEqual([
      ['gone/photo.png', 'cloud-folder-deleted'],
      ['removed.png', 'cloud-removed-by-member'],
    ]);
  });

  test('opening a divergence twice for one local digest returns the first sibling name', () => {
    const assets = store.assets;
    const first = {
      assetId: LOGO,
      localSha256: SHA_A,
      siblingRelPath: 'logo.png.sync-conflict-20260922-101500-ab12' as RelPath,
      cloudSha256: SHA_B,
      cause: 'download',
      createdMs: 1000,
    } as const;

    expect(assets.openDivergence(WS, first)).toEqual({ divergence: first, opened: true });
    expect(
      assets.openDivergence(WS, {
        ...first,
        siblingRelPath: 'logo.png.sync-conflict-20260922-101517-ab12' as RelPath,
        cloudSha256: SHA_C,
        createdMs: 2000,
      }),
    ).toEqual({
      divergence: {
        assetId: 'asset-logo',
        localSha256: SHA_A,
        siblingRelPath: 'logo.png.sync-conflict-20260922-101500-ab12',
        cloudSha256: SHA_B,
        cause: 'download',
        createdMs: 1000,
      },
      opened: false,
    });
    expect(
      assets.openDivergence(WS, {
        ...first,
        localSha256: SHA_C,
        siblingRelPath: 'logo.png.sync-conflict-20260922-110000-ab12' as RelPath,
        cause: 'replace-stale',
      }).opened,
    ).toBe(true);
    expect(assets.divergences(WS).map((d) => [d.localSha256, d.cause])).toEqual([
      [SHA_A, 'download'],
      [SHA_C, 'replace-stale'],
    ]);
  });

  test('landing an asset closes every divergence it opened, and nothing else', () => {
    const assets = store.assets;
    const hints = { ino: '5', size: 10, mtimeMs: 500 };
    const open = (assetId: AssetId, localSha256: Sha256Hex, sibling: string) =>
      assets.openDivergence(WS, {
        assetId,
        localSha256,
        siblingRelPath: sibling as RelPath,
        cloudSha256: SHA_B,
        cause: 'download',
        createdMs: 1,
      });
    open(LOGO, SHA_A, 'logo.png.sync-conflict-20260922-101500-ab12');
    open(LOGO, SHA_C, 'logo.png.sync-conflict-20260922-101517-ab12');
    open(PHOTO, SHA_A, 'photo.png.sync-conflict-20260922-101500-ab12');

    expect(assets.settleBytes(WS, LOGO, { sha256: SHA_B, byteLength: 10, hints })).toBeNull();
    expect(assets.divergences(WS)).toHaveLength(3);

    assets.claim(WS, {
      assetId: LOGO,
      relPath: 'logo.png' as RelPath,
      sha256: SHA_B,
      byteLength: 10,
    });
    expect(assets.divergences(WS)).toHaveLength(3);
    expect(assets.confirm(WS, LOGO, hints)).toMatchObject({ assetId: LOGO, hints });
    expect(assets.divergences(WS).map((d) => [d.assetId, d.localSha256])).toEqual([[PHOTO, SHA_A]]);

    assets.claim(WS, {
      assetId: PHOTO,
      relPath: 'photo.png' as RelPath,
      sha256: SHA_A,
      byteLength: 10,
    });
    assets.move(WS, PHOTO, 'img/photo.png' as RelPath);
    expect(assets.divergences(WS)).toHaveLength(1);
    assets.settleBytes(WS, PHOTO, { sha256: SHA_B, byteLength: 10, hints });
    expect(assets.divergences(WS)).toEqual([]);
  });

  test('a settlement write that carries stat hints closes the asset divergences, and forget closes them too', () => {
    const assets = store.assets;
    const hints = { ino: '5', size: 10, mtimeMs: 500 };
    const open = (assetId: AssetId, localSha256: Sha256Hex, sibling: string) =>
      assets.openDivergence(WS, {
        assetId,
        localSha256,
        siblingRelPath: sibling as RelPath,
        cloudSha256: SHA_B,
        cause: 'download',
        createdMs: 1,
      });
    open(LOGO, SHA_A, 'logo.png.sync-conflict-20260922-101500-ab12');
    open(PHOTO, SHA_A, 'photo.png.sync-conflict-20260922-101500-ab12');

    assets.settle(WS, {
      assetId: LOGO,
      relPath: 'logo.png' as RelPath,
      sha256: SHA_B,
      byteLength: 10,
      hints,
    });
    expect(assets.divergences(WS).map((d) => d.assetId)).toEqual([PHOTO]);

    assets.forget(WS, PHOTO);
    expect(assets.divergences(WS)).toEqual([]);
  });

  test('a row outside the closed vocabulary is refused at read time', () => {
    const raw = new DatabaseSync(dbPath());
    raw
      .prepare('INSERT INTO asset_divergence VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(WS, LOGO, SHA_A, 'x.png', SHA_B, 'gremlins', 1);
    raw
      .prepare('INSERT INTO asset_hold VALUES (?, ?, ?, ?, ?, ?)')
      .run(WS, 'path:x.png', 'x.png', 'too-large', '{"kind":"bytes","sha256":"nope"}', 1);
    raw.close();

    expect(() => store.assets.divergences(WS)).toThrow('asset custody: unknown divergence cause');
    expect(() => store.assets.holds(WS)).toThrow('asset custody: unreadable hold fingerprint');
  });

  test('a changes-too-often hold saved before it recorded its attempts reads as held after the full count', () => {
    const raw = new DatabaseSync(dbPath());
    raw
      .prepare('INSERT INTO asset_hold VALUES (?, ?, ?, ?, ?, ?)')
      .run(
        WS,
        'path:log.txt',
        'log.txt',
        'changes-too-often',
        '{"kind":"churn","lastSyncedMs":7}',
        1,
      );
    raw.close();

    expect(store.assets.holds(WS).map((hold) => hold.fingerprint)).toEqual([
      { kind: 'churn', lastSyncedMs: 7, attempts: DEFAULT_CHURN_ATTEMPTS },
    ]);
  });

  test('a record hold whose stored etag is not a cloud etag is refused at read time', () => {
    const raw = new DatabaseSync(dbPath());
    raw
      .prepare('INSERT INTO asset_hold VALUES (?, ?, ?, ?, ?, ?)')
      .run(
        WS,
        `asset:${PHOTO}`,
        'clips/clip.png',
        'cloud-copy-damaged',
        '{"kind":"record","sha256":null,"path":"clips/clip.png","etag":"nope"}',
        1,
      );
    raw.close();

    expect(() => store.assets.holds(WS)).toThrow('asset custody: unreadable hold fingerprint');
  });

  test('a damaged-copy hold whose stored failed check is not one the daemon knows is refused at read time', () => {
    const raw = new DatabaseSync(dbPath());
    raw
      .prepare('INSERT INTO asset_hold VALUES (?, ?, ?, ?, ?, ?)')
      .run(
        WS,
        `asset:${PHOTO}`,
        'photo.png',
        'cloud-copy-damaged',
        `{"kind":"record","sha256":"${SHA_A}","path":"photo.png","failedCheck":"gremlins"}`,
        1,
      );
    raw.close();

    expect(() => store.assets.holds(WS)).toThrow('asset custody: unreadable hold fingerprint');
  });

  test('a settlement keeps the cloud ETag it settled on, and a byte settlement without one falls back to the whole-file form', () => {
    const assets = store.assets;
    const partsEtag = `"sha256-parts-8388608-${SHA_B}"` as CloudEtag;
    const hints = { ino: '5', size: 42, mtimeMs: 1 };
    assets.settle(WS, {
      assetId: LOGO,
      relPath: NFC_PATH,
      sha256: SHA_A,
      byteLength: 42,
      hints,
      etag: partsEtag,
    });

    expect(assets.byAssetId(WS, LOGO)?.etag).toBe(partsEtag);
    store.close();
    store = CustodyStore.open(dbPath(), { logger: SILENT });
    expect(settledEtag(store.assets.byAssetId(WS, LOGO) as AssetSettlement)).toBe(partsEtag);

    store.assets.settleBytes(WS, LOGO, { sha256: SHA_C, byteLength: 7, hints });
    expect(settledEtag(store.assets.byAssetId(WS, LOGO) as AssetSettlement)).toBe(
      `"sha256-${SHA_C}"`,
    );
  });

  test('an upload row holds its key before the cloud answers, its plan after, and the part digests it acknowledged, across a reopen', () => {
    const hints = { ino: '9', size: 20, mtimeMs: 3 };
    const opened = store.assets.openUpload(WS, {
      relPath: NFD_PATH,
      cloudName: NFD_PATH,
      intent: { kind: 'mint', supersedes: null },
      idempotencyKey: 'key-1',
      sha256: SHA_A,
      hints,
      createdMs: 100,
    });

    expect(opened).toEqual({
      relPath: NFD_PATH,
      relPathFold: NFC_PATH,
      cloudName: NFD_PATH,
      intent: { kind: 'mint', supersedes: null },
      idempotencyKey: 'key-1',
      sha256: SHA_A,
      hints,
      server: null,
      partSha256s: new Map(),
      createdMs: 100,
    });

    const plan = { uploadId: 'up-1', mode: 'parts', partSize: 8, partCount: 3 } as const;
    expect(
      store.assets.uploadCreated(WS, opened.relPathFold, 'stale-key', plan, 'img/x.png' as RelPath),
    ).toMatchObject({ server: null });
    store.assets.uploadCreated(WS, opened.relPathFold, 'key-1', plan, 'img/café-1.png' as RelPath);
    store.assets.partReceived(WS, opened.relPathFold, 'up-1', 2, SHA_B);
    store.assets.partReceived(WS, opened.relPathFold, 'another-upload', 1, SHA_C);
    store.close();
    store = CustodyStore.open(dbPath(), { logger: SILENT });

    expect(store.assets.uploadAt(WS, opened.relPathFold)).toEqual({
      ...opened,
      cloudName: 'img/café-1.png',
      server: plan,
      partSha256s: new Map([[2, SHA_B]]),
    });

    store.assets.rekeyUpload(WS, opened.relPathFold, 'key-2');
    expect(store.assets.uploadAt(WS, opened.relPathFold)).toMatchObject({
      idempotencyKey: 'key-2',
      server: null,
      partSha256s: new Map(),
    });

    store.assets.dropUpload(WS, opened.relPathFold);
    expect(store.assets.uploads(WS)).toEqual([]);
  });

  test('an upload no account owns goes to the signed-in account only while Cloud has not started it, and Retry claims a started one once', () => {
    const open = (name: string) =>
      store.assets.openUpload(WS, {
        relPath: name as RelPath,
        cloudName: name as RelPath,
        intent: { kind: 'mint', supersedes: null },
        idempotencyKey: `key-${name}`,
        sha256: SHA_A,
        hints: { ino: '1', size: 2, mtimeMs: 3 },
        createdMs: 1,
      });
    const started = open('started.png');
    store.assets.uploadCreated(
      WS,
      started.relPathFold,
      started.idempotencyKey,
      { uploadId: 'up-1', mode: 'single', partSize: 2, partCount: 1 },
      started.cloudName,
    );
    const waiting = open('waiting.png');
    const owners = () =>
      Object.fromEntries(store.assets.uploads(WS).map((row) => [row.relPath, row.owner]));
    const heldFrom = (principal: string) =>
      store.assets
        .uploads(WS)
        .filter((row) => startedByAnother(row, principal))
        .map((row) => row.relPath);

    expect(store.assets.adoptUploads(WS, 'principal-a')).toBe(1);
    expect(store.assets.adoptUploads(WS, 'principal-b')).toBe(0);
    expect(owners()).toEqual({ 'started.png': undefined, 'waiting.png': 'principal-a' });
    expect(heldFrom('principal-a')).toEqual(['started.png']);

    store.assets.claimUpload(WS, started.relPathFold, 'principal-a');
    store.assets.claimUpload(WS, started.relPathFold, 'principal-b');
    store.assets.claimUpload(WS, waiting.relPathFold, 'principal-b');
    expect(owners()).toEqual({ 'started.png': 'principal-a', 'waiting.png': 'principal-a' });
  });

  test('a file saved with an unknown Cloud spelling is not renamed for letter case alone, until that spelling is learned', () => {
    store.assets.settle(WS, {
      assetId: LOGO,
      relPath: 'img/Logo.png' as RelPath,
      sha256: SHA_A,
      byteLength: 42,
      hints: null,
    });
    const raw = new DatabaseSync(dbPath());
    raw.prepare('UPDATE asset_custody SET cloud_path = ?').run(UNKNOWN_CLOUD_SPELLING);
    raw.close();
    const movesTo = (path: string) => {
      const saved = store.assets.byAssetId(WS, LOGO);
      if (saved === null) throw new Error('the settlement is gone');
      return movedInCloud(saved, { path: path as RelPath });
    };

    expect(movesTo('img/LOGO.png')).toBe(false);
    expect(movesTo('img/other.png')).toBe(true);

    store.assets.adoptCloudSpelling(WS, LOGO, 'img/logo.png' as RelPath);
    expect(movesTo('img/logo.png')).toBe(false);
    expect(movesTo('img/LOGO.png')).toBe(true);
  });

  test('a page demotion is remembered across a reopen for its own workspace until it is forgotten', () => {
    const fold = 'notes/Big.md' as PathFold;
    store.assets.recordPageDemotion(WS, 'notes/Big.md' as RelPath, 7);
    store.close();
    store = CustodyStore.open(dbPath(), { logger: SILENT });

    expect(store.assets.demotesPageAt(WS, fold)).toBe(true);
    expect(store.assets.demotesPageAt('ws-2', fold)).toBe(false);
    store.assets.forgetPageDemotion(WS, fold);
    expect(store.assets.demotesPageAt(WS, fold)).toBe(false);
  });

  test('a replace upload row reads back its target and If-Match', () => {
    const ifMatch = `"sha256-${SHA_B}"` as CloudEtag;
    const opened = store.assets.openUpload(WS, {
      relPath: 'a.png' as RelPath,
      cloudName: 'a.png' as RelPath,
      intent: { kind: 'replace', assetId: LOGO, ifMatch },
      idempotencyKey: 'key-r',
      sha256: SHA_A,
      hints: { ino: '1', size: 2, mtimeMs: 3 },
      createdMs: 1,
    });

    expect(store.assets.uploads(WS)).toEqual([opened]);
    expect(opened.intent).toEqual({ kind: 'replace', assetId: LOGO, ifMatch });
  });

  test('a drop records which pages got its path, keyed on the path fold and page, across a reopen', () => {
    const fold = NFC_PATH as string as PathFold;

    expect(
      store.assets.recordLink(WS, {
        sha256: SHA_A,
        relPath: NFD_PATH,
        documentPath: 'notes/trip',
        createdMs: 10,
      }),
    ).toEqual({
      relPath: NFD_PATH,
      relPathFold: NFC_PATH,
      localFold: NFC_PATH,
      localPath: NFD_PATH,
      localHints: null,
      sha256: SHA_A,
      documentPath: 'notes/trip',
      createdMs: 10,
      fix: null,
      removing: false,
    });
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: NFC_PATH,
      documentPath: 'notes/trip',
      createdMs: 20,
    });
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: NFD_PATH,
      documentPath: 'index',
      createdMs: 30,
    });
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'img/other.png' as RelPath,
      documentPath: 'index',
      createdMs: 40,
    });
    store.assets.recordLink('ws-2', {
      sha256: SHA_A,
      relPath: NFD_PATH,
      documentPath: 'elsewhere',
      createdMs: 50,
    });
    store.close();
    store = CustodyStore.open(dbPath(), { logger: SILENT });

    const link = {
      relPathFold: NFC_PATH,
      localFold: NFC_PATH,
      localHints: null,
      sha256: SHA_A,
      fix: null,
      removing: false,
    };
    expect(store.assets.linksAt(WS, fold)).toEqual([
      { ...link, relPath: NFD_PATH, localPath: NFD_PATH, documentPath: 'index', createdMs: 30 },
      {
        ...link,
        relPath: NFC_PATH,
        localPath: NFC_PATH,
        documentPath: 'notes/trip',
        createdMs: 10,
      },
    ]);

    store.assets.dropLinks(WS, fold, ['index', 'notes/trip']);
    expect(store.assets.linksAt(WS, fold)).toEqual([]);
    expect(store.assets.linksAt(WS, 'img/other.png' as PathFold)).toHaveLength(1);
    expect(store.assets.linksAt('ws-2', fold)).toHaveLength(1);
  });

  test('a link record outlives the upload row at its path', () => {
    const opened = store.assets.openUpload(WS, {
      relPath: 'shot.png' as RelPath,
      cloudName: 'shot.png' as RelPath,
      intent: { kind: 'mint', supersedes: null },
      idempotencyKey: 'key-l',
      sha256: SHA_A,
      hints: { ino: '1', size: 2, mtimeMs: 3 },
      createdMs: 1,
    });
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'shot.png' as RelPath,
      documentPath: 'page',
      createdMs: 2,
    });

    store.assets.dropUpload(WS, opened.relPathFold);

    expect(store.assets.uploads(WS)).toEqual([]);
    expect(store.assets.linksAt(WS, opened.relPathFold)).toEqual([
      {
        relPath: 'shot.png',
        relPathFold: 'shot.png',
        localFold: 'shot.png',
        localPath: 'shot.png',
        localHints: null,
        sha256: SHA_A,
        documentPath: 'page',
        createdMs: 2,
        fix: null,
        removing: false,
      },
    ]);
  });

  test('a planned link fix survives a reopen and is listed as pending until it is cleared', () => {
    const local = 'image.png' as RelPath;
    const reserved = 'pasted-20260922-130405.png' as RelPath;
    const fold = 'image.png' as PathFold;
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: local,
      documentPath: 'notes',
      createdMs: 1,
    });
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: local,
      documentPath: 'index',
      createdMs: 2,
    });
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'other.png' as RelPath,
      documentPath: 'notes',
      createdMs: 3,
    });

    store.assets.planLinkFix(WS, fold, 'notes', { to: reserved, trigger: 'naming' });
    store.close();
    store = CustodyStore.open(dbPath(), { logger: SILENT });

    expect(store.assets.pendingLinkFixes(WS)).toEqual([
      {
        relPath: local,
        relPathFold: fold,
        localFold: fold,
        localPath: local,
        localHints: null,
        sha256: SHA_A,
        documentPath: 'notes',
        createdMs: 1,
        fix: { to: reserved, trigger: 'naming' },
        removing: false,
      },
    ]);
    expect(store.assets.linkAt(WS, fold, 'index')?.fix).toBeNull();

    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: local,
      documentPath: 'notes',
      createdMs: 9,
    });
    expect(store.assets.linkAt(WS, fold, 'notes')?.fix).toEqual({
      to: reserved,
      trigger: 'naming',
    });

    store.assets.planLinkFix(WS, fold, 'notes', null);
    expect(store.assets.pendingLinkFixes(WS)).toEqual([]);
  });

  test('moving a link re-keys it on the new path, keeping its first record time', () => {
    const fold = 'shot.png' as PathFold;
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'shot.png' as RelPath,
      documentPath: 'page',
      createdMs: 4,
    });
    store.assets.planLinkFix(WS, fold, 'page', {
      to: 'shot-1.png' as RelPath,
      trigger: 'suffix-walk',
    });

    store.assets.moveLink(WS, fold, 'page', 'shot-1.png' as RelPath, null);

    expect(store.assets.linksAt(WS, fold)).toEqual([]);
    expect(store.assets.linksAt(WS, 'shot-1.png' as PathFold)).toEqual([
      {
        relPath: 'shot-1.png',
        relPathFold: 'shot-1.png',
        localFold: 'shot.png',
        localPath: 'shot.png',
        localHints: null,
        sha256: SHA_A,
        documentPath: 'page',
        createdMs: 4,
        fix: null,
        removing: false,
      },
    ]);

    store.assets.moveLink(WS, 'shot-1.png' as PathFold, 'page', 'shot-2.png' as RelPath, {
      to: 'shot-3.png' as RelPath,
      trigger: 'naming',
    });
    expect(store.assets.linkAt(WS, 'shot-2.png' as PathFold, 'page')).toEqual({
      relPath: 'shot-2.png',
      relPathFold: 'shot-2.png',
      localFold: 'shot.png',
      localPath: 'shot.png',
      localHints: null,
      sha256: SHA_A,
      documentPath: 'page',
      createdMs: 4,
      fix: { to: 'shot-3.png', trigger: 'naming' },
      removing: false,
    });
  });

  test('moving a link onto a page record already at the target keeps the pending fix of that record', () => {
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'a.png' as RelPath,
      documentPath: 'page',
      createdMs: 1,
    });
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'b.png' as RelPath,
      documentPath: 'page',
      createdMs: 2,
    });
    store.assets.planLinkFix(WS, 'b.png' as PathFold, 'page', {
      to: 'c.png' as RelPath,
      trigger: 'kept-both',
    });

    store.assets.moveLink(WS, 'a.png' as PathFold, 'page', 'b.png' as RelPath, null);

    expect(store.assets.linksAt(WS, 'a.png' as PathFold)).toEqual([]);
    expect(store.assets.linkAt(WS, 'b.png' as PathFold, 'page')?.fix).toEqual({
      to: 'c.png',
      trigger: 'kept-both',
    });
  });

  test('dropping the link of one page leaves the other pages linked to the same path', () => {
    const fold = 'shot.png' as PathFold;
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'shot.png' as RelPath,
      documentPath: 'a',
      createdMs: 1,
    });
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'shot.png' as RelPath,
      documentPath: 'b',
      createdMs: 2,
    });

    store.assets.dropLink(WS, fold, 'a');

    expect(store.assets.linksAt(WS, fold).map((link) => link.documentPath)).toEqual(['b']);
  });

  test('a removal intent marks every link of the local file, even after a fix moved it, and survives a reopen', () => {
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'image.png' as RelPath,
      documentPath: 'notes',
      createdMs: 1,
    });
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'image.png' as RelPath,
      documentPath: 'index',
      createdMs: 2,
    });
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'other.png' as RelPath,
      documentPath: 'notes',
      createdMs: 3,
    });
    store.assets.moveLink(WS, 'image.png' as PathFold, 'notes', 'pasted-1.png' as RelPath, null);
    store.assets.planLinkFix(WS, 'image.png' as PathFold, 'index', {
      to: 'pasted-1.png' as RelPath,
      trigger: 'naming',
    });

    expect(store.assets.markLinksRemoved(WS, 'image.png' as PathFold, SHA_A)).toBe(2);
    store.close();
    store = CustodyStore.open(dbPath(), { logger: SILENT });

    expect(store.assets.pendingLinkFixes(WS)).toEqual([]);
    expect(
      store.assets
        .pendingLinkRemovals(WS)
        .map((link) => [link.relPath, link.documentPath, link.fix?.to ?? null]),
    ).toEqual([
      ['pasted-1.png', 'notes', null],
      ['image.png', 'index', 'pasted-1.png'],
    ]);
    expect(store.assets.linkAt(WS, 'other.png' as PathFold, 'notes')?.removing).toBe(false);
  });

  test('moving a link that is being removed keeps it marked for removal', () => {
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'image.png' as RelPath,
      documentPath: 'notes',
      createdMs: 1,
    });
    store.assets.markLinksRemoved(WS, 'image.png' as PathFold, SHA_A);

    store.assets.moveLink(WS, 'image.png' as PathFold, 'notes', 'pasted-1.png' as RelPath, null);

    expect(store.assets.linkAt(WS, 'pasted-1.png' as PathFold, 'notes')).toMatchObject({
      localFold: 'image.png',
      removing: true,
    });
  });

  test('moving a link onto a record of the same page that is being removed keeps the removal', () => {
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'a.png' as RelPath,
      documentPath: 'page',
      createdMs: 1,
    });
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'b.png' as RelPath,
      documentPath: 'page',
      createdMs: 2,
    });
    store.assets.markLinksRemoved(WS, 'b.png' as PathFold, SHA_A);

    store.assets.moveLink(WS, 'a.png' as PathFold, 'page', 'b.png' as RelPath, null);

    expect(store.assets.linkAt(WS, 'b.png' as PathFold, 'page')?.removing).toBe(true);
  });

  test('a new drop of the same file onto the same page clears a pending removal and its old target', () => {
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'image.png' as RelPath,
      documentPath: 'notes',
      createdMs: 1,
    });
    store.assets.planLinkFix(WS, 'image.png' as PathFold, 'notes', {
      to: 'pasted-1.png' as RelPath,
      trigger: 'naming',
    });
    store.assets.markLinksRemoved(WS, 'image.png' as PathFold, SHA_A);

    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'image.png' as RelPath,
      documentPath: 'notes',
      createdMs: 9,
    });

    expect(store.assets.linkAt(WS, 'image.png' as PathFold, 'notes')).toMatchObject({
      fix: null,
      removing: false,
      createdMs: 1,
    });
  });

  test('cancelling the fixes of a discarded upload keeps the links and their removal targets', () => {
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'image.png' as RelPath,
      documentPath: 'notes',
      createdMs: 1,
    });
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'image.png' as RelPath,
      documentPath: 'index',
      createdMs: 2,
    });
    for (const documentPath of ['notes', 'index']) {
      store.assets.planLinkFix(WS, 'image.png' as PathFold, documentPath, {
        to: 'pasted-1.png' as RelPath,
        trigger: 'naming',
      });
    }
    store.assets.moveLink(WS, 'image.png' as PathFold, 'index', 'pasted-1.png' as RelPath, {
      to: 'pasted-2.png' as RelPath,
      trigger: 'naming',
    });
    store.assets.markLinksRemoved(WS, 'pasted-1.png' as PathFold, SHA_A);

    store.assets.cancelLinkFixes(WS, 'image.png' as PathFold);

    expect(store.assets.linkAt(WS, 'image.png' as PathFold, 'notes')?.fix).toBeNull();
    expect(store.assets.linkAt(WS, 'pasted-1.png' as PathFold, 'index')?.fix).toEqual({
      to: 'pasted-2.png',
      trigger: 'naming',
    });
  });

  test('relocating links follows the local file to its new name', () => {
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'shot.png' as RelPath,
      documentPath: 'page',
      createdMs: 1,
    });

    store.assets.relocateLinks(
      WS,
      store.assets.linksOf(WS, 'shot.png' as PathFold),
      'shot.png.sync-conflict-x' as RelPath,
    );

    expect(
      store.assets
        .linksOf(WS, 'shot.png.sync-conflict-x' as PathFold)
        .map((link) => link.documentPath),
    ).toEqual(['page']);
    expect(store.assets.linksOf(WS, 'shot.png' as PathFold).map((link) => link.relPath)).toEqual([
      'shot.png',
    ]);
  });

  test('a new drop of different bytes onto the same page takes over the record as a new drop', () => {
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'image.png' as RelPath,
      documentPath: 'notes',
      createdMs: 1,
    });
    store.assets.planLinkFix(WS, 'image.png' as PathFold, 'notes', {
      to: 'pasted-1.png' as RelPath,
      trigger: 'naming',
    });

    store.assets.recordLink(WS, {
      sha256: SHA_B,
      relPath: 'image.png' as RelPath,
      documentPath: 'notes',
      createdMs: 9,
    });

    expect(store.assets.linkAt(WS, 'image.png' as PathFold, 'notes')).toMatchObject({
      sha256: SHA_B,
      fix: null,
      createdMs: 9,
    });
  });

  test('a removal acts only on the links of the bytes it names, and a relocation only on the links it is given', () => {
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'shot.png' as RelPath,
      documentPath: 'old',
      createdMs: 1,
    });
    store.assets.recordLink(WS, {
      sha256: SHA_B,
      relPath: 'shot.png' as RelPath,
      documentPath: 'new',
      createdMs: 2,
    });

    expect(store.assets.markLinksRemoved(WS, 'shot.png' as PathFold, SHA_B)).toBe(1);
    store.assets.relocateLinks(
      WS,
      store.assets
        .linksOf(WS, 'shot.png' as PathFold)
        .filter((link) => link.documentPath === 'old'),
      'Shot-x.png' as RelPath,
    );

    expect(
      store.assets
        .linksOf(WS, 'shot.png' as PathFold)
        .map((link) => [link.documentPath, link.localPath, link.removing]),
    ).toEqual([
      ['new', 'shot.png', true],
      ['old', 'Shot-x.png', false],
    ]);
  });

  const identity = (ino: FileId, size = 2_950, mtimeMs = 1_791_000_000_123.25): StatHints => ({
    ino,
    size,
    mtimeMs,
  });

  test("a link record keeps its dropped file's stat identity through a move and a new hand-off, and loses it once its local path is seen empty", () => {
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'shot.png' as RelPath,
      documentPath: 'page',
      createdMs: 1,
      localHints: identity('41'),
    });
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'other.png' as RelPath,
      documentPath: 'page',
      createdMs: 2,
      localHints: identity('42'),
    });
    store.assets.moveLink(WS, 'shot.png' as PathFold, 'page', 'shot-1.png' as RelPath, null);
    expect(store.assets.linkAt(WS, 'shot-1.png' as PathFold, 'page')?.localHints).toEqual(
      identity('41'),
    );

    store.assets.forgetLinkHints(WS, 'shot.png' as PathFold);
    expect(
      store.assets
        .linksOf(WS, 'shot.png' as PathFold)
        .concat(store.assets.linksOf(WS, 'other.png' as PathFold))
        .map((link) => [link.localPath, link.localHints]),
    ).toEqual([
      ['shot.png', null],
      ['other.png', identity('42')],
    ]);

    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'other.png' as RelPath,
      documentPath: 'page',
      createdMs: 3,
      localHints: identity('43', 4_150, 1_791_000_009_000),
    });
    expect(store.assets.linkAt(WS, 'other.png' as PathFold, 'page')?.localHints).toEqual(
      identity('43', 4_150, 1_791_000_009_000),
    );
  });

  test('the link records still in their drop lineage follow a replaced file, and only the ones whose inode, size or modified time names another file lose it', () => {
    for (const [documentPath, relPath, hints] of [
      ['a', 'shot.png', identity('41')],
      ['b', 'shot.png', identity('44')],
      ['b-size', 'shot.png', identity('44', 4_150)],
      ['b-mtime', 'shot.png', identity('44', 2_950, 1_791_000_000_124.25)],
      ['c', 'other.png', identity('42')],
    ] as const) {
      store.assets.recordLink(WS, {
        sha256: SHA_A,
        relPath: relPath as RelPath,
        documentPath,
        createdMs: 1,
        localHints: hints,
      });
    }
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'gone.png' as RelPath,
      documentPath: 'd',
      createdMs: 1,
    });
    const lineage = () =>
      store.assets
        .linksInLineage(WS)
        .map((link) => [link.localPath, link.documentPath, link.localHints?.ino]);
    expect(lineage()).toEqual([
      ['other.png', 'c', '42'],
      ['shot.png', 'a', '41'],
      ['shot.png', 'b', '44'],
      ['shot.png', 'b-mtime', '44'],
      ['shot.png', 'b-size', '44'],
    ]);

    store.assets.forgetLinkHints(WS, 'shot.png' as PathFold, identity('44'));
    expect(lineage()).toEqual([
      ['other.png', 'c', '42'],
      ['shot.png', 'b', '44'],
    ]);

    const saved = identity('45', 3_297, 1_791_000_030_000.25);
    store.assets.followLinkHints(WS, 'shot.png' as PathFold, saved);
    store.assets.followLinkHints(WS, 'gone.png' as PathFold, identity('46'));
    expect(lineage()).toEqual([
      ['other.png', 'c', '42'],
      ['shot.png', 'b', '45'],
    ]);
    expect(store.assets.linkAt(WS, 'shot.png' as PathFold, 'b')?.localHints).toEqual(saved);
    expect(store.assets.linkAt(WS, 'shot.png' as PathFold, 'a')?.localHints).toBeNull();
    expect(store.assets.linkAt(WS, 'gone.png' as PathFold, 'd')?.localHints).toBeNull();
  });

  test('idle links are those recorded before a time with no pending fix or removal', () => {
    for (const [documentPath, createdMs] of [
      ['fixing', 1],
      ['idle', 3],
      ['recent', 50],
    ] as const) {
      store.assets.recordLink(WS, {
        sha256: SHA_A,
        relPath: 'shot.png' as RelPath,
        documentPath,
        createdMs,
      });
    }
    store.assets.planLinkFix(WS, 'shot.png' as PathFold, 'fixing', {
      to: 'shot-1.png' as RelPath,
      trigger: 'suffix-walk',
    });
    store.assets.recordLink(WS, {
      sha256: SHA_B,
      relPath: 'other.png' as RelPath,
      documentPath: 'removing',
      createdMs: 2,
    });
    store.assets.markLinksRemoved(WS, 'other.png' as PathFold, SHA_B);

    expect(
      store.assets.idleLinks(WS, 10).map((link) => `${link.relPath} ${link.documentPath}`),
    ).toEqual(['shot.png idle']);
  });

  test('a link row with an unknown fix trigger is refused at read time', () => {
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: 'shot.png' as RelPath,
      documentPath: 'page',
      createdMs: 1,
    });
    store.close();
    const db = new DatabaseSync(dbPath());
    db.prepare("UPDATE asset_link SET fix_to = 'x.png', fix_trigger = 'guess'").run();
    db.close();
    store = CustodyStore.open(dbPath(), { logger: SILENT });

    expect(() => store.assets.pendingLinkFixes(WS)).toThrow('malformed link fix');
  });
});

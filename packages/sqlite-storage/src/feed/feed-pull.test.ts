import { randomUUID } from 'node:crypto';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type DocId,
  parseDocId,
  setRuntimeLoggerFactory,
} from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { ARCHIVE_OFF } from '../archive/archive-mode.ts';
import { type BrainStorageBundle, createBrainStorageProviders } from '../brain-storage.ts';
import { alarmSchedulingTransaction } from '../db/contract.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { appendLogUpdate } from '../doclog/append.ts';
import { SearchProjection } from '../search-projection.ts';
import {
  ensureBrainFeedEnabled,
  readBrainFeedState,
  rotateBrainFeed,
  runBrainFeedBackfill,
} from './brain-feed.ts';
import { subscribeBrainFeed } from './feed-delivery.ts';
import {
  BRAIN_FEED_CONSUMER_TTL_MS,
  type BrainFeedEntry,
  type BrainFeedPullRequest,
  type BrainFeedPullResult,
  LAST_PRUNABLE_TOMBSTONE_SQL,
  PRUNE_TOMBSTONES_SQL,
  parseBrainFeedPullRequest,
  pullBrainFeed,
  readBrainFeedSize,
} from './feed-pull.ts';

const attribution = { actor: 'agent-feed', session: 'feed-pull-test', summary: undefined };

let clock: number;
let db: NodeBrainDb;
let brainId: string;
let storage: BrainStorageBundle;
let releaseLease: () => Promise<void>;
const seeds: Y.Doc[] = [];

beforeEach(async ({ onTestFinished }) => {
  const quiet = () => {};
  const runtimeLoggers = setRuntimeLoggerFactory(() => ({
    error: quiet,
    info: quiet,
    debug: quiet,
    warn: quiet,
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(runtimeLoggers);
  });
  clock = 1_800_000_000_000;
  db = openNodeSqliteDb(':memory:', { now: () => clock });
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
  storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
    persistedSearch: true,
    heartbeatIntervalMs: false,
    headMirrorTrailingMs: 1,
  });
  const lease = await storage.lease.acquire();
  releaseLease = () => lease.release();
});

afterEach(async () => {
  for (const seed of seeds.splice(0)) seed.destroy();
  await storage.collaborationPersistence.drain?.(5000);
  await releaseLease();
  db.close();
});

async function createSeeded(name: DocumentPath, text: string): Promise<DocId> {
  const seed = new Y.Doc();
  seeds.push(seed);
  seed.getText('source').insert(0, text);
  const created = await storage.docRegistry.createSeeded(
    name,
    attribution,
    Y.encodeStateAsUpdate(seed),
  );
  if (!created.ok) throw new Error(`create ${name} failed`);
  return created.id;
}

async function runProjection(): Promise<void> {
  clock += 30_000;
  await new SearchProjection(db, brainId).alarm();
}

async function enableAndBackfill(): Promise<void> {
  await alarmSchedulingTransaction(db, (tx) => ensureBrainFeedEnabled(tx));
  for (let pass = 0; pass < 1000; pass++) {
    const step = await runBrainFeedBackfill(db);
    if (step === undefined || step.complete) return;
  }
  throw new Error('backfill did not complete');
}

function request(overrides: Partial<BrainFeedPullRequest> = {}): BrainFeedPullRequest {
  return { consumer: `${brainId}:search:1`, role: 'search', gen: 1, after: 0, ...overrides };
}

function pull(overrides: Partial<BrainFeedPullRequest> = {}): Promise<BrainFeedPullResult> {
  return db.transaction((tx) =>
    pullBrainFeed(tx, parseBrainFeedPullRequest(request(overrides)), clock),
  );
}

async function state() {
  const value = await db.transaction((tx) => readBrainFeedState(tx));
  if (!value) throw new Error('no feed state');
  return value;
}

async function consumers() {
  return (
    await db.query<{ name: string; role: string; gen: number; acked_pos: number }>(
      'SELECT name, role, gen, acked_pos FROM brain_feed_consumers ORDER BY name',
    )
  ).rows;
}

function ok(result: BrainFeedPullResult) {
  if (result.verdict !== 'ok') throw new Error(`expected ok, got resync ${result.resyncReason}`);
  return result;
}

function lastPos(entries: readonly BrainFeedEntry[]): number {
  const last = entries.at(-1);
  if (!last) throw new Error('empty page');
  return last.pos;
}

async function tombstone(name: DocumentPath): Promise<string> {
  const created = await storage.docRegistry.create(name);
  if (!created.ok) throw new Error('create failed');
  await db.transaction((tx) => {
    tx.query('DELETE FROM lg_doc WHERE doc_id = ?', [created.id]);
    tx.query('DELETE FROM docs WHERE doc_id = ?', [created.id]);
  });
  return created.id;
}

async function subscribeSearch(): Promise<void> {
  await db.transaction((tx) =>
    subscribeBrainFeed(tx, { name: request().consumer, role: 'search', gen: 1 }),
  );
}

async function expireSearchThenSubscribe(): Promise<void> {
  clock += BRAIN_FEED_CONSUMER_TTL_MS + 1;
  ok(await pull({ consumer: `${brainId}:read:1`, role: 'read' }));
  expect((await consumers()).map((consumer) => consumer.name)).toEqual([`${brainId}:read:1`]);
  await subscribeSearch();
}

describe('verdicts', () => {
  test('a disabled feed answers resync and registers nobody', async () => {
    await createSeeded(storedDocumentPath('notes/a.md'), 'alpha');
    const result = await pull();
    expect(result).toMatchObject({
      verdict: 'resync',
      resyncReason: 'feed-disabled',
      entries: [],
      more: false,
      backfillComplete: false,
    });
    expect(await consumers()).toEqual([]);
  });

  test('a pull from zero registers the consumer and returns the joined catalog with mirror bodies', async () => {
    const docId = await createSeeded(storedDocumentPath('notes/a.md'), 'alpha body');
    await storage.docRegistry.createFolder({ path: 'archive', attribution });
    await runProjection();
    await enableAndBackfill();
    const feed = await state();

    const result = ok(await pull());
    expect(result).toMatchObject({
      feedId: feed.feedId,
      head: feed.headPos,
      backfillComplete: true,
      more: false,
    });
    expect(await consumers()).toEqual([
      { name: `${brainId}:search:1`, role: 'search', gen: 1, acked_pos: 0 },
    ]);
    const doc = result.entries.find((entry) => entry.id === docId);
    if (doc?.kind !== 'doc' || doc.removed) throw new Error('missing doc entry');
    const live = (
      await db.query<{ current_epoch: string }>('SELECT current_epoch FROM docs WHERE doc_id = ?', [
        docId,
      ])
    ).rows[0];
    expect(doc).toMatchObject({
      name: 'a.md',
      currentEpoch: live?.current_epoch,
      deletedAt: null,
      logHead: { epoch: live?.current_epoch },
    });
    expect(doc.logHead.seq).toBeGreaterThan(0);
    expect(doc.mirror?.seq).toBe(doc.logHead.seq);
    expect(doc.mirror?.chunks.map((chunk) => chunk.mdText).join('')).toContain('alpha body');
    const folder = result.entries.find(
      (entry) => entry.kind === 'folder' && !entry.removed && entry.name === 'archive',
    );
    expect(folder).toMatchObject({ parentFolderId: null, deletedAt: null });
    expect(result.entries.map((entry) => entry.pos)).toEqual(
      result.entries.map((entry) => entry.pos).toSorted((a, b) => a - b),
    );
  });

  test('a mirror left from an earlier epoch is the stored mirror, never the live one', async () => {
    const docId = await createSeeded(storedDocumentPath('notes/a.md'), 'alpha body');
    await runProjection();
    await enableAndBackfill();
    const mirrored = (
      await db.query<{ epoch: string }>('SELECT epoch FROM doc_md_heads WHERE doc_id = ?', [docId])
    ).rows[0]?.epoch;
    await db.query("UPDATE docs SET current_epoch = 'a-later-epoch' WHERE doc_id = ?", [docId]);

    const doc = ok(await pull()).entries.find((entry) => entry.id === docId);
    if (doc?.kind !== 'doc' || doc.removed) throw new Error('missing doc entry');
    expect(mirrored).toBeDefined();
    expect(doc.currentEpoch).toBe('a-later-epoch');
    expect(doc.mirror).toBeNull();
    expect(doc.stored.mirror).toMatchObject({ epoch: mirrored });
  });

  test('a continuing pull acknowledges the previous page and returns ok', async () => {
    for (const path of ['a.md', 'b.md', 'c.md'])
      await storage.docRegistry.create(storedDocumentPath(path));
    await enableAndBackfill();
    const first = ok(await pull({ limit: 2 }));
    expect(first.entries).toHaveLength(2);
    expect(first.more).toBe(true);
    const second = ok(await pull({ after: lastPos(first.entries), feedId: first.feedId }));
    expect(second.entries).toHaveLength(1);
    expect(second.more).toBe(false);
    expect((await consumers())[0]?.acked_pos).toBe(lastPos(first.entries));
  });

  test('a changed feed id, a position past the head and an unknown consumer each answer resync', async () => {
    await storage.docRegistry.create(storedDocumentPath('a.md'));
    await enableAndBackfill();
    const first = ok(await pull());
    const after = lastPos(first.entries);

    expect(await pull({ after, feedId: 'another-feed' })).toMatchObject({
      verdict: 'resync',
      resyncReason: 'feed-changed',
      entries: [],
    });
    expect(await pull({ after })).toMatchObject({ resyncReason: 'feed-changed' });
    expect(await pull({ after: first.head + 5, feedId: first.feedId })).toMatchObject({
      verdict: 'resync',
      resyncReason: 'head-behind',
    });
    expect(
      await pull({ after, feedId: first.feedId, consumer: `${brainId}:search:9` }),
    ).toMatchObject({ verdict: 'resync', resyncReason: 'unregistered' });
    expect(await pull({ after, feedId: first.feedId, gen: 2 })).toMatchObject({
      verdict: 'resync',
      resyncReason: 'unregistered',
    });
    expect(ok(await pull({ after, feedId: first.feedId })).entries).toEqual([]);
  });

  test('rotation drops the registry so a consumer of the old feed resyncs and rebuilds from zero', async () => {
    await storage.docRegistry.create(storedDocumentPath('a.md'));
    await enableAndBackfill();
    const first = ok(await pull());
    await db.transaction((tx) => rotateBrainFeed(tx));
    expect(await pull({ after: lastPos(first.entries), feedId: first.feedId })).toMatchObject({
      verdict: 'resync',
      resyncReason: 'unregistered',
    });
    const rebuilt = ok(await pull());
    expect(rebuilt.feedId).not.toBe(first.feedId);
    expect(rebuilt.backfillComplete).toBe(false);
  });

  test('a consumer that expired and then subscribed resumes while its cursor remains above the prune floor', async () => {
    await storage.docRegistry.create(storedDocumentPath('a.md'));
    await enableAndBackfill();
    const first = ok(await pull());
    await expireSearchThenSubscribe();
    expect(await pull({ after: first.head, feedId: first.feedId })).toMatchObject({
      verdict: 'ok',
      entries: [],
    });
    expect(await consumers()).toContainEqual(
      expect.objectContaining({ name: request().consumer, acked_pos: first.head }),
    );
  });

  test('expiry drops a stale consumer without a subscription and keeps the subscribed one beside it', async () => {
    await storage.docRegistry.create(storedDocumentPath('a.md'));
    await enableAndBackfill();
    const first = ok(await pull());
    ok(await pull({ consumer: `${brainId}:read:1`, role: 'read' }));
    await subscribeSearch();
    clock += BRAIN_FEED_CONSUMER_TTL_MS + 1;
    ok(await pull({ after: first.head, feedId: first.feedId }));
    expect((await consumers()).map((consumer) => consumer.name)).toEqual([request().consumer]);
  });

  test('a consumer that expired and then subscribed below the prune floor must rebuild', async () => {
    await storage.docRegistry.create(storedDocumentPath('a.md'));
    await enableAndBackfill();
    const first = ok(await pull());
    await expireSearchThenSubscribe();
    await db.query(
      'UPDATE brain_feed_state SET head_pos = head_pos + 2, prune_floor = head_pos + 1',
    );
    expect(await pull({ after: first.head, feedId: first.feedId })).toMatchObject({
      verdict: 'resync',
      resyncReason: 'below-prune-floor',
    });
  });

  test('a consumer pulling from below the prune floor and its own acknowledgement resyncs, and its pull from zero is exempt', async () => {
    await storage.docRegistry.create(storedDocumentPath('kept.md'));
    await enableAndBackfill();
    const start = ok(await pull());
    const startPos = lastPos(start.entries);
    await tombstone(storedDocumentPath('gone-1.md'));
    await tombstone(storedDocumentPath('gone-2.md'));
    const caughtUp = ok(await pull({ after: startPos, feedId: start.feedId }));
    expect(caughtUp.entries.every((entry) => entry.removed)).toBe(true);
    const head = lastPos(caughtUp.entries);
    ok(await pull({ after: head, feedId: start.feedId }));
    expect((await state()).pruneFloor).toBe(head);

    expect(await pull({ after: startPos, feedId: start.feedId })).toMatchObject({
      verdict: 'resync',
      resyncReason: 'below-prune-floor',
    });

    const fromZero = ok(await pull({ limit: 1 }));
    expect(fromZero.entries.map((entry) => entry.removed)).toEqual([false]);
    expect(lastPos(fromZero.entries)).toBeLessThan(head);
    const rest = ok(await pull({ after: lastPos(fromZero.entries), feedId: start.feedId }));
    expect(rest.entries).toEqual([]);
    expect(rest.more).toBe(false);
  });
});

describe('page limits', () => {
  test('the entry limit ends a page and the next pull continues after it', async () => {
    for (const path of ['a.md', 'b.md', 'c.md', 'd.md', 'e.md'])
      await storage.docRegistry.create(storedDocumentPath(path));
    await enableAndBackfill();
    const seen: string[] = [];
    let page = ok(await pull({ limit: 2 }));
    seen.push(...page.entries.map((entry) => entry.id));
    while (page.more) {
      expect(page.entries).toHaveLength(2);
      page = ok(await pull({ limit: 2, after: lastPos(page.entries), feedId: page.feedId }));
      seen.push(...page.entries.map((entry) => entry.id));
    }
    expect(new Set(seen).size).toBe(5);
  });

  test('the byte budget ends a page before a body that would overflow it and always ships the first body', async () => {
    const big = 'x'.repeat(4000);
    await createSeeded(storedDocumentPath('one.md'), `${big}1`);
    await createSeeded(storedDocumentPath('two.md'), `${big}2`);
    await createSeeded(storedDocumentPath('three.md'), `${big}3`);
    await runProjection();
    await enableAndBackfill();

    const first = ok(await pull({ maxBytes: 100 }));
    expect(first.entries).toHaveLength(1);
    expect(first.more).toBe(true);
    const only = first.entries[0];
    if (only?.kind !== 'doc' || only.removed || !only.mirror) throw new Error('expected a body');
    expect(only.mirror.totalBytes).toBeGreaterThan(100);
    expect(first.bodyBytes).toBe(only.mirror.totalBytes);

    const second = ok(
      await pull({ maxBytes: 9000, after: lastPos(first.entries), feedId: first.feedId }),
    );
    expect(second.entries).toHaveLength(2);
    expect(second.more).toBe(false);
    for (const entry of second.entries) {
      if (entry.kind !== 'doc' || entry.removed) throw new Error('expected a doc');
      expect(entry.mirror?.chunks.map((chunk) => chunk.mdText).join('')).toContain(big);
    }
  });

  test('a document without a mirror at its current epoch says so', async () => {
    const docId = await createSeeded(storedDocumentPath('plain.md'), 'body');
    await runProjection();
    await db.query('DELETE FROM doc_md_heads WHERE doc_id = ?', [docId]);
    await enableAndBackfill();
    const entry = ok(await pull()).entries.find((candidate) => candidate.id === docId);
    expect(entry).toMatchObject({ kind: 'doc', removed: false, mirror: null });
  });

  test('a document whose mirror lags its log head ships the older mirror beside the newer head', async () => {
    const seed = new Y.Doc();
    seeds.push(seed);
    seed.getText('source').insert(0, 'first body');
    const created = await storage.docRegistry.createSeeded(
      storedDocumentPath('lagging.md'),
      attribution,
      Y.encodeStateAsUpdate(seed),
    );
    if (!created.ok) throw new Error('create lagging failed');
    await runProjection();
    const epoch = (
      await db.query<{ current_epoch: string }>('SELECT current_epoch FROM docs WHERE doc_id = ?', [
        created.id,
      ])
    ).rows[0]?.current_epoch;
    if (epoch === undefined) throw new Error('no epoch');
    const before = Y.encodeStateVector(seed);
    const text = seed.getText('source');
    text.delete(0, text.length);
    text.insert(0, 'second body');
    await storage.transactCanonical((tx) => {
      appendLogUpdate(tx, {
        docId: parseDocId(created.id),
        epoch,
        bytes: Y.encodeStateAsUpdate(seed, before),
        principal: 'file-system',
        session: 'filesync',
        brainId,
        actorTimestamp: clock,
      });
    });
    await enableAndBackfill();

    const entry = ok(await pull()).entries.find((candidate) => candidate.id === created.id);
    expect(entry).toMatchObject({
      kind: 'doc',
      removed: false,
      name: 'lagging.md',
      currentEpoch: epoch,
      logHead: { epoch, seq: 2 },
      mirror: {
        epoch,
        seq: 1,
        totalBytes: 10,
        chunks: [{ index: 0, mdText: 'first body', overlap: '' }],
      },
    });
  });

  test('a hard-deleted entity arrives as a removed entry', async () => {
    await enableAndBackfill();
    const gone = await tombstone(storedDocumentPath('gone.md'));
    expect(ok(await pull()).entries).toEqual([
      { kind: 'doc', id: gone, pos: 2, stampedAt: expect.any(Number), removed: true },
    ]);
  });
});

describe('links', () => {
  test('a link travels as its own symlink entry with its target, from backfill and on each change', async () => {
    await storage.docRegistry.createFolder({ path: 'docs', attribution });
    const created = await storage.docRegistry.createSymlink({
      path: 'notes',
      target: 'docs',
      attribution,
    });
    if (!created.ok) throw new Error(`link failed: ${created.reason}`);
    const { symlinkId } = created.record;
    await enableAndBackfill();
    const first = ok(await pull());
    const { feedId } = first;
    const fromZero = first.entries.filter((entry) => entry.kind === 'symlink');
    expect(fromZero).toEqual([
      {
        kind: 'symlink',
        id: symlinkId,
        pos: expect.any(Number),
        stampedAt: expect.any(Number),
        removed: false,
        name: 'notes',
        parentFolderId: null,
        target: 'docs',
        targetKind: 'folder',
        deletedAt: null,
        updatedAt: expect.any(Number),
      },
    ]);
    const head = (await state()).headPos;
    clock += 1_000;
    const removed = await storage.docRegistry.removeSymlink({ path: 'notes', attribution });
    expect(removed.ok).toBe(true);
    const after = ok(await pull({ after: head, feedId }));
    expect(after.entries).toEqual([
      expect.objectContaining({
        kind: 'symlink',
        id: symlinkId,
        removed: false,
        deletedAt: clock,
      }),
    ]);
    await db.query('DELETE FROM catalog_events WHERE symlink_id = ?', [symlinkId]);
    await db.query('DELETE FROM symlinks WHERE symlink_id = ?', [symlinkId]);
    const purged = ok(await pull({ after: (await state()).headPos - 1, feedId }));
    expect(purged.entries).toEqual([
      {
        kind: 'symlink',
        id: symlinkId,
        pos: expect.any(Number),
        stampedAt: expect.any(Number),
        removed: true,
      },
    ]);
  });
});

describe('a catalog row missing a required column', () => {
  async function loosen(table: 'docs' | 'assets', column: string, id: string): Promise<void> {
    await db.query(`ALTER TABLE ${table} RENAME TO ${table}_strict`);
    await db.query(`CREATE TABLE ${table} AS SELECT * FROM ${table}_strict`);
    await db.query(
      `UPDATE ${table} SET ${column} = NULL WHERE ${table === 'docs' ? 'doc_id' : 'asset_id'} = ?`,
      [id],
    );
  }

  test('a page without its current epoch fails the pull instead of arriving as removed', async () => {
    const id = await createSeeded(storedDocumentPath('page.md'), 'body');
    await enableAndBackfill();
    await loosen('docs', 'current_epoch', id);
    await expect(pull()).rejects.toThrow(`brain feed doc ${id} has no current_epoch`);
  });

  test('a file without its digest fails the pull instead of arriving as removed', async () => {
    const asset = await storage.docRegistry.createAsset({
      folder: '',
      filename: 'pic.png',
      ext: '.png',
      sha256: 'ab'.repeat(32),
      byteLength: 3,
      contentType: 'image/png',
      uploadedBy: 'tester',
      uploadedVia: 'feed-pull-test',
      now: new Date(clock),
    });
    if (!asset.ok) throw new Error('seeding the asset failed');
    await enableAndBackfill();
    await loosen('assets', 'sha256', asset.record.assetId);
    await expect(pull()).rejects.toThrow(`brain feed asset ${asset.record.assetId} has no sha256`);
  });
});

describe('pruning', () => {
  test('with consumers, tombstones are pruned only below the lowest acknowledgement', async () => {
    await storage.docRegistry.create(storedDocumentPath('kept.md'));
    await enableAndBackfill();
    const slow = ok(await pull({ consumer: 'slow' }));
    const fast = ok(await pull({ consumer: 'fast' }));
    await tombstone(storedDocumentPath('first.md'));
    await tombstone(storedDocumentPath('second.md'));
    const fastPage = ok(
      await pull({ consumer: 'fast', after: lastPos(fast.entries), feedId: fast.feedId }),
    );
    ok(await pull({ consumer: 'fast', after: lastPos(fastPage.entries), feedId: fast.feedId }));
    expect((await db.query('SELECT 1 FROM brain_feed WHERE deleted = 1')).rows).toHaveLength(2);

    const slowPage = ok(
      await pull({ consumer: 'slow', limit: 1, after: lastPos(slow.entries), feedId: slow.feedId }),
    );
    ok(await pull({ consumer: 'slow', after: lastPos(slowPage.entries), feedId: slow.feedId }));
    expect((await db.query('SELECT 1 FROM brain_feed WHERE deleted = 1')).rows).toHaveLength(1);
    expect((await state()).pruneFloor).toBe(lastPos(slowPage.entries));
  });

  async function idleSearchWhileReaderAdvances(
    subscribed: 'throughout' | 'after-expiry',
    change: () => Promise<unknown>,
  ) {
    await storage.docRegistry.create(storedDocumentPath('kept.md'));
    await enableAndBackfill();
    const search = ok(await pull());
    if (subscribed === 'throughout') await subscribeSearch();
    clock += BRAIN_FEED_CONSUMER_TTL_MS + 1;
    const reader = { consumer: `${brainId}:read:1`, role: 'read' as const };
    ok(await pull(reader));
    if (subscribed === 'after-expiry') await subscribeSearch();
    await change();
    const readerPage = ok(await pull({ ...reader, after: search.head, feedId: search.feedId }));
    ok(await pull({ ...reader, after: readerPage.head, feedId: search.feedId }));
    expect((await consumers()).map((consumer) => consumer.name)).toEqual(
      subscribed === 'throughout' ? [reader.consumer, request().consumer] : [reader.consumer],
    );
    return pull({ after: search.head, feedId: search.feedId });
  }

  test('a reader passing only live changes leaves an idle subscribed consumer able to continue', async () => {
    const result = await idleSearchWhileReaderAdvances('throughout', async () => {
      await storage.docRegistry.create(storedDocumentPath('edited-1.md'));
      await storage.docRegistry.create(storedDocumentPath('edited-2.md'));
    });
    expect(ok(result).entries.map((entry) => entry.removed)).toEqual([false, false]);
    expect((await state()).pruneFloor).toBe(0);
  });

  test('an idle subscribed consumer stays registered past the expiry, so a reader passing a deletion leaves it to that consumer', async () => {
    const result = await idleSearchWhileReaderAdvances('throughout', async () => {
      await storage.docRegistry.create(storedDocumentPath('edited.md'));
      await tombstone(storedDocumentPath('gone.md'));
    });
    expect(ok(result).entries.map((entry) => entry.removed)).toEqual([false, true]);
  });

  test('a consumer that expired while unsubscribed rebuilds after a reader prunes a deletion it missed', async () => {
    const result = await idleSearchWhileReaderAdvances('after-expiry', async () => {
      await storage.docRegistry.create(storedDocumentPath('edited.md'));
      await tombstone(storedDocumentPath('gone.md'));
    });
    expect(result).toMatchObject({ verdict: 'resync', resyncReason: 'below-prune-floor' });
  });

  test('the floor stops at the last pruned tombstone, so an expired consumer past it continues', async () => {
    await storage.docRegistry.create(storedDocumentPath('kept.md'));
    await enableAndBackfill();
    const search = ok(await pull());
    await tombstone(storedDocumentPath('gone.md'));
    const throughTombstone = ok(await pull({ after: search.head, feedId: search.feedId }));
    const tombstonePos = lastPos(throughTombstone.entries);
    clock += BRAIN_FEED_CONSUMER_TTL_MS + 1;
    await storage.docRegistry.create(storedDocumentPath('edited.md'));
    const reader = { consumer: `${brainId}:read:1`, role: 'read' as const };
    const readerStart = ok(await pull(reader));
    await subscribeSearch();
    ok(await pull({ ...reader, after: readerStart.head, feedId: search.feedId }));
    expect((await state()).pruneFloor).toBe(tombstonePos);

    const resumed = ok(await pull({ after: tombstonePos, feedId: search.feedId }));
    expect(resumed.entries.map((entry) => entry.removed)).toEqual([false]);
  });

  test('a prune reads only tombstones, whatever the live rows below the acknowledgement', async () => {
    const plans = await Promise.all(
      [LAST_PRUNABLE_TOMBSTONE_SQL, PRUNE_TOMBSTONES_SQL].map(async (sql) =>
        (await db.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, [0, 1])).rows.map(
          (row) => row.detail,
        ),
      ),
    );
    expect(plans).toEqual([
      [
        'SEARCH brain_feed USING COVERING INDEX brain_feed_tombstone_pos (feed_pos>? AND feed_pos<?)',
      ],
      ['SEARCH brain_feed USING INDEX brain_feed_tombstone_pos (feed_pos>? AND feed_pos<?)'],
    ]);
  });

  test('the size read reports the rows, tombstones and consumers that pruning keeps', async () => {
    await storage.docRegistry.create(storedDocumentPath('kept.md'));
    await enableAndBackfill();
    await tombstone(storedDocumentPath('gone.md'));
    ok(await pull());
    expect(await db.transaction((tx) => readBrainFeedSize(tx))).toEqual({
      headPos: (await state()).headPos,
      pruneFloor: 0,
      rows: 2,
      tombstones: 1,
      consumers: 1,
    });
  });
});

test('a consumer replaying the feed with pulls converges on the live catalog and mirror versions', async () => {
  await storage.docRegistry.createFolder({ path: 'f', attribution });
  const kept = await createSeeded(storedDocumentPath('f/kept.md'), 'kept body');
  const edited = await createSeeded(storedDocumentPath('edited.md'), 'first body');
  await runProjection();
  await enableAndBackfill();
  const replica = new Map<string, BrainFeedEntry>();
  let feedId: string | undefined;
  let after = 0;
  const drain = async () => {
    for (;;) {
      const page = ok(await pull({ after, limit: 2, ...(feedId ? { feedId } : {}) }));
      feedId = page.feedId;
      for (const entry of page.entries) {
        if (entry.removed) replica.delete(`${entry.kind}:${entry.id}`);
        else replica.set(`${entry.kind}:${entry.id}`, entry);
        after = entry.pos;
      }
      if (!page.more) return page;
    }
  };
  await drain();
  await tombstone(storedDocumentPath('short-lived.md'));
  await storage.docRegistry.rename({
    scope: 'doc',
    from: storedDocumentPath('f/kept.md'),
    to: storedDocumentPath('moved.md'),
    attribution,
  });
  await storage.docRegistry.createAsset({
    folder: 'f',
    filename: 'map.png',
    ext: '.png',
    sha256: 'ab'.repeat(32),
    byteLength: 3,
    contentType: 'image/png',
    uploadedBy: 'tester',
    uploadedVia: 'feed-pull-test',
    now: new Date(clock),
  });
  await storage.docRegistry.delete({
    scope: 'doc',
    path: storedDocumentPath('edited.md'),
    attribution,
  });
  const last = await drain();
  expect(last.head).toBe((await state()).headPos);

  const live = (
    await db.query<{ kind: string; id: string; name: string; deleted_at: number | null }>(
      `SELECT 'doc' AS kind, doc_id AS id, name, deleted_at FROM docs
       UNION ALL SELECT 'folder', folder_id, name, deleted_at FROM folders
       UNION ALL SELECT 'asset', asset_id, name, deleted_at FROM assets`,
    )
  ).rows;
  expect(new Set(replica.keys())).toEqual(new Set(live.map((row) => `${row.kind}:${row.id}`)));
  for (const row of live) {
    expect(replica.get(`${row.kind}:${row.id}`)).toMatchObject({
      name: row.name,
      deletedAt: row.deleted_at,
    });
  }
  const moved = replica.get(`doc:${kept}`);
  expect(moved).toMatchObject({ name: 'moved.md', parentFolderId: null });
  expect(replica.get(`doc:${edited}`)).toMatchObject({ deletedAt: expect.any(Number) });
});

describe('request parsing', () => {
  test('defaults the limit and byte budget and clamps them to their ceilings', () => {
    expect(parseBrainFeedPullRequest({ consumer: 'c', role: 'search', gen: 1, after: 0 })).toEqual({
      consumer: 'c',
      role: 'search',
      gen: 1,
      after: 0,
      limit: 256,
      maxBytes: 2 * 1024 * 1024,
    });
    expect(
      parseBrainFeedPullRequest({
        consumer: 'c',
        role: 'search',
        gen: 1,
        after: 3,
        feedId: 'f',
        limit: 100_000,
        maxBytes: 1e12,
      }),
    ).toMatchObject({ limit: 1024, maxBytes: 8 * 1024 * 1024, feedId: 'f' });
  });

  test.each([
    [null],
    [{ role: 'search', gen: 1, after: 0 }],
    [{ consumer: '', role: 'search', gen: 1, after: 0 }],
    [{ consumer: 'c', role: 'Search', gen: 1, after: 0 }],
    [{ consumer: 'c', role: 'search', gen: -1, after: 0 }],
    [{ consumer: 'c', role: 'search', gen: 1, after: 1.5 }],
    [{ consumer: 'c', role: 'search', gen: 1, after: 0, limit: 0 }],
    [{ consumer: 'c', role: 'search', gen: 1, after: 0, feedId: '' }],
  ])('refuses %j', (input) => {
    expect(() => parseBrainFeedPullRequest(input)).toThrow(TypeError);
  });
});

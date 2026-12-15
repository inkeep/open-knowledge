import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { getMetrics } from '@inkeep/openknowledge-server/storage-runtime';
import { expect, test } from 'vitest';
import {
  attribution,
  close,
  createPage,
  diskFull,
  drain,
  edges,
  failingEdgeWrites,
  failingStatements,
  fx,
  mirrorAll,
  opaqueRuntimeError,
  open,
  pending,
  queued,
  queueState,
  rows,
  seedBigFolder,
  seedHub,
  useQueueFixture,
  waiting,
} from './queue.test-helper.ts';
import {
  LINK_CHUNK_STUCK_EVENT,
  LINK_RESOLVE_MAX_ATTEMPTS,
  LINK_SOURCE_QUARANTINED_EVENT,
  linkResolveQueueDueQuery,
  rearmParkedLinkWork,
  runLinkResolveQueue,
  stuckLinkChunks,
} from './queue.ts';

useQueueFixture();

async function alarmDue(): Promise<number | null> {
  const [row] = await rows<{ due: number | null }>(
    `SELECT MIN(due) AS due FROM (${linkResolveQueueDueQuery().due})`,
  );
  return row?.due ?? null;
}

async function quarantinedSources(): Promise<number> {
  const [row] = await rows<{ sources: number }>(
    'SELECT count(*) AS sources FROM link_resolve_queue WHERE attempts >= ?',
    [LINK_RESOLVE_MAX_ATTEMPTS],
  );
  return row?.sources ?? 0;
}

async function restart(): Promise<number> {
  return fx.db.transaction((tx) => rearmParkedLinkWork(tx, fx.clock), { mode: 'immediate' });
}

test('a source that keeps failing backs off, is quarantined after 8 attempts with no further wake, stays queued, and resolves on the next restart once fixed', async () => {
  await seedHub();
  const [broken] = await rows<{ id: number; links: string }>(
    "SELECT id, links FROM lg_doc WHERE name = 'refs/r-007.md'",
  );
  await fx.db.query("UPDATE lg_doc SET links = 'not json' WHERE name = 'refs/r-007.md'");
  const resolvedToHub = () =>
    rows(
      "SELECT count(*) AS resolved FROM lg_edge WHERE target = 'hub.md' AND target_id IS NOT NULL",
    );
  const quarantinedBefore = getMetrics().linkResolveQuarantinedSources;

  expect(await drain()).toEqual([
    {
      kind: 'resolved',
      batch: 250,
      deferred: 1,
      quarantined: 0,
      queue: 51,
      oldest: 1_800_000_000_000,
    },
    {
      kind: 'resolved',
      batch: 50,
      deferred: 0,
      quarantined: 0,
      queue: 1,
      oldest: 1_800_000_000_000,
    },
  ]);
  expect(fx.batchLogs[0]).toMatchObject({
    message: 'link re-resolution batch',
    batch: 250,
    deferred: 1,
    quarantined: 0,
    queue: 51,
    oldest: 1_800_000_000_000,
  });
  expect(await resolvedToHub()).toEqual([{ resolved: 299 }]);
  expect(await queueState()).toEqual({ queued: 1, pendingKeys: null });
  expect(await waiting()).toEqual({ pending: true, wait: 'resolve-queue' });

  for (let attempt = 2; attempt <= 8; attempt++) {
    fx.clock += 300_000;
    await drain();
  }

  const sourceFailures = fx.warnLogs;
  expect(sourceFailures.every((log) => log.err !== undefined)).toBe(true);
  expect(
    sourceFailures.map(({ err: _, ...log }) => [log.message, log.attempts, log.retryAfterMs]),
  ).toEqual([
    ['link re-resolution could not re-resolve a source and retries it later', 1, 1_000],
    ['link re-resolution could not re-resolve a source and retries it later', 2, 2_000],
    ['link re-resolution could not re-resolve a source and retries it later', 3, 4_000],
    ['link re-resolution could not re-resolve a source and retries it later', 4, 8_000],
    ['link re-resolution could not re-resolve a source and retries it later', 5, 16_000],
    ['link re-resolution could not re-resolve a source and retries it later', 6, 32_000],
    ['link re-resolution could not re-resolve a source and retries it later', 7, 64_000],
    [
      'link re-resolution quarantined a source after repeated failures; it keeps its last link rows and is retried only when the brain restarts',
      8,
      undefined,
    ],
  ]);
  expect(sourceFailures.every((log) => log.sourceId === broken?.id)).toBe(true);
  expect(sourceFailures.map((log) => log.event)).toEqual([
    ...Array(7).fill(undefined),
    LINK_SOURCE_QUARANTINED_EVENT,
  ]);
  expect(sourceFailures[7]).toMatchObject({
    docId: expect.any(String),
    brainId: expect.any(String),
  });
  expect(getMetrics().linkResolveQuarantinedSources - quarantinedBefore).toBe(1);
  expect(await queueState()).toEqual({ queued: 1, pendingKeys: null });
  expect(await waiting()).toEqual({ pending: false, wait: null });
  expect(await quarantinedSources()).toBe(1);

  expect(await alarmDue()).toBeNull();

  await fx.db.query('UPDATE lg_doc SET links = ? WHERE id = ?', [broken?.links, broken?.id]);
  fx.clock += 30 * 86_400_000;

  expect(await drain()).toEqual([]);
  expect(await queueState()).toEqual({ queued: 1, pendingKeys: null });

  expect(await restart()).toBe(1);
  expect(await alarmDue()).toBe(fx.clock);
  await drain();

  expect(await queueState()).toEqual({ queued: 0, pendingKeys: null });
  expect(await resolvedToHub()).toEqual([{ resolved: 300 }]);
  expect(await waiting()).toEqual({ pending: false, wait: null });
});

test('a pending chunk that fails to expand is kept and retried, never dropped', async () => {
  await seedBigFolder(400);
  await fx.storage.docRegistry.rename({
    scope: 'subtree',
    from: 'big',
    to: 'archive/big',
    attribution,
  });
  await fx.db.query("UPDATE link_resolve_pending SET items = 'not json'");

  const failed = await runLinkResolveQueue(fx.db, { budgetMs: 0 });

  expect(failed.steps).toEqual([
    {
      kind: 'expansion-deferred',
      chunkId: 1,
      chunkKind: 'keys',
      attempts: 1,
      retryAfterMs: 1_000,
    },
  ]);
  expect(await rows('SELECT count(*) AS queued FROM link_resolve_queue')).toEqual([
    { queued: 400 },
  ]);
  expect(await rows('SELECT chunk_id, attempts FROM link_resolve_pending')).toEqual([
    { chunk_id: 1, attempts: 1 },
  ]);
  expect(await pending()).toBe(true);
});

test('a pending chunk that keeps failing to expand stops retrying after 8 attempts, is reported once, stays pending, and is retried on restart', async () => {
  await seedBigFolder(400);
  await fx.storage.docRegistry.rename({
    scope: 'subtree',
    from: 'big',
    to: 'archive/big',
    attribution,
  });
  await fx.db.query("UPDATE link_resolve_pending SET items = 'not json'");
  const stuckBefore = getMetrics().linkResolveStuckChunks;
  const stopped =
    'link re-resolution stopped retrying a pending chunk that keeps failing to expand; it stays pending until the brain restarts and readiness keeps refusing';

  const attempts: number[] = [];
  const counted: number[] = [];
  const stuck: number[] = [];
  for (let failure = 1; failure <= 9; failure++) {
    const pass = await runLinkResolveQueue(fx.db, { budgetMs: 0 });
    for (const step of pass.steps)
      if (step.kind === 'expansion-deferred') attempts.push(step.attempts);
    counted.push(getMetrics().linkResolveStuckChunks - stuckBefore);
    stuck.push(await fx.db.transaction((tx) => stuckLinkChunks(tx)));
    fx.clock += 300_000;
  }

  expect(attempts).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  expect(counted).toEqual([0, 0, 0, 0, 0, 0, 0, 1, 1]);
  expect(stuck).toEqual([0, 0, 0, 0, 0, 0, 0, 1, 1]);
  expect(fx.warnLogs.map((log) => [log.message, log.event])).toEqual([
    ...Array(7).fill([
      'link re-resolution could not expand pending keys and retries them later',
      undefined,
    ]),
    [stopped, LINK_CHUNK_STUCK_EVENT],
  ]);
  expect(fx.warnLogs[7]).toMatchObject({
    chunkId: 1,
    chunkKind: 'keys',
    brainId: expect.any(String),
  });
  await drain();
  expect(await rows('SELECT count(*) AS queued FROM link_resolve_queue')).toEqual([{ queued: 0 }]);
  expect(await alarmDue()).toBeNull();
  expect(await waiting()).toEqual({ pending: true, wait: 'resolve-queue' });

  expect(await restart()).toBe(1);
  const retried = await runLinkResolveQueue(fx.db, { budgetMs: 0 });

  expect(retried.steps).toEqual([
    { kind: 'expansion-deferred', chunkId: 1, chunkKind: 'keys', attempts: 9 },
  ]);
  expect(fx.warnLogs.slice(8).map((log) => [log.message, log.event])).toEqual([
    [stopped, undefined],
  ]);
  expect(getMetrics().linkResolveStuckChunks - stuckBefore).toBe(1);
  expect(await rows('SELECT chunk_id, attempts FROM link_resolve_pending')).toEqual([
    { chunk_id: 1, attempts: 9 },
  ]);
  expect(await alarmDue()).toBeNull();
  expect(await waiting()).toEqual({ pending: true, wait: 'resolve-queue' });
});

test('deleting a queued page removes it from the queue, so a quarantined page no longer waits', async () => {
  await seedHub();
  await fx.db.query("UPDATE lg_doc SET links = 'not json' WHERE name = 'refs/r-007.md'");
  await drain();
  for (let attempt = 2; attempt <= 8; attempt++) {
    fx.clock += 300_000;
    await drain();
  }
  expect(await waiting()).toEqual({ pending: false, wait: null });

  const deleted = await fx.storage.docRegistry.delete({
    scope: 'doc',
    path: storedDocumentPath('refs/r-007.md'),
    attribution,
  });

  expect(deleted.ok).toBe(true);
  expect(await queueState()).toEqual({ queued: 0, pendingKeys: null });
  expect(await waiting()).toEqual({ pending: false, wait: null });
});

test('a re-resolution that throws inside a catalog change rolls back its link writes, commits the change and keeps the sources queued', async () => {
  await createPage(storedDocumentPath('notes/a.md'), '# A\n\nSee [[ghost]].\n');
  await createPage(storedDocumentPath('notes/b.md'), '# B\n\nSee [[ghost]].\n');
  await mirrorAll();
  await fx.db.query("UPDATE lg_doc SET links = 'not json' WHERE name = 'notes/b.md'");

  await createPage(storedDocumentPath('ghost.md'), '# Ghost\n');

  expect(await rows("SELECT name FROM lg_doc WHERE name = 'ghost.md'")).toEqual([
    { name: 'ghost.md' },
  ]);
  expect(await queued()).toEqual(['notes/a.md', 'notes/b.md']);
  expect(await edges('notes/a.md')).toEqual([{ target: 'ghost', resolved: null }]);
  expect(fx.warnLogs.map(({ err: _, ...log }) => log)).toEqual([
    {
      message:
        'link re-resolution left a catalog change queued for the alarm after an inline failure',
      sources: 2,
    },
  ]);
});

test('a storage error inside the inline re-resolution still fails the catalog change', async () => {
  await createPage(storedDocumentPath('notes/a.md'), '# A\n\nSee [[ghost]].\n');
  await mirrorAll();
  await close();
  await open((inner) =>
    failingEdgeWrites(
      inner,
      () =>
        new Error('edge writes refused', {
          cause: Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' }),
        }),
    ),
  );

  await expect(createPage(storedDocumentPath('ghost.md'), '# Ghost\n')).rejects.toThrow(
    'edge writes refused',
  );

  expect(await rows("SELECT name FROM lg_doc WHERE name = 'ghost.md'")).toEqual([]);
  expect(await rows("SELECT name FROM docs WHERE name = 'ghost.md'")).toEqual([]);
  expect(await queued()).toEqual([]);
});

test('a storage failure during an alarm pass fails the pass and spends no source attempts', async () => {
  await seedHub();
  const queueRows = () =>
    rows('SELECT source_id, attempts, available_at FROM link_resolve_queue ORDER BY source_id');
  const before = await queueRows();

  await expect(
    runLinkResolveQueue(failingEdgeWrites(fx.db, diskFull), {
      budgetMs: Number.POSITIVE_INFINITY,
    }),
  ).rejects.toThrow('database or disk is full');

  expect(before).toHaveLength(300);
  expect(await queueRows()).toEqual(before);
  expect(await quarantinedSources()).toBe(0);
});

test('two pages with unreadable stored links in one batch are each charged an attempt', async () => {
  await seedHub();
  await fx.db.query(
    "UPDATE lg_doc SET links = 'not json' WHERE name IN ('refs/r-007.md', 'refs/r-123.md')",
  );

  const pass = await runLinkResolveQueue(fx.db, { budgetMs: Number.POSITIVE_INFINITY });

  expect(pass.steps[0]).toMatchObject({
    kind: 'resolved',
    batch: 250,
    deferred: 2,
    quarantined: 0,
  });
  expect(
    await rows(
      `SELECT d.name, q.attempts FROM link_resolve_queue q JOIN lg_doc d ON d.id = q.source_id
        ORDER BY d.name`,
    ),
  ).toEqual([
    { name: 'refs/r-007.md', attempts: 1 },
    { name: 'refs/r-123.md', attempts: 1 },
  ]);
});

test('stored links that parse but are not occurrences are charged to their page like unreadable ones', async () => {
  await seedHub();
  await fx.db.query(`UPDATE lg_doc SET links = '{"form":0}' WHERE name = 'refs/r-007.md'`);
  await fx.db.query(`UPDATE lg_doc SET links = '[[9,"hub",null]]' WHERE name = 'refs/r-123.md'`);

  const pass = await runLinkResolveQueue(fx.db, { budgetMs: Number.POSITIVE_INFINITY });

  expect(pass.steps[0]).toMatchObject({ kind: 'resolved', batch: 250, deferred: 2 });
  expect(fx.warnLogs.map((log) => (log.err as { name?: string } | undefined)?.name)).toEqual([
    'UnreadableLinkStateError',
    'UnreadableLinkStateError',
  ]);
});

test('an error that is not a page fault fails the alarm pass and charges no source', async () => {
  await seedHub();
  const queueRows = () =>
    rows('SELECT source_id, attempts, available_at FROM link_resolve_queue ORDER BY source_id');
  const before = await queueRows();

  await expect(
    runLinkResolveQueue(failingEdgeWrites(fx.db, opaqueRuntimeError), {
      budgetMs: Number.POSITIVE_INFINITY,
    }),
  ).rejects.toThrow('internal error; reference');

  expect(before).toHaveLength(300);
  expect(await queueRows()).toEqual(before);
  expect(await quarantinedSources()).toBe(0);
});

test('an error that is not a page fault while expanding a pending chunk fails the pass and charges no chunk', async () => {
  await seedBigFolder(400);
  await fx.storage.docRegistry.rename({
    scope: 'subtree',
    from: 'big',
    to: 'archive/big',
    attribution,
  });
  const chunks = () => rows('SELECT chunk_id, attempts, available_at FROM link_resolve_pending');
  const before = await chunks();

  await expect(
    runLinkResolveQueue(
      failingStatements(
        fx.db,
        /^\s*INSERT OR IGNORE INTO link_resolve_queue\b/,
        opaqueRuntimeError,
      ),
      { budgetMs: Number.POSITIVE_INFINITY },
    ),
  ).rejects.toThrow('internal error; reference');

  expect(before).toEqual([{ chunk_id: 1, attempts: 0, available_at: expect.any(Number) }]);
  expect(await chunks()).toEqual(before);
});

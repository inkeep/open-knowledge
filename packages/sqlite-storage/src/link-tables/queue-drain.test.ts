import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, test } from 'vitest';
import {
  abortingDb,
  attribution,
  close,
  createPage,
  drain,
  edges,
  editPage,
  fx,
  mirrorAll,
  open,
  pending,
  queueState,
  rows,
  seed,
  seedBigFolder,
  seedHub,
  steppedClock,
  uploadFile,
  useQueueFixture,
  waiting,
} from './queue.test-helper.ts';
import { runLinkResolveQueue, stepLinkResolveQueue } from './queue.ts';

useQueueFixture();

test('a change affecting at most 250 sources is re-resolved inside its own transaction', async () => {
  await seed();
  expect(await edges('notes/guide.md')).toEqual([
    { target: 'area', resolved: null },
    { target: 'ghost', resolved: null },
    { target: 'notes/target.md', resolved: 'notes/target.md' },
    { target: 'tools/Makefile', resolved: null },
    { target: 'tools/Makefile copy', resolved: null },
  ]);

  await createPage(storedDocumentPath('ghost.md'), '# Ghost\n');
  await createPage(storedDocumentPath('area/index.md'), '# Area\n');
  await uploadFile('tools/Makefile');

  expect(await queueState()).toEqual({ queued: 0, pendingKeys: null });
  expect(await edges('notes/guide.md')).toEqual([
    { target: 'area/index.md', resolved: 'area/index.md' },
    { target: 'ghost.md', resolved: 'ghost.md' },
    { target: 'notes/target.md', resolved: 'notes/target.md' },
    { target: 'tools/Makefile copy', resolved: null },
  ]);
  expect(fx.batchLogs).toEqual([]);
});

test('a hub change above 250 sources drains in alarm batches of 250 and logs each batch', async () => {
  for (let index = 0; index < 300; index++)
    await createPage(
      storedDocumentPath(`refs/r-${String(index).padStart(3, '0')}.md`),
      `# Ref ${index}\n\nPoints at [[hub]].\n`,
    );
  await mirrorAll();
  fx.clock = 1_900_000_000_000;

  await createPage(storedDocumentPath('hub.md'), '# Hub\n');

  expect(await queueState()).toEqual({ queued: 300, pendingKeys: null });
  expect(await pending()).toBe(true);
  expect(
    await rows(
      "SELECT count(*) AS resolved FROM lg_edge WHERE target = 'hub.md' AND target_id IS NOT NULL",
    ),
  ).toEqual([{ resolved: 0 }]);

  fx.clock += 5_000;
  const pass = await runLinkResolveQueue(fx.db, { budgetMs: Number.POSITIVE_INFINITY });

  expect(pass).toEqual({
    settled: true,
    steps: [
      {
        kind: 'resolved',
        batch: 250,
        deferred: 0,
        quarantined: 0,
        queue: 50,
        oldest: 1_900_000_000_000,
      },
      {
        kind: 'resolved',
        batch: 50,
        deferred: 0,
        quarantined: 0,
        queue: 0,
        oldest: 1_900_000_000_000,
      },
    ],
  });
  expect(fx.batchLogs.map(({ durationMs: _, ...log }) => log)).toEqual([
    {
      message: 'link re-resolution batch',
      queue: 50,
      batch: 250,
      deferred: 0,
      quarantined: 0,
      oldest: 1_900_000_000_000,
    },
    {
      message: 'link re-resolution batch',
      queue: 0,
      batch: 50,
      deferred: 0,
      quarantined: 0,
      oldest: 1_900_000_000_000,
    },
  ]);
  expect(fx.batchLogs.every((log) => typeof log.durationMs === 'number')).toBe(true);
  expect(await pending()).toBe(false);
  expect(
    await rows(
      "SELECT count(*) AS resolved FROM lg_edge WHERE target = 'hub.md' AND target_id IS NOT NULL",
    ),
  ).toEqual([{ resolved: 300 }]);
});

test('a pass stops at its time budget after a batch and leaves the rest queued', async () => {
  await seedHub();

  const pass = await runLinkResolveQueue(fx.db, { budgetMs: 0 });

  expect(pass).toEqual({
    settled: false,
    steps: [
      {
        kind: 'resolved',
        batch: 250,
        deferred: 0,
        quarantined: 0,
        queue: 50,
        oldest: 1_800_000_000_000,
      },
    ],
  });
  expect(await queueState()).toEqual({ queued: 50, pendingKeys: null });
});

test('a folder move too large for one enqueue splits under a pending marker that survives restart and abort', async () => {
  await seedBigFolder(400);

  const moved = await fx.storage.docRegistry.rename({
    scope: 'subtree',
    from: 'big',
    to: 'archive/big',
    attribution,
  });
  expect(moved.ok).toBe(true);

  const afterMove = await queueState();
  expect(afterMove.queued).toBe(400);
  expect(afterMove.pendingKeys).toBe(576);
  expect(await pending()).toBe(true);

  await expect(stepLinkResolveQueue(abortingDb(fx.db))).rejects.toThrow('aborted mid-batch');
  expect(await queueState()).toEqual(afterMove);

  const steps = [await stepLinkResolveQueue(fx.db)];
  expect(steps).toEqual([{ kind: 'expanded', keys: 576, chunksLeft: 0 }]);
  expect(await queueState()).toEqual({ queued: 401, pendingKeys: null });

  steps.push(await stepLinkResolveQueue(fx.db));
  await close();
  await open();
  expect(await queueState()).toEqual({ queued: 151, pendingKeys: null });
  await expect(stepLinkResolveQueue(abortingDb(fx.db))).rejects.toThrow('aborted mid-batch');
  steps.push(...(await drain()));

  expect(steps.slice(1)).toEqual([
    {
      kind: 'resolved',
      batch: 250,
      deferred: 0,
      quarantined: 0,
      queue: 151,
      oldest: 1_800_000_000_000,
    },
    {
      kind: 'resolved',
      batch: 151,
      deferred: 0,
      quarantined: 0,
      queue: 0,
      oldest: 1_800_000_000_000,
    },
  ]);
  expect(await pending()).toBe(false);
  expect(
    await rows(
      "SELECT count(*) AS resolved FROM lg_edge e JOIN lg_doc s ON s.id = e.source_id WHERE s.name LIKE 'archive/big/%' AND e.target_id IS NOT NULL",
    ),
  ).toEqual([{ resolved: 0 }]);
  expect(await edges('outside/watcher.md')).toEqual([
    { target: 'archive/big/p-399.md', resolved: 'archive/big/p-399.md' },
    { target: 'big/p-398', resolved: null },
  ]);
}, 60_000);

test('an edit to a queued source and the later queue pass converge on the same rows', async () => {
  for (let index = 0; index < 300; index++)
    await createPage(
      storedDocumentPath(`refs/r-${String(index).padStart(3, '0')}.md`),
      `# Ref\n\n[[hub]]\n`,
    );
  const edited = await createPage(storedDocumentPath('refs/edited.md'), '# Edited\n\n[[hub]]\n');
  await mirrorAll();
  await createPage(storedDocumentPath('hub.md'), '# Hub\n');
  expect((await queueState()).queued).toBe(301);

  await editPage(edited, '# Edited\n\n[[hub]] and [[ghost]].\n');
  await mirrorAll();
  const mirrored = await edges('refs/edited.md');
  expect(mirrored).toEqual([
    { target: 'ghost', resolved: null },
    { target: 'hub.md', resolved: 'hub.md' },
  ]);

  await drain();
  expect(await edges('refs/edited.md')).toEqual(mirrored);
});

test('re-resolution reads only stored raw links, never page bodies', async () => {
  await seedHub();
  await fx.db.query('DELETE FROM doc_md_chunks');
  await fx.db.query('DELETE FROM doc_md_heads');

  await drain();

  expect(
    await rows(
      "SELECT count(*) AS resolved FROM lg_edge WHERE target = 'hub.md' AND target_id IS NOT NULL",
    ),
  ).toEqual([{ resolved: 300 }]);
});

test('a pass that runs out of budget while waiting for foreground work starts no further step', async () => {
  await seedHub();
  const elapsed = steppedClock();

  const pass = await runLinkResolveQueue(fx.db, {
    budgetMs: 500,
    betweenSteps: async () => elapsed.advance(1_000),
  });

  expect(pass).toEqual({
    settled: false,
    steps: [
      {
        kind: 'resolved',
        batch: 250,
        deferred: 0,
        quarantined: 0,
        queue: 50,
        oldest: 1_800_000_000_000,
      },
    ],
  });
  expect(await queueState()).toEqual({ queued: 50, pendingKeys: null });
});

test('an edit that rewrites a quarantined page clears it from the queue without waiting for a restart', async () => {
  for (let index = 0; index < 300; index++)
    await createPage(
      storedDocumentPath(`refs/r-${String(index).padStart(3, '0')}.md`),
      `# Ref\n\n[[hub]]\n`,
    );
  const broken = await createPage(storedDocumentPath('refs/broken.md'), '# Broken\n\n[[hub]]\n');
  await mirrorAll();
  await createPage(storedDocumentPath('hub.md'), '# Hub\n');
  await fx.db.query("UPDATE lg_doc SET links = 'not json' WHERE name = 'refs/broken.md'");
  await drain();
  for (let attempt = 2; attempt <= 8; attempt++) {
    fx.clock += 300_000;
    await drain();
  }
  expect(await waiting()).toEqual({ pending: false, wait: null });

  await editPage(broken, '# Broken\n\n[[hub]] again.\n');
  await mirrorAll();

  expect(await waiting()).toEqual({ pending: false, wait: null });
  expect(await edges('refs/broken.md')).toEqual([{ target: 'hub.md', resolved: 'hub.md' }]);
});

test('a page left out of the link tables for size stays left out when re-resolved and stays a link target', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  const lines = Array.from(
    { length: 24_000 },
    (_, index) =>
      `- The index entry number ${index} points at [[notes/entry-${index}]] for reference.`,
  );
  await createPage(
    storedDocumentPath('notes/big.md'),
    `# Big\n\n${lines.join('\n')}\n[[notes/target]]\n`,
  );
  await createPage(storedDocumentPath('notes/reader.md'), '# Reader\n\nSee [[notes/big]].\n');
  await mirrorAll();
  const leftOut = {
    indexed: 2,
    title: 'Big',
    links: '[]',
    deps: '[]',
    edges: 0,
  };
  const bigRow = () =>
    rows<Record<string, unknown>>(
      `SELECT l.indexed, l.title, l.links, l.deps,
              (SELECT count(*) FROM lg_edge e WHERE e.source_id = l.id) AS edges
         FROM lg_doc l WHERE l.name = ?`,
      ['notes/moved-big.md'],
    );
  expect(await edges('notes/reader.md')).toEqual([
    { target: 'notes/big.md', resolved: 'notes/big.md' },
  ]);

  const renamed = await fx.storage.docRegistry.rename({
    scope: 'doc',
    from: storedDocumentPath('notes/big.md'),
    to: storedDocumentPath('notes/moved-big.md'),
    attribution,
  });
  expect(renamed.ok).toBe(true);

  expect(await queueState()).toEqual({ queued: 0, pendingKeys: null });
  expect(await bigRow()).toEqual([leftOut]);
  expect(await edges('notes/reader.md')).toEqual([{ target: 'notes/big', resolved: null }]);

  await fx.storage.docRegistry.rename({
    scope: 'doc',
    from: storedDocumentPath('notes/moved-big.md'),
    to: storedDocumentPath('notes/big.md'),
    attribution,
  });
  expect(await edges('notes/reader.md')).toEqual([
    { target: 'notes/big.md', resolved: 'notes/big.md' },
  ]);
}, 60_000);

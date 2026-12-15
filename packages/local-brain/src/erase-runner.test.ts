import { LOCAL_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  createSealDoc,
  openSealFixture,
  type SealFixture,
} from '@inkeep/openknowledge-sqlite-storage/doclog/seal.test-helper';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  HELD_WARN_MS,
  LOCAL_ERASE_FAILED_EVENT,
  LOCAL_ERASE_HELD_EVENT,
  LOCAL_ERASE_STEP_EVENT,
  LocalEraseRunner,
  type LocalEraseRunnerOptions,
} from './erase-runner.ts';

const T0 = 1_800_000_000_000;
const RETRY_MS = 30_000;
const attribution = { actor: 'tester', session: 'erase-runner', summary: undefined };

let now = T0;
let fixture: SealFixture;
let runner: LocalEraseRunner | undefined;

async function open(): Promise<void> {
  now = T0;
  fixture = await openSealFixture({
    now: () => now,
    deletedDocCleanup: true,
    trashLifetimeMs: LOCAL_TRASH_LIFETIME_MS,
  });
  await run(
    `INSERT INTO local_projection_bindings (binding_id, brain_id, generation, binding_epoch, state, root_path)
     VALUES ('binding-1', $1, 'g1', 1, 'active', '/brain')`,
    [fixture.brainId],
  );
}

afterEach(async () => {
  vi.useRealTimers();
  await runner?.close();
  runner = undefined;
  fixture.close();
});

function run<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
  return fixture.db.transaction((tx) => tx.query<T>(sql, [...params]).rows);
}

async function count(sql: string, params: readonly unknown[] = []): Promise<number> {
  const [row] = await run<{ n: number }>(sql, params);
  return Number(row?.n);
}

async function settleProjection(): Promise<void> {
  await run('UPDATE local_projection_obligations SET settled_at = $1 WHERE settled_at IS NULL', [
    now,
  ]);
}

function start(options: Partial<LocalEraseRunnerOptions> = {}): LocalEraseRunner {
  runner = new LocalEraseRunner({
    db: fixture.db,
    projectId: fixture.brainId,
    leaseKey: fixture.brainId,
    now: () => now,
    unsettledRetryMs: RETRY_MS,
    ...options,
  });
  runner.start();
  return runner;
}

async function deletedPage(name: DocumentPath, permanent?: true): Promise<string> {
  const doc = await createSealDoc(fixture, name);
  const deleted = await fixture.registry.delete({
    scope: 'doc',
    path: name,
    attribution,
    ...(permanent ? { permanent } : {}),
  });
  if (!deleted.ok) throw new Error(`delete ${name} failed`);
  await settleProjection();
  return doc.docId;
}

const pageRows = (docId: string) =>
  count('SELECT COUNT(*) AS n FROM docs WHERE doc_id = $1', [docId]);

describe('the local erase runner', () => {
  test('erases a page deleted for good on its first cycle and leaves a trashed page', async () => {
    await open();
    const kept = await deletedPage(storedDocumentPath('kept.md'));
    const gone = await deletedPage(storedDocumentPath('gone.md'), true);

    await start().idle();

    expect(await pageRows(gone)).toBe(0);
    expect(await pageRows(kept)).toBe(1);
  });

  test('erases a trashed page when its day-capped timer has re-armed to the end of its lifetime', async () => {
    await open();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const docId = await deletedPage(storedDocumentPath('plan.md'));
    const active = start();
    await active.idle();
    const day = 24 * 60 * 60 * 1000;

    for (let elapsed = day; elapsed < LOCAL_TRASH_LIFETIME_MS; elapsed += day) {
      now = T0 + elapsed;
      await vi.advanceTimersByTimeAsync(day);
      await active.idle();
    }
    expect(await pageRows(docId)).toBe(1);
    now = T0 + LOCAL_TRASH_LIFETIME_MS;
    await vi.advanceTimersByTimeAsync(day);
    await active.idle();

    expect(await pageRows(docId)).toBe(0);
  });

  test('waits the retry interval, never less, while a due page is unsettled', async () => {
    await open();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const docId = await deletedPage(storedDocumentPath('plan.md'), true);
    await run(
      `INSERT INTO local_projection_obligations
         (binding_id, generation, binding_epoch, doc_id, epoch, seq, path_revision, rel_path, deleted)
       VALUES ('binding-1', 'g1', 1, $1, 'e1', 1, 1, 'plan.md', 1)`,
      [docId],
    );
    const active = start();
    await active.idle();
    await settleProjection();

    await vi.advanceTimersByTimeAsync(RETRY_MS - 1);
    await active.idle();
    expect(await pageRows(docId)).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await active.idle();

    expect(await pageRows(docId)).toBe(0);
  });

  test('a wake after the delete settles erases at once', async () => {
    await open();
    const docId = await deletedPage(storedDocumentPath('plan.md'), true);
    await run(
      `INSERT INTO local_projection_obligations
         (binding_id, generation, binding_epoch, doc_id, epoch, seq, path_revision, rel_path, deleted)
       VALUES ('binding-1', 'g1', 1, $1, 'e1', 1, 1, 'plan.md', 1)`,
      [docId],
    );
    const active = start();
    await active.idle();
    expect(await pageRows(docId)).toBe(1);

    await settleProjection();
    active.wake();
    await active.idle();

    expect(await pageRows(docId)).toBe(0);
  });

  test('a crash after the local step’s SQL leaves the job, and the next cycle finishes the erase and forgets the name once', async () => {
    await open();
    const docId = await deletedPage(storedDocumentPath('plan.md'), true);
    const forgotten: DocumentPath[] = [];
    let crash = true;
    const active = start({
      removedDocs: { forget: (name) => forgotten.push(name) },
      afterLocalSql: () => {
        if (crash) throw new Error('host stopped after the local step committed');
      },
    });
    await active.idle();
    expect(await pageRows(docId)).toBe(1);
    expect(await count('SELECT COUNT(*) AS n FROM doc_cleanup WHERE doc_id = $1', [docId])).toBe(1);
    expect(forgotten).toEqual([]);

    crash = false;
    now += 60 * 60 * 1000;
    active.wake();
    await active.idle();

    expect(await pageRows(docId)).toBe(0);
    expect(forgotten).toEqual(['plan.md']);
  });

  test('a wake from inside a database transaction erases the page instead of failing on the held lane', async () => {
    await open();
    const active = start();
    await active.idle();
    const docId = await deletedPage(storedDocumentPath('plan.md'), true);

    await fixture.db.transaction(() => {
      active.wake();
    });
    await active.idle();

    expect(fixture.errorsNamed(LOCAL_ERASE_FAILED_EVENT)).toEqual([]);
    expect(await pageRows(docId)).toBe(0);
  });

  test('a folder change between the local step and the row erase leaves no projection record for the erased page', async () => {
    await open();
    const docId = await deletedPage(storedDocumentPath('plan.md'), true);
    await createSealDoc(fixture, storedDocumentPath('trip/notes.md'));
    await settleProjection();
    const active = start({
      afterLocalSql: async () => {
        await run("UPDATE folders SET name = 'trip-renamed' WHERE name = 'trip'");
      },
    });

    await active.idle();

    expect(await pageRows(docId)).toBe(0);
    expect(
      await count('SELECT COUNT(*) AS n FROM local_projection_obligations WHERE doc_id = $1', [
        docId,
      ]),
    ).toBe(0);
  });

  test('erases a due folder on its first cycle, with no wait on the file sync', async () => {
    await open();
    await createSealDoc(fixture, storedDocumentPath('trip/notes.md'));
    const deleted = await fixture.registry.delete({
      scope: 'subtree',
      path: 'trip',
      attribution,
      permanent: true,
    });
    if (!deleted.ok) throw new Error('delete failed');
    await settleProjection();

    await start().idle();

    expect(await count("SELECT COUNT(*) AS n FROM folders WHERE name = 'trip'")).toBe(0);
  });

  test('keeps no record of the pages and folders it erases', async () => {
    await open();
    const gone = await deletedPage(storedDocumentPath('gone.md'), true);
    await createSealDoc(fixture, storedDocumentPath('trip/notes.md'));
    const deleted = await fixture.registry.delete({
      scope: 'subtree',
      path: 'trip',
      attribution,
      permanent: true,
    });
    if (!deleted.ok) throw new Error('delete failed');
    await settleProjection();

    await start().idle();

    expect(await pageRows(gone)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM docs')).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM folders WHERE name = 'trip'")).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM erased_items')).toBe(0);
  });

  test('calls the after-erase hook once per pass that erased something', async () => {
    await open();
    await deletedPage(storedDocumentPath('plan.md'), true);
    const runs: string[] = [];

    await start({ afterErase: (pass) => void runs.push(pass.outcome) }).idle();

    expect(runs).toEqual(['ran']);
  });

  test('its erase events carry bounded attributes and no page name, path or text', async () => {
    await open();
    const doc = await createSealDoc(fixture, storedDocumentPath('secret-plan.md'));
    const deleted = await fixture.registry.delete({
      scope: 'doc',
      path: storedDocumentPath('secret-plan.md'),
      attribution,
      permanent: true,
    });
    if (!deleted.ok) throw new Error('delete failed');
    await settleProjection();

    await start().idle();

    const step = fixture.eventsNamed(LOCAL_ERASE_STEP_EVENT);
    expect(step).toHaveLength(1);
    expect(Object.keys(step[0] ?? {}).sort()).toEqual(['docId', 'event']);
    expect(step[0]?.docId).toBe(doc.docId);
    const erased = fixture.eventsNamed('doclog.cleanup');
    expect(Object.keys(erased[0] ?? {}).sort()).toEqual([
      'batches',
      'bytes',
      'docId',
      'durationMs',
      'event',
      'keyframes',
      'objects',
      'outcome',
      'rows',
    ]);
    expect(JSON.stringify([...step, ...erased])).not.toContain('secret-plan');
  });

  test('a failed erase pass logs the error class and code, never its message, and wakes wait out the retry delay', async () => {
    await open();
    await deletedPage(storedDocumentPath('secret-plan.md'), true);
    await deletedPage(storedDocumentPath('other-plan.md'), true);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const active = start({
      afterErase: () => {
        throw Object.assign(new Error("EACCES: permission denied, open '/brain/secret-plan.md'"), {
          code: 'EACCES',
        });
      },
    });
    await active.idle();

    expect(fixture.errorsNamed(LOCAL_ERASE_FAILED_EVENT)).toEqual([
      { event: LOCAL_ERASE_FAILED_EVENT, errorName: 'Error', errorCode: 'EACCES' },
    ]);

    for (let wakes = 0; wakes < 3; wakes++) {
      now += RETRY_MS / 4;
      active.wake();
      await active.idle();
    }
    expect(fixture.errorsNamed(LOCAL_ERASE_FAILED_EVENT)).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(RETRY_MS);
    await active.idle();
    expect(fixture.errorsNamed(LOCAL_ERASE_FAILED_EVENT)).toHaveLength(2);
  });

  test('warns once, with no page name or path, when the gate has held due work past the threshold', async () => {
    await open();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const docId = await deletedPage(storedDocumentPath('secret-plan.md'), true);
    await run(
      `INSERT INTO local_projection_obligations
         (binding_id, generation, binding_epoch, doc_id, epoch, seq, path_revision, rel_path, deleted)
       VALUES ('binding-1', 'g1', 1, $1, 'e1', 1, 1, 'secret-plan.md', 1)`,
      [docId],
    );
    const active = start();
    await active.idle();

    now = T0 + HELD_WARN_MS - 1;
    active.wake();
    await active.idle();
    expect(fixture.eventsNamed(LOCAL_ERASE_HELD_EVENT)).toEqual([]);

    now = T0 + HELD_WARN_MS;
    active.wake();
    await active.idle();
    now += HELD_WARN_MS;
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    await active.idle();
    active.wake();
    await active.idle();

    expect(await pageRows(docId)).toBe(1);
    expect(fixture.eventsNamed(LOCAL_ERASE_HELD_EVENT)).toEqual([
      { event: LOCAL_ERASE_HELD_EVENT, overdueMs: HELD_WARN_MS },
    ]);
  });
});

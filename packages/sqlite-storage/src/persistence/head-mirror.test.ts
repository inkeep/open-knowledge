import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BRAIN_DIAGNOSTIC_FILES } from '@inkeep/openknowledge-core/brain-discovery';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { okBrainLogsDir } from '@inkeep/openknowledge-core/server';
import { getLogger } from '@inkeep/openknowledge-server';
import { getMetrics, setRuntimeLoggerFactory } from '@inkeep/openknowledge-server/storage-runtime';
import { initTelemetry, shutdownTelemetry } from '@inkeep/openknowledge-server/telemetry';
import { expect, type TestContext, test, vi } from 'vitest';
import * as Y from 'yjs';
import { z } from 'zod';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { openNodeSqliteDb } from '../db/open.ts';
import { insertUpdateFixture } from '../doclog/append.test-helper.ts';
import { createSqliteDocRegistry } from '../registry/registry.ts';
import { HeadMirrorProjector } from './head-mirror.ts';
import { createMirroredHeadReader } from './head-mirror-read.ts';

async function fixture(context: TestContext) {
  const statementsAfterClose: string[] = [];
  const db = openNodeSqliteDb(':memory:', {
    interceptor(text) {
      if (db.closed) statementsAfterClose.push(text);
    },
  });
  let releaseLane = () => {};
  let projector: HeadMirrorProjector | undefined;
  context.onTestFinished(async () => {
    releaseLane();
    await projector?.flushAll(0);
    await projector?.settled();
    db.close();
  });
  await applyLocalBrainMigrations(db);
  const brainId = randomUUID();
  const registry = await createSqliteDocRegistry({ db, brainId });
  const created = await registry.create(storedDocumentPath('lifetime-note.md'));
  expect(created.ok).toBe(true);
  if (!created.ok) throw new Error('The fixture page was not created');
  const epoch = registry.currentEpochForPath(storedDocumentPath('lifetime-note.md'));
  if (!epoch) throw new Error('The fixture page has no epoch');
  const source = new Y.Doc();
  source.getText('source').insert(0, '# lifetime note\n');
  try {
    await db.transaction((tx) =>
      insertUpdateFixture(tx, {
        docId: created.id,
        epoch,
        seq: 1,
        bytes: Y.encodeStateAsUpdate(source),
        principal: 'lifetime-test',
        session: 'lifetime-test',
        brainId,
        actorTimestamp: 1,
      }),
    );
  } finally {
    source.destroy();
  }
  projector = new HeadMirrorProjector({ db, registry });
  return {
    db,
    registry,
    projector,
    docId: created.id,
    epoch,
    statementsAfterClose,
    async holdLane() {
      const held = await db.connect();
      releaseLane = () => held.release();
    },
    releaseLane: () => releaseLane(),
  };
}

for (const phase of [
  { phase: 'head read', transaction: 1 },
  { phase: 'replay', transaction: 2 },
  { phase: 'mirror write', transaction: 3 },
]) {
  test(`closes without stale projection access while ${phase.phase} is queued`, async (context) => {
    const state = await fixture(context);
    const { db, projector, docId } = state;
    const entered = Promise.withResolvers<void>();
    context.signal.addEventListener('abort', () => entered.reject(context.signal.reason), {
      once: true,
    });
    const transaction = db.transaction.bind(db);
    let transactions = 0;
    db.transaction = async (body, options) => {
      transactions += 1;
      if (transactions !== phase.transaction) return transaction(body, options);
      await state.holdLane();
      const result = transaction(body, options);
      entered.resolve();
      return result;
    };
    const projection = projector.project(docId);
    await entered.promise;
    expect(db.closed).toBe(false);
    expect(db.laneDepth).toBe(2);
    expect(await projector.flushAll(0)).toBe(false);

    db.close();
    state.releaseLane();
    const outcome = await projection;
    await projector.settled();

    expect(state.statementsAfterClose).toEqual([]);
    expect(outcome).not.toMatchObject({ projected: false, reason: 'error' });
    await expect.poll(() => db.closed).toBe(true);
  });
}

test('cancels a deferred head mirror before its database closes', async (context) => {
  const state = await fixture(context);
  context.onTestFinished(() => {
    vi.useRealTimers();
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await state.projector.recordAppend({ docId: state.docId, epoch: state.epoch, count: 1 });
  expect(vi.getTimerCount()).toBe(1);

  state.db.close();
  expect(vi.getTimerCount()).toBe(0);
  await vi.runAllTimersAsync();
  await state.projector.settled();

  expect(state.statementsAfterClose).toEqual([]);
  expect(state.db.closed).toBe(true);
});

test('keeps a completed head mirror readable until its database closes', async (context) => {
  const { db, registry, projector, docId, epoch } = await fixture(context);

  await expect(projector.project(docId)).resolves.toEqual({ projected: true, epoch, seq: 1 });
  const read = createMirroredHeadReader({ db, registry });
  await expect(read(storedDocumentPath('lifetime-note.md'))).resolves.toMatchObject({
    ok: true,
    content: '# lifetime note\n',
    version: { epoch, seq: 1 },
  });
  await projector.settled();
  db.close();
  expect(db.closed).toBe(true);
});

test('records a cancelled projection without an error span and preserves genuine failure telemetry', async (context) => {
  const dir = await mkdtemp(join(tmpdir(), 'head-mirror-telemetry-'));
  context.onTestFinished(async () => {
    await shutdownTelemetry();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });
  vi.stubEnv('OTEL_SDK_DISABLED', 'true');
  initTelemetry({
    localSink: { projectDir: dir, home: dir, spansMaxBytes: 1_048_576, attributeDenylist: [] },
  });
  const runtimeLoggers = setRuntimeLoggerFactory(getLogger);
  context.onTestFinished(() => {
    setRuntimeLoggerFactory(runtimeLoggers);
  });
  const warn = vi.spyOn(getLogger('sqlite-storage:head-mirror'), 'warn');
  context.onTestFinished(() => warn.mockRestore());
  const before = getMetrics().headMirrorProjectionErrors;
  const state = await fixture(context);
  const entered = Promise.withResolvers<void>();
  context.signal.addEventListener('abort', () => entered.reject(context.signal.reason), {
    once: true,
  });
  const transaction = state.db.transaction.bind(state.db);
  state.db.transaction = async (body, options) => {
    await state.holdLane();
    const result = transaction(body, options);
    entered.resolve();
    return result;
  };
  const projection = state.projector.project(state.docId);
  await entered.promise;
  expect(state.db.closed).toBe(false);
  expect(state.db.laneDepth).toBe(2);
  state.db.close();
  state.releaseLane();
  await expect(projection).resolves.toEqual({ projected: false, reason: 'aborted' });
  await state.projector.settled();
  expect(getMetrics().headMirrorProjectionErrors).toBe(before);
  expect(warn).not.toHaveBeenCalled();

  const control = await fixture(context);
  await control.db.query(
    "CREATE TRIGGER refuse_head_mirror_insert BEFORE INSERT ON doc_md_heads BEGIN SELECT RAISE(ABORT, 'head mirror insert refused'); END",
  );
  await expect(control.projector.project(control.docId)).resolves.toMatchObject({
    reason: 'error',
  });
  await control.projector.settled();
  expect(getMetrics().headMirrorProjectionErrors).toBe(before + 1);
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({ docId: control.docId }),
    'head mirror projection failed',
  );
  await shutdownTelemetry();

  const span = z.object({
    name: z.string(),
    attributes: z.array(
      z.object({ key: z.string(), value: z.object({ stringValue: z.string().optional() }) }),
    ),
    status: z.object({ code: z.number().optional() }),
    events: z.array(z.object({ name: z.string() })).default([]),
  });
  const envelope = z.object({
    resourceSpans: z.array(
      z.object({
        scopeSpans: z.array(z.object({ spans: z.array(span) })),
      }),
    ),
  });
  const body = await readFile(
    join(okBrainLogsDir(dir, dir), BRAIN_DIAGNOSTIC_FILES.spansCurrent),
    'utf8',
  );
  const spans = body
    .trim()
    .split('\n')
    .flatMap((line) =>
      envelope
        .parse(JSON.parse(line))
        .resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans)),
    )
    .filter((record) => record.name === 'persistence.cloud.head_mirror.write');
  const [cancelled, failed] = z.tuple([span, span]).parse(spans);
  expect.soft(cancelled.attributes).toContainEqual({
    key: 'persistence.cloud.head_mirror.outcome',
    value: { stringValue: 'aborted' },
  });
  expect.soft(cancelled.status.code).not.toBe(2);
  expect.soft(cancelled.events).not.toContainEqual(expect.objectContaining({ name: 'exception' }));
  expect(failed.status.code).toBe(2);
  expect(failed.events).toContainEqual(expect.objectContaining({ name: 'exception' }));
});

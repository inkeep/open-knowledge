import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { SAFETY_HOLD_KINDS } from './binding-safety/safety-model.ts';
import { createDaemonLogger } from './logger.ts';
import {
  grewBy,
  installMetricsRig,
  type MetricPoint,
  type MetricsRig,
  pointFor,
  unboundedAttributes,
} from './metric-points.test-helper.ts';
import { type ManualTime, manualTime } from './settler-time.test-helper.ts';
import { SyncCoordinator } from './sync-coordinator.ts';

const FOLDER_SYNC_METRICS = 'ok.daemon.folder_sync.';
const HOLDS_RAISED = 'ok.daemon.folder_sync.holds_raised_total';
const HOLD_DURATION = 'ok.daemon.folder_sync.hold_duration_ms';
const ACTIVE_HOLDS = 'ok.daemon.folder_sync.active_holds';
const UNKNOWN_OUTCOMES = 'ok.daemon.folder_sync.unknown_outcomes';
const UNKNOWN_OUTCOME_AGE = 'ok.daemon.folder_sync.unknown_outcome_age_ms';
const SETTLING_WAIT = 'ok.daemon.folder_sync.settling_wait_ms';
const PUBLICATION_LATENCY = 'ok.daemon.folder_sync.publication_latency_ms';
const REVIEWS = 'ok.daemon.folder_sync.reviews_total';

const silent = createDaemonLogger('folder-sync-telemetry-harness', { level: 'silent' });

let server: TestServer;
let metricsRig: MetricsRig;

beforeAll(async () => {
  metricsRig = await installMetricsRig();
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
  await metricsRig.dispose();
});

function points(): Promise<MetricPoint[]> {
  return metricsRig.points(FOLDER_SYNC_METRICS);
}

async function pointsAt(now: number): Promise<MetricPoint[]> {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    return await points();
  } finally {
    clock.mockRestore();
  }
}

function activeHolds(snapshot: readonly MetricPoint[]): Record<string, number> {
  return Object.fromEntries(
    snapshot
      .filter((point) => point.metric === ACTIVE_HOLDS)
      .map((point) => [String(point.attributes.hold), point.value]),
  );
}

function onlyHeld(...kinds: string[]): Record<string, number> {
  return Object.fromEntries(SAFETY_HOLD_KINDS.map((kind) => [kind, kinds.includes(kind) ? 1 : 0]));
}

describe('folder sync metrics from a running coordinator', () => {
  let base: string;
  let folder: string;
  let stateDir: string;
  const coordinators: SyncCoordinator[] = [];

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-fs-otel-')));
    folder = join(base, 'folder');
    mkdirSync(folder);
    stateDir = join(base, 'state');
  });

  afterEach(async () => {
    for (const coordinator of coordinators.splice(0)) await coordinator.stop();
    rmSync(base, { recursive: true, force: true });
  });

  async function startSettled(prefix: string, time: ManualTime): Promise<SyncCoordinator> {
    const coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      changeDriven: false,
      folder,
      serverUrl: server.baseUrl,
      workspaceId: `ws-${prefix}`,
      stateDir,
      holdbackMs: 25,
      syncTimeoutMs: 15_000,
      reconcileIntervalMs: 600_000,
      inventoryIntervalMs: 600_000,
      logger: silent,
      docFilter: (name) => name.startsWith(prefix),
      settlerClock: time.clock,
      settlerTimers: time.timers,
    });
    coordinators.push(coordinator);
    time.advance(1_000);
    await coordinator.initialScanSettled;
    return coordinator;
  }

  async function intakeIdle(coordinator: SyncCoordinator, minHints = 0): Promise<void> {
    await pollUntil(() => {
      const detail = coordinator.settlingDetail();
      return (
        detail.pendingRelevance === 0 && (detail.rescanRequired || detail.hintCount >= minHints)
      );
    }, 15_000);
  }

  function expectation(coordinator: SyncCoordinator) {
    const status = coordinator.safetyStatus();
    return { bindingId: status.bindingId ?? '', generation: status.generation };
  }

  test('a held bulk review reports its pause, review and wait with bounded labels, and an ordinary save reports only its publication', async () => {
    const prefix = `otelbulk-${crypto.randomUUID().slice(0, 8)}`;
    const time = manualTime();
    const coordinator = await startSettled(prefix, time);
    const names = Array.from(
      { length: 50 },
      (_, index) => `${prefix}-${String(index).padStart(2, '0')}`,
    );
    for (const name of names) writeFileSync(join(folder, `${name}.md`), `# ${name}\n`);
    await intakeIdle(coordinator, names.length);
    time.advance(1_000);
    for (const name of names)
      await pollUntil(
        () => getServerState(server, name)?.ytext.toString() === `# ${name}\n`,
        15_000,
      );
    await coordinator.settled;
    const started = await points();
    expect(activeHolds(started)).toEqual(onlyHeld());

    writeFileSync(join(folder, `${prefix}-single.md`), '# Single\n');
    await intakeIdle(coordinator, 1);
    time.advance(1_000);
    await pollUntil(
      () => getServerState(server, `${prefix}-single`)?.ytext.toString() === '# Single\n',
      15_000,
    );
    await coordinator.settled;
    const single = await points();
    expect(grewBy(started, single, PUBLICATION_LATENCY)).toEqual({ value: 1, sum: 1_000 });
    expect(grewBy(started, single, SETTLING_WAIT, { outcome: 'published' }).value).toBe(1);
    expect(grewBy(started, single, REVIEWS, { event: 'created' }).value).toBe(0);
    expect(grewBy(started, single, HOLDS_RAISED, { hold: 'bulk-review-required' }).value).toBe(0);

    for (const name of names) unlinkSync(join(folder, `${name}.md`));
    await intakeIdle(coordinator, names.length);
    time.advance(1_000);
    await coordinator.settled;
    expect(coordinator.safetyStatus().holds.map((hold) => hold.kind)).toEqual([
      'bulk-review-required',
    ]);
    const held = await points();
    expect(grewBy(single, held, HOLDS_RAISED, { hold: 'bulk-review-required' }).value).toBe(1);
    expect(grewBy(single, held, REVIEWS, { event: 'created' }).value).toBe(1);
    expect(grewBy(single, held, SETTLING_WAIT, { outcome: 'review' })).toEqual({
      value: 1,
      sum: 1_000,
    });
    expect(grewBy(single, held, PUBLICATION_LATENCY).value).toBe(0);
    expect(activeHolds(held)).toEqual(onlyHeld('bulk-review-required'));
    expect(pointFor(held, UNKNOWN_OUTCOMES)?.value).toBe(0);

    const status = await coordinator.reviewStatus(expectation(coordinator));
    if (!status.ok || status.review === null) throw new Error('no review to keep paused');
    const reviewId = status.review.reviewId;
    expect(coordinator.reviewKeepPaused(expectation(coordinator))).toMatchObject({ ok: true });

    for (const name of names) writeFileSync(join(folder, `${name}.md`), `# ${name}\n`);
    await intakeIdle(coordinator, names.length);
    time.advance(1_000);
    const refreshed = await coordinator.reviewRefresh(expectation(coordinator));
    if (!refreshed.ok || refreshed.review === null) throw new Error('the review did not refresh');
    expect(refreshed.review.zeroChange).toBe(true);
    expect(
      await coordinator.reviewResume({
        ...expectation(coordinator),
        reviewId: refreshed.review.reviewId,
        revision: refreshed.review.revision,
      }),
    ).toMatchObject({ ok: true });
    const resumed = await points();
    expect(grewBy(held, resumed, REVIEWS, { event: 'kept-paused' }).value).toBe(1);
    expect(grewBy(held, resumed, REVIEWS, { event: 'refreshed' }).value).toBe(1);
    expect(grewBy(held, resumed, REVIEWS, { event: 'resumed' }).value).toBe(1);
    expect(grewBy(held, resumed, HOLD_DURATION, { hold: 'bulk-review-required' }).value).toBe(1);
    expect(activeHolds(resumed)).toEqual(onlyHeld());

    const forbidden = [prefix, folder, base, reviewId, expectation(coordinator).bindingId];
    expect(forbidden.every((needle) => needle.length > 0)).toBe(true);
    expect(unboundedAttributes(resumed, forbidden)).toEqual([]);
    const leaked = { ...resumed[0], attributes: { hold: reviewId } } as MetricPoint;
    expect(unboundedAttributes([leaked], forbidden)).not.toEqual([]);
  }, 90_000);

  test('the pause gauges count only running coordinators and report unknown outcomes from the outcome-checking pause', async () => {
    const prefix = `otelgauge-${crypto.randomUUID().slice(0, 8)}`;
    const time = manualTime();
    const coordinator = await startSettled(prefix, time);
    const before = await points();
    const gate = coordinator.safety;
    gate.raise('outcome-checking', { pending: 0, registrations: 1, cause: 'batch-registration' });
    const since = gate.status.holds.find((hold) => hold.kind === 'outcome-checking')?.since;
    if (since === undefined) throw new Error('the registration wait was not raised');
    const registering = await pointsAt(since + 30_000);
    expect(activeHolds(registering)).toEqual(onlyHeld('outcome-checking'));
    expect(pointFor(registering, UNKNOWN_OUTCOMES)?.value).toBe(0);
    expect(pointFor(registering, UNKNOWN_OUTCOME_AGE)?.value).toBe(0);
    gate.reviseHold('outcome-checking', {
      pending: 3,
      registrations: 1,
      cause: 'batch-registration',
    });
    gate.raise('git-unverified', { cause: 'test' });
    const checking = await pointsAt(since + 45_000);
    expect(activeHolds(checking)).toEqual(onlyHeld('outcome-checking', 'git-unverified'));
    expect(pointFor(checking, UNKNOWN_OUTCOMES)?.value).toBe(3);
    expect(pointFor(checking, UNKNOWN_OUTCOME_AGE)?.value).toBe(45_000);
    expect(grewBy(before, checking, HOLDS_RAISED, { hold: 'outcome-checking' }).value).toBe(1);

    gate.clear('outcome-checking');
    const recovered = await pointsAt(since + 46_000);
    expect(grewBy(checking, recovered, HOLD_DURATION, { hold: 'outcome-checking' }).value).toBe(1);
    expect(grewBy(checking, recovered, HOLD_DURATION, { hold: 'git-unverified' }).value).toBe(0);
    expect(pointFor(recovered, UNKNOWN_OUTCOMES)?.value).toBe(0);
    expect(activeHolds(recovered)).toEqual(onlyHeld('git-unverified'));

    coordinators.splice(coordinators.indexOf(coordinator), 1);
    await coordinator.stop();
    expect(coordinator.safetyStatus().holds.map((hold) => hold.kind)).toEqual(['git-unverified']);
    const stopped = await pointsAt(since + 47_000);
    expect(activeHolds(stopped)).toEqual(onlyHeld());
    expect(pointFor(stopped, UNKNOWN_OUTCOMES)?.value).toBe(0);
  }, 60_000);

  test('an outcome-checking pause that reports no unanswered operations adds no unknown outcomes and no age', async () => {
    const prefix = `otelsettle-${crypto.randomUUID().slice(0, 8)}`;
    const time = manualTime();
    const coordinator = await startSettled(prefix, time);
    const gate = coordinator.safety;
    gate.raise('outcome-checking', { pending: 0 });
    const since = gate.status.holds.find((hold) => hold.kind === 'outcome-checking')?.since;
    if (since === undefined) throw new Error('the outcome-checking pause was not raised');

    const settling = await pointsAt(since + 130_000);
    expect(activeHolds(settling)).toEqual(onlyHeld('outcome-checking'));
    expect(pointFor(settling, UNKNOWN_OUTCOMES)?.value).toBe(0);
    expect(pointFor(settling, UNKNOWN_OUTCOME_AGE)?.value).toBe(0);

    gate.reviseHold('outcome-checking', { pending: 2 });
    const answering = await pointsAt(since + 140_000);
    expect(pointFor(answering, UNKNOWN_OUTCOMES)?.value).toBe(2);
    expect(pointFor(answering, UNKNOWN_OUTCOME_AGE)?.value).toBe(140_000);
  }, 60_000);
});

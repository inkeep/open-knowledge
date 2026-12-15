import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { DirtySet } from './activity-settler.ts';
import {
  type ApprovedBatch,
  type ApprovedBatchRunner,
  OPERATION_VARIANTS,
} from './approved-batch.ts';
import { BindingSafetyGate } from './binding-safety/binding-safety-gate.ts';
import { BindingSettling, type SettlingHost, safetyStatusWith } from './binding-settling.ts';
import { CustodyStore } from './custody-store.ts';
import { DocumentAdmissionRefused } from './failure-classes.ts';
import type { ReviewCloudObservation, ReviewCloudPort } from './folder-sync/review-cloud.ts';
import { createDaemonLogger } from './logger.ts';
import {
  grewBy,
  installMetricsRig,
  type MetricsRig,
  unboundedAttributes,
} from './metric-points.test-helper.ts';
import {
  type CloudGuard,
  type CloudItemPresence,
  isZeroChangeReview,
  type StagedConflictChoice,
} from './review-snapshot.ts';
import {
  observeSettled,
  RootUnavailableError,
  type SettledObservation,
} from './settled-inventory.ts';
import { type BaselineEntity, documentItemId, type LocalEntry } from './settled-plan.ts';
import { type ManualTime, manualTime } from './settler-time.test-helper.ts';
import { DaemonAuthenticationError } from './transport.ts';

const silent = createDaemonLogger('binding-settling-test', { level: 'silent' });
const FOLDER_SYNC_METRICS = 'ok.daemon.folder_sync.';
const SETTLING_WAIT = 'ok.daemon.folder_sync.settling_wait_ms';
const PUBLICATION_LATENCY = 'ok.daemon.folder_sync.publication_latency_ms';
const REVIEWS = 'ok.daemon.folder_sync.reviews_total';

let metricsRig: MetricsRig;

beforeAll(async () => {
  metricsRig = await installMetricsRig();
});

afterAll(async () => {
  await metricsRig.dispose();
});

function folderSyncPoints() {
  return metricsRig.points(FOLDER_SYNC_METRICS);
}
const identity = {
  serverUrl: 'https://cloud.test/projects/p1',
  workspaceId: 'p1',
  principalId: 'u1',
};

function doc(name: string, digest = `base-${name}`): BaselineEntity {
  return {
    lane: 'document',
    key: `doc:${name}`,
    itemId: documentItemId(name),
    relPath: `${name}.md`,
    digest,
    inode: null,
  };
}

function absent(name: string): LocalEntry {
  return { kind: 'absent', lane: 'document', relPath: `${name}.md` };
}

function present(name: string, digest: string): LocalEntry {
  return { kind: 'present', lane: 'document', relPath: `${name}.md`, digest, inode: null };
}

interface FakeHost extends SettlingHost {
  baseline: BaselineEntity[];
  local: LocalEntry[];
  inventoryCount: number;
  observeError: Error | null;
  readonly published: SettledObservation[];
  readonly observed: DirtySet[];
  afterSettledCount: number;
  readonly cloudItems: Map<string, CloudItemPresence>;
}

function fakeHost(): FakeHost {
  const host: FakeHost = {
    baseline: [],
    local: [],
    inventoryCount: 0,
    observeError: null,
    published: [],
    observed: [],
    afterSettledCount: 0,
    cloudItems: new Map(),
    schedule: (task) => task(),
    observe: async (dirty) => {
      host.observed.push(dirty);
      if (host.observeError !== null) throw host.observeError;
      return {
        dirty,
        baseline: host.baseline,
        excluded: [],
        local: host.local,
        stats: { subtrees: 0, files: 0, read: 0, trusted: 0, unreadable: 0 },
      };
    },
    inventory: () => host.inventoryCount,
    cloud: () => ({
      item: (itemId) => host.cloudItems.get(itemId),
      occupant: () => null,
    }),
    refreshCloud: async () => {},
    publish: async (observation) => {
      host.published.push(observation);
      return true;
    },
    afterSettled: () => {
      host.afterSettledCount += 1;
    },
    stopping: () => false,
    statusChanged: () => {},
  };
  return host;
}

function echoGuards(guards: readonly CloudGuard[]): ReviewCloudObservation {
  const cloudItems = new Map<string, CloudItemPresence>();
  const cloudPaths = new Map<string, string | null>();
  const cloudPathVersions = new Map<string, string>();
  for (const guard of guards) {
    if (guard.kind === 'version')
      cloudItems.set(guard.itemId, { kind: 'present', version: guard.version });
    else {
      cloudPaths.set(guard.path, null);
      if (guard.version !== undefined) cloudPathVersions.set(guard.path, guard.version);
    }
  }
  return { cloudItems, cloudPaths, cloudPathVersions };
}

describe('BindingSettling over a real gate and custody', () => {
  let base: string;
  let folder: string;
  let dbPath: string;
  let custody: CustodyStore;
  let gate: BindingSafetyGate;
  let host: FakeHost;
  let time: ManualTime;
  let settling: BindingSettling;
  const runs: ApprovedBatch[] = [];

  function build(runner?: ApprovedBatchRunner): BindingSettling {
    return new BindingSettling({
      gate,
      reviews: custody.reviewsFor(identity.workspaceId),
      host,
      logger: silent,
      runner: runner ?? {
        capabilities: () => ({ executableVariants: [] }),
        run: async (batch) => {
          runs.push(batch);
          return { kind: 'upgrade-required', missingVariants: [], message: 'no' };
        },
      },
      clock: time.clock,
      timers: time.timers,
    });
  }

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-binding-settling-')));
    folder = join(base, 'folder');
    mkdirSync(folder);
    mkdirSync(join(base, 'state'));
    dbPath = join(base, 'state', 'custody.db');
    custody = CustodyStore.open(dbPath);
    gate = BindingSafetyGate.load({
      store: custody.safetyFor(identity.workspaceId),
      folder,
      identity,
      logger: silent,
    });
    gate.finishChecking();
    host = fakeHost();
    host.inventoryCount = 60;
    time = manualTime();
    runs.length = 0;
    settling = build();
  });

  afterEach(() => {
    settling.dispose();
    gate.dispose();
    custody.close();
    rmSync(base, { recursive: true, force: true });
  });

  function expectation() {
    return { bindingId: gate.bindingId ?? '', generation: gate.generation };
  }

  async function quiet(): Promise<void> {
    time.advance(1_000);
    await settling.whenSettled();
  }

  async function heldForFiftyDeletes(): Promise<void> {
    const names = Array.from({ length: 50 }, (_, index) => `d${index}`);
    host.baseline = names.map((name) => doc(name));
    host.local = names.map(absent);
    for (const name of names)
      host.cloudItems.set(documentItemId(name), { kind: 'present', version: 'v1' });
    for (const name of names) settling.signal({ scope: 'path', relPath: `${name}.md` }, 'relevant');
    await quiet();
  }

  test('staged-choice revisions change on each choice mutation and restart but stay stable for unrelated status', () => {
    const first = safetyStatusWith(gate.status, settling).stagedChoicesRevision;
    settling.signal({ scope: 'path', relPath: 'notes.md' }, 'echo');
    expect(safetyStatusWith(gate.status, settling).stagedChoicesRevision).toBe(first);
    settling.stagingChanged();
    const staged = safetyStatusWith(gate.status, settling).stagedChoicesRevision;
    expect(staged).not.toBe(first);
    settling.stagingChanged();
    expect(safetyStatusWith(gate.status, settling).stagedChoicesRevision).not.toBe(staged);
    settling.dispose();
    settling = build();
    expect(safetyStatusWith(gate.status, settling).stagedChoicesRevision).not.toBe(first);
  });

  test('a subtree hint widens an earlier path hint without losing descendant coverage', () => {
    const first = settling.signal({ scope: 'path', relPath: 'notes' });
    expect(settling.covers('notes/child.md')).toBe(false);
    const second = settling.signal({ scope: 'subtree', relPath: 'notes' });
    expect(settling.covers('notes/child.md')).toBe(true);
    expect(settling.covers('other/child.md')).toBe(false);
    if (first === null || second === null) throw new Error('expected pending tokens');
    settling.resolve([first], 'echo', 'notes');
    expect(settling.covers('notes/child.md')).toBe(true);
    settling.resolve([second], 'echo', 'notes');
    expect(settling.covers('notes/child.md')).toBe(false);
    expect(gate.phase).toBe('ready');
  });

  test('an echo-only episode reopens the gate without a pass and runs the after-settle work', () => {
    const token = settling.signal({ scope: 'path', relPath: 'a.md' });
    if (token === null) throw new Error('expected a pending token');
    expect(gate.phase).toBe('settling');
    expect(settling.covers('a.md')).toBe(true);
    settling.resolve([token], 'echo', 'a.md');
    expect(gate.phase).toBe('ready');
    expect(settling.covers('a.md')).toBe(false);
    expect(host.afterSettledCount).toBe(1);
    time.advance(5_000);
    expect(host.observed).toEqual([]);
  });

  test('settlement remains pending while a publication is in flight after the gate reopens', async () => {
    host.baseline = [doc('a')];
    host.local = [present('a', 'edited')];
    const publication = Promise.withResolvers<boolean>();
    const publicationStarted = Promise.withResolvers<void>();
    host.publish = (observation) => {
      host.published.push(observation);
      publicationStarted.resolve();
      return publication.promise;
    };
    settling.signal({ scope: 'path', relPath: 'a.md' }, 'relevant');
    time.advance(1_000);
    await publicationStarted.promise;

    let settled = false;
    const settledPromise = settling.whenSettled().then(() => {
      settled = true;
    });
    try {
      expect(host.published).toHaveLength(1);
      expect(gate.phase).toBe('ready');
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(settling.isSettled()).toBe(false);
    } finally {
      publication.resolve(true);
      await settledPromise;
    }
    expect(settled).toBe(true);
    expect(settling.isSettled()).toBe(true);
    expect(host.afterSettledCount).toBe(1);
  });

  test('an ordinary plan publishes after a quiet second and only then runs the after-settle work', async () => {
    host.baseline = [doc('a')];
    host.local = [present('a', 'edited')];
    settling.signal({ scope: 'path', relPath: 'a.md' }, 'relevant');
    time.advance(999);
    expect(host.published).toEqual([]);
    expect(gate.phase).toBe('settling');
    await quiet();
    expect(host.observed).toEqual([{ kind: 'hints', hints: [{ relPath: 'a.md', scope: 'path' }] }]);
    expect(host.published).toHaveLength(1);
    expect(gate.phase).toBe('ready');
    expect(host.afterSettledCount).toBe(1);
  });

  test('a bulk plan raises the review hold and records the snapshot it was classified from', async () => {
    await heldForFiftyDeletes();
    expect(host.published).toEqual([]);
    expect(gate.holds()).toEqual(['bulk-review-required']);
    const stored = custody.reviewsFor(identity.workspaceId).current();
    expect(stored).not.toBeNull();
    expect(settling.currentReview?.revision).toBe(stored?.revision);
    expect(settling.currentReview).toMatchObject({
      safetyGeneration: gate.generation,
      counts: { affected: 50, deleted: 50 },
      classification: { reviewRequired: true, edited: 0 },
    });
    expect(settling.eventSummary()).toMatchObject({ revision: stored?.revision, stale: false });
  });

  test('a binding that has never established an inventory imports without review, then is policed', async () => {
    host.inventoryCount = 0;
    settling.dispose();
    const fresh = new DatabaseSync(dbPath);
    fresh.exec('DELETE FROM binding_review_state');
    fresh.close();
    settling = build();
    const names = Array.from({ length: 50 }, (_, index) => `n${index}`);
    host.baseline = names.map((name) => doc(name));
    for (const name of names)
      host.cloudItems.set(documentItemId(name), { kind: 'present', version: 'v1' });
    host.local = names.map((name) => present(name, `edited-${name}`));
    settling.signal({ scope: 'binding' }, 'relevant');
    await quiet();
    expect(host.published).toHaveLength(1);
    expect(gate.holds()).toEqual([]);
    expect(custody.reviewsFor(identity.workspaceId).inventoryEstablished()).toBe(true);

    host.local = names.map((name) => present(name, `again-${name}`));
    settling.signal({ scope: 'binding' }, 'relevant');
    await quiet();
    expect(host.published).toHaveLength(1);
    expect(gate.holds()).toEqual(['bulk-review-required']);
  });

  test('a pass that cannot read the folder publishes nothing and schedules a full rescan', async () => {
    host.observeError = new Error('EACCES');
    settling.signal({ scope: 'path', relPath: 'a.md' }, 'relevant');
    time.advance(1_000);
    await vi.waitFor(() => expect(settling.detail().phase).toBe('settling'));
    expect(host.published).toEqual([]);
    expect(settling.detail()).toMatchObject({ rescanRequired: true, outboundOpen: false });
    host.observeError = null;
    await quiet();
    expect(host.observed.at(-1)).toEqual({ kind: 'rescan' });
    expect(host.published).toHaveLength(1);
  });

  test('persistent classification failures back off to a minute, expose the failing scan, and recover', async () => {
    host.observeError = new Error('EACCES');
    settling.signal({ scope: 'binding' }, 'relevant');
    for (let attempt = 1; attempt <= 9; attempt += 1) {
      const delay = attempt === 1 ? 1_000 : Math.min(60_000, 1_000 * 2 ** Math.min(6, attempt - 2));
      time.advance(delay - 1);
      await Promise.resolve();
      expect(host.observed).toHaveLength(attempt - 1);
      time.advance(1);
      await vi.waitFor(() => expect(host.observed).toHaveLength(attempt));
    }
    expect(gate.status.holds).toMatchObject([
      {
        kind: 'state-repair-needed',
        detail: { cause: 'classification-failed', scan: 'folder-observation', error: 'EACCES' },
      },
    ]);
    expect(host.published).toEqual([]);
    host.observeError = null;
    time.advance(59_999);
    await Promise.resolve();
    expect(host.observed).toHaveLength(9);
    time.advance(1);
    await vi.waitFor(() => expect(host.published).toHaveLength(1));
    expect(gate.holds()).toEqual([]);
  });

  test('a persisted classification failure retries after restarting the detector', async () => {
    host.observeError = new Error('EACCES');
    settling.signal({ scope: 'binding' }, 'relevant');
    for (const delay of [1_000, 1_000, 2_000]) {
      const prior = host.observed.length;
      time.advance(delay);
      await vi.waitFor(() => expect(host.observed).toHaveLength(prior + 1));
    }
    expect(gate.has('state-repair-needed')).toBe(true);
    settling.dispose();
    gate.dispose();
    gate = BindingSafetyGate.load({
      store: custody.safetyFor(identity.workspaceId),
      folder,
      identity,
      logger: silent,
    });
    gate.finishChecking();
    host.observeError = null;
    settling = build();
    await quiet();
    await vi.waitFor(() => expect(host.published).toHaveLength(1));
    expect(gate.holds()).toEqual([]);
  });

  test('review commands refuse the wrong binding, a stale generation and a replaced revision', async () => {
    await heldForFiftyDeletes();
    const review = settling.currentReview;
    if (review === null) throw new Error('no review');
    expect(
      await settling.reviewApprove({
        ...expectation(),
        bindingId: 'other',
        reviewId: review.reviewId,
        revision: review.revision,
      }),
    ).toMatchObject({ ok: false, reason: 'wrong-binding' });
    expect(
      await settling.reviewApprove({
        ...expectation(),
        generation: gate.generation - 1,
        reviewId: review.reviewId,
        revision: review.revision,
      }),
    ).toMatchObject({ ok: false, reason: 'stale' });
    expect(
      await settling.reviewApprove({
        ...expectation(),
        reviewId: review.reviewId,
        revision: 'f'.repeat(64),
      }),
    ).toMatchObject({ ok: false, reason: 'review-mismatch' });
    expect(settling.reviewKeepPaused({ ...expectation(), generation: 0 })).toMatchObject({
      ok: false,
      reason: 'stale',
    });
  });

  test('a review larger than one cloud batch is refused as too large, keeps the review hold and raises no interruption, while the same review that fits applies', async () => {
    await heldForFiftyDeletes();
    const review = settling.currentReview;
    if (review === null) throw new Error('no review');
    const exact = { ...expectation(), reviewId: review.reviewId, revision: review.revision };
    let fits = false;
    settling.dispose();
    settling = build({
      capabilities: () => ({ executableVariants: ['document_delete'] }),
      run: async (batch) => {
        runs.push(batch);
        return fits
          ? { kind: 'applied' }
          : { kind: 'too-large', message: 'This review has more changes than one batch' };
      },
    });
    expect(await settling.reviewApprove(exact)).toMatchObject({
      ok: false,
      reason: 'too-large',
      message: 'This review has more changes than one batch',
    });
    expect(gate.holds()).toEqual(['bulk-review-required']);
    expect(settling.currentReview?.revision).toBe(review.revision);

    fits = true;
    expect(await settling.reviewApprove({ ...exact, generation: gate.generation })).toMatchObject({
      ok: true,
      review: null,
    });
    expect(runs).toHaveLength(2);
    expect(gate.holds()).toEqual([]);
  });

  test('overlapping approval and resume commands refuse busy instead of queuing', async () => {
    const { promise: blocked, resolve: release } = Promise.withResolvers<void>();
    const run = vi.fn(async () => {
      await blocked;
      return { kind: 'applied' as const };
    });
    settling.dispose();
    settling = build({ capabilities: () => ({ executableVariants: OPERATION_VARIANTS }), run });
    await heldForFiftyDeletes();
    const snapshot = settling.currentReview;
    if (snapshot === null) throw new Error('expected review');
    const request = { ...expectation(), reviewId: snapshot.reviewId, revision: snapshot.revision };
    const first = settling.reviewApprove(request);
    const second = settling.reviewApprove(request);
    const resume = settling.reviewResume(request);
    release();
    expect(await second).toMatchObject({ ok: false, reason: 'busy' });
    expect(await resume).toMatchObject({ ok: false, reason: 'busy' });
    expect(await first).toMatchObject({ ok: true, review: null });
    expect(run).toHaveBeenCalledTimes(1);
    expect(gate.holds()).toEqual([]);
  });

  test('recovery excludes approval and resume commands and releases its lock after completion', async () => {
    await heldForFiftyDeletes();
    const snapshot = settling.currentReview;
    if (snapshot === null) throw new Error('expected review');
    const request = { ...expectation(), reviewId: snapshot.reviewId, revision: snapshot.revision };
    const { promise: blocked, resolve: release } = Promise.withResolvers<void>();
    const recovered = settling.recoverReviewedChanges(() => blocked);
    expect(await settling.reviewApprove(request)).toMatchObject({ ok: false, reason: 'busy' });
    expect(await settling.reviewResume(request)).toMatchObject({ ok: false, reason: 'busy' });
    const overlap = vi.fn(async () => {});
    await settling.recoverReviewedChanges(overlap);
    expect(overlap).not.toHaveBeenCalled();
    release();
    await recovered;
    await settling.recoverReviewedChanges(overlap);
    expect(overlap).toHaveBeenCalledOnce();
  });

  test('recovery is deferred while an approval owns the command lock', async () => {
    const { promise: blocked, resolve: release } = Promise.withResolvers<void>();
    const run = vi.fn(async () => {
      await blocked;
      return { kind: 'applied' as const };
    });
    settling.dispose();
    settling = build({ capabilities: () => ({ executableVariants: OPERATION_VARIANTS }), run });
    await heldForFiftyDeletes();
    const snapshot = settling.currentReview;
    if (snapshot === null) throw new Error('expected review');
    const approval = settling.reviewApprove({
      ...expectation(),
      reviewId: snapshot.reviewId,
      revision: snapshot.revision,
    });
    const recover = vi.fn(async () => {});
    await settling.recoverReviewedChanges(recover);
    expect(recover).not.toHaveBeenCalled();
    release();
    expect(await approval).toMatchObject({ ok: true });
    await settling.recoverReviewedChanges(recover);
    expect(recover).toHaveBeenCalledOnce();
  });

  test('a resume in flight also refuses approvals and another resume', async () => {
    await heldForFiftyDeletes();
    host.local = host.baseline.map((entity) => present(entity.relPath.slice(0, -3), entity.digest));
    const refreshed = await settling.reviewRefresh(expectation());
    if (!refreshed.ok || refreshed.review === null) throw new Error('expected zero-change review');
    const { promise: blocked, resolve: release } = Promise.withResolvers<void>();
    host.schedule = async (task) => {
      await blocked;
      return task();
    };
    const request = {
      ...expectation(),
      reviewId: refreshed.review.reviewId,
      revision: refreshed.review.revision,
    };
    const first = settling.reviewResume(request);
    const second = settling.reviewResume(request);
    const approve = settling.reviewApprove(request);
    release();
    expect(await second).toMatchObject({ ok: false, reason: 'busy' });
    expect(await approve).toMatchObject({ ok: false, reason: 'busy' });
    expect(await first).toMatchObject({ ok: true, review: null });
  });

  test('an interrupted retired review cannot leave an orphan interruption hold', async () => {
    const { promise: blocked, resolve: release } = Promise.withResolvers<void>();
    const { promise: started, resolve: entered } = Promise.withResolvers<void>();
    settling.dispose();
    settling = build({
      capabilities: () => ({ executableVariants: OPERATION_VARIANTS }),
      run: async () => {
        entered();
        await blocked;
        return { kind: 'interrupted', message: 'stale' };
      },
    });
    await heldForFiftyDeletes();
    const snapshot = settling.currentReview;
    if (snapshot === null) throw new Error('expected review');
    const first = settling.reviewApprove({
      ...expectation(),
      reviewId: snapshot.reviewId,
      revision: snapshot.revision,
    });
    await started;
    expect(settling.completeApplied(snapshot.reviewId)).toBe(true);
    release();
    expect(await first).toMatchObject({ ok: false, reason: 'interrupted' });
    expect(gate.holds()).toEqual([]);
  });

  test.each(['local-path-refused', 'local-unreadable', 'unsupported-attachment'] as const)(
    'a pre-registration %s result names a file remedy without an interrupted hold',
    async (code) => {
      settling.dispose();
      settling = build({
        capabilities: () => ({ executableVariants: OPERATION_VARIANTS }),
        run: async () => ({ kind: 'stale', staleReasons: [{ code, subject: 'blocked.png' }] }),
      });
      await heldForFiftyDeletes();
      const review = settling.currentReview;
      if (review === null) throw new Error('expected review');
      const result = await settling.reviewApprove({
        ...expectation(),
        reviewId: review.reviewId,
        revision: review.revision,
      });
      expect(result).toMatchObject({
        ok: false,
        reason: 'review-stale',
        staleReasons: [{ code, subject: 'blocked.png' }],
      });
      if (result.ok) throw new Error('invalid review applied');
      expect(result.message).toContain('blocked.png');
      expect(result.message).toContain('fix or replace');
      expect(result.message).toContain('exclude');
      expect(result.message).not.toContain('refresh it');
      expect(gate.holds()).toEqual(['bulk-review-required']);
    },
  );

  test.each([
    [new DaemonAuthenticationError(401), 'authentication-required'],
    [new DocumentAdmissionRefused(), 'admission-changed'],
    [Object.assign(new Error('file unreadable'), { code: 'EACCES' }), 'local-unreadable'],
    [new Error('failed to inspect review'), 'check-failed'],
  ] as const)(
    'an approval freshness failure retains its typed cause %s / %s and never reaches the runner',
    async (error, failureCode) => {
      await heldForFiftyDeletes();
      const review = settling.currentReview;
      if (review === null) throw new Error('expected review');
      host.reviewCloud = () => ({
        bind: async (operations) => ({ operations, gaps: [] }),
        observe: async (guards) => echoGuards(guards),
        missingDocuments: async () => new Set(),
      });
      host.observeError = error;
      expect(await settling.reviewStatus(expectation())).toMatchObject({
        ok: true,
        freshness: { checked: false, why: 'check-failed', failureCode },
      });
      const result = await settling.reviewApprove({
        ...expectation(),
        reviewId: review.reviewId,
        revision: review.revision,
      });
      expect(result).toMatchObject({
        ok: false,
        reason: 'failed',
        failureCode,
        message: expect.stringContaining('Nothing was applied'),
      });
      expect(runs).toEqual([]);
      expect(gate.holds()).toEqual(['bulk-review-required']);
      expect(settling.currentReview?.revision).toBe(review.revision);
    },
  );

  test('an actual root-listing refusal remains a folder-level freshness cause instead of file repair or reconnect advice', async () => {
    await heldForFiftyDeletes();
    const review = settling.currentReview;
    if (review === null) throw new Error('expected review');
    let failed: unknown;
    try {
      await observeSettled(
        {
          boundFolder: folder,
          baseline: () => ({ entities: [], excluded: [] }),
          lane: () => null,
          assertAdmitted: () => {},
          readDocument: async () => ({ kind: 'absent' }),
          walk: async () => ({
            document: [],
            asset: [],
            entryFailures: [],
            outOfScope: 0,
            unlisted: [
              {
                dir: folder,
                err: Object.assign(new Error('root access denied'), { code: 'EACCES' }),
              },
            ],
          }),
        },
        { kind: 'rescan' },
      );
    } catch (error) {
      failed = error;
    }
    expect(failed).toBeInstanceOf(RootUnavailableError);
    if (!(failed instanceof Error)) throw new Error('root read unexpectedly succeeded');
    host.observeError = failed;
    host.reviewCloud = () => ({
      bind: async (operations) => ({ operations, gaps: [] }),
      observe: async (guards) => echoGuards(guards),
      missingDocuments: async () => new Set(),
    });
    expect(await settling.reviewStatus(expectation())).toMatchObject({
      ok: true,
      freshness: { checked: false, why: 'root-unavailable', failureCode: 'folder-unavailable' },
    });
    const result = await settling.reviewApprove({
      ...expectation(),
      reviewId: review.reviewId,
      revision: review.revision,
    });
    expect(result).toMatchObject({
      ok: false,
      reason: 'failed',
      failureCode: 'folder-unavailable',
      message: expect.stringContaining('folder access'),
    });
    expect(runs).toEqual([]);
    if (result.ok) throw new Error('unreadable folder applied');
    expect(result.message).not.toMatch(/Reconnect|remove or exclude the file/);
  });

  test('a fresh permanent dependency gap keeps its typed remedy without telling the caller to refresh', async () => {
    settling.dispose();
    settling = build({
      capabilities: () => ({ executableVariants: OPERATION_VARIANTS }),
      run: async () => ({
        kind: 'stale',
        staleReasons: [
          {
            code: 'dependencies-incomplete',
            subject: 'moved.md',
            dependency: { path: 'moved.md', reason: 'too-large' },
          },
        ],
      }),
    });
    await heldForFiftyDeletes();
    const review = settling.currentReview;
    if (review === null) throw new Error('expected review');
    const result = await settling.reviewApprove({
      ...expectation(),
      reviewId: review.reviewId,
      revision: review.revision,
    });
    expect(result).toMatchObject({
      ok: false,
      reason: 'review-stale',
      staleReasons: [
        { code: 'dependencies-incomplete', dependency: { path: 'moved.md', reason: 'too-large' } },
      ],
    });
    if (result.ok) throw new Error('a dependency gap applied');
    expect(result.message).toContain('Resolve the dependency issue or undo the renames');
    expect(result.message).not.toMatch(/refresh/i);
    expect(gate.holds()).toEqual(['bulk-review-required']);
  });

  test('a typed zero-send approval failure reaches the public command without raising an interrupted hold', async () => {
    settling.dispose();
    settling = build({
      capabilities: () => ({ executableVariants: OPERATION_VARIANTS }),
      run: async () => ({
        kind: 'failed',
        failureCode: 'cloud-unavailable',
        message: 'The cloud could not be checked. Nothing was applied.',
      }),
    });
    await heldForFiftyDeletes();
    const review = settling.currentReview;
    if (review === null) throw new Error('expected review');
    expect(
      await settling.reviewApprove({
        ...expectation(),
        reviewId: review.reviewId,
        revision: review.revision,
      }),
    ).toMatchObject({ ok: false, reason: 'failed', failureCode: 'cloud-unavailable' });
    expect(gate.holds()).toEqual(['bulk-review-required']);
  });

  test('approval of a fresh review reaches the runner only when it can execute every variant, and never clears the hold otherwise', async () => {
    await heldForFiftyDeletes();
    const review = settling.currentReview;
    if (review === null) throw new Error('no review');
    const exact = { ...expectation(), reviewId: review.reviewId, revision: review.revision };
    expect(await settling.reviewApprove(exact)).toMatchObject({
      ok: false,
      reason: 'upgrade-required',
      missingVariants: ['document_delete'],
    });
    expect(runs).toEqual([]);
    expect(gate.holds()).toEqual(['bulk-review-required']);

    settling.dispose();
    settling = build({
      capabilities: () => ({ executableVariants: ['document_delete'] }),
      run: async (batch) => {
        runs.push(batch);
        return { kind: 'applied' };
      },
    });
    const applied = await settling.reviewApprove({ ...exact, generation: gate.generation });
    expect(applied).toMatchObject({ ok: true, review: null });
    expect(runs.map((batch) => batch.snapshot.revision)).toEqual([review.revision]);
    expect(gate.holds()).toEqual([]);
    expect(custody.reviewsFor(identity.workspaceId).current()).toBeNull();
  });

  test('reject hands the exact reviewed snapshot and generation to the folder, then clears the review hold and retires the review', async () => {
    await heldForFiftyDeletes();
    const review = settling.currentReview;
    if (review === null) throw new Error('no review');
    const reverted: { revision: string; generation: number }[] = [];
    host.revertReview = async (snapshot, generation) => {
      reverted.push({ revision: snapshot.revision, generation });
      return { kind: 'reverted' };
    };
    const exact = { ...expectation(), reviewId: review.reviewId, revision: review.revision };
    const result = await settling.reviewReject(exact);
    expect(result).toMatchObject({ ok: true, review: null });
    expect(reverted).toEqual([{ revision: review.revision, generation: exact.generation }]);
    expect(runs).toEqual([]);
    expect(gate.holds()).toEqual([]);
    expect(custody.reviewsFor(identity.workspaceId).current()).toBeNull();
  });

  test('reject refuses a stale review without touching the folder', async () => {
    await heldForFiftyDeletes();
    const review = settling.currentReview;
    if (review === null) throw new Error('no review');
    let touched = false;
    host.revertReview = async () => {
      touched = true;
      return { kind: 'reverted' };
    };
    host.local = [present('d0', 'base-d0'), ...host.local.slice(1)];
    settling.signal({ scope: 'path', relPath: 'd0.md' }, 'relevant');
    time.advance(1_000);
    const stale = await settling.reviewReject({
      ...expectation(),
      reviewId: review.reviewId,
      revision: review.revision,
    });
    expect(stale).toMatchObject({ ok: false, reason: 'review-stale' });
    expect(touched).toBe(false);
    expect(gate.holds()).toEqual(['bulk-review-required']);
  });

  test('a reject that stops partway keeps the review hold, marks the review stale, says the folder was partly put back and names the file it left', async () => {
    await heldForFiftyDeletes();
    const review = settling.currentReview;
    if (review === null) throw new Error('no review');
    host.revertReview = async () => ({
      kind: 'stopped',
      reason: 'held',
      path: 'd3.md',
      changed: true,
      inTrash: [],
    });
    const result = await settling.reviewReject({
      ...expectation(),
      reviewId: review.reviewId,
      revision: review.revision,
    });
    expect(result).toMatchObject({ ok: false, reason: 'interrupted' });
    if (result.ok) throw new Error('a stopped reject succeeded');
    expect(result.failureCode).toBeUndefined();
    expect(result.message).toBe(
      'Putting the folder back stopped because folder sync paused for another reason before d3.md was put back. d3.md was left as it is, and any files put back earlier stay that way. Resolve that pause, then review the changes again.',
    );
    expect(gate.holds()).toEqual(['bulk-review-required']);
    expect(settling.currentReview?.revision).toBe(review.revision);
    expect(settling.eventSummary()?.stale).toBe(true);
  });

  test.each([
    ['publication-pending', 'Wait until it is published, then review the changes again.'],
    ['failed', 'Review the changes again.'],
  ] as const)(
    'a reject that stops partway on %s asks for a fresh review instead of a retry of the stale one',
    async (stop, remedy) => {
      await heldForFiftyDeletes();
      const review = settling.currentReview;
      if (review === null) throw new Error('no review');
      host.revertReview = async () => ({
        kind: 'stopped',
        reason: stop,
        path: 'd3.md',
        changed: true,
        inTrash: [],
      });
      const result = await settling.reviewReject({
        ...expectation(),
        reviewId: review.reviewId,
        revision: review.revision,
      });
      expect(result).toMatchObject({ ok: false, reason: 'interrupted' });
      if (result.ok) throw new Error('a stopped reject succeeded');
      expect(result.message.endsWith(` ${remedy}`)).toBe(true);
      expect(result.message).not.toContain('Try again');
    },
  );

  test('a reject whose first step could not put a moved file back names that file as left in the sync trash and marks the review stale', async () => {
    await heldForFiftyDeletes();
    const review = settling.currentReview;
    if (review === null) throw new Error('no review');
    host.revertReview = async () => ({
      kind: 'stopped',
      reason: 'failed',
      path: 'd3.md',
      changed: true,
      inTrash: ['d3-renamed.md'],
    });
    const result = await settling.reviewReject({
      ...expectation(),
      reviewId: review.reviewId,
      revision: review.revision,
    });
    expect(result).toMatchObject({ ok: false, reason: 'interrupted' });
    if (result.ok) throw new Error('a stopped reject succeeded');
    expect(result.message).toBe(
      'Putting the folder back stopped because d3.md could not be put back. d3-renamed.md was left in the sync trash, and any files put back earlier stay that way. Review the changes again.',
    );
    expect(gate.holds()).toEqual(['bulk-review-required']);
    expect(settling.eventSummary()?.stale).toBe(true);
  });

  test.each([
    [
      'local-changed',
      { reason: 'review-stale', staleReasons: [{ code: 'local-changed', subject: 'd3.md' }] },
      'because d3.md changed after the review was shown',
    ],
    [
      'local-unreadable',
      { reason: 'review-stale', staleReasons: [{ code: 'local-path-refused', subject: 'd3.md' }] },
      'because d3.md could not be read. Make the file readable or remove it',
    ],
    ['publication-pending', { reason: 'failed' }, 'because d3.md is still being published'],
    [
      'held',
      { reason: 'failed', failureCode: 'held' },
      'because folder sync paused for another reason before d3.md was put back',
    ],
    [
      'state-changed',
      { reason: 'stale' },
      'because the folder sync state changed before d3.md was put back',
    ],
    ['failed', { reason: 'failed' }, 'because d3.md could not be put back'],
  ] as const)(
    'a reject that stops on %s before moving anything says nothing was put back and names that cause',
    async (stop, refusal, cause) => {
      await heldForFiftyDeletes();
      const review = settling.currentReview;
      if (review === null) throw new Error('no review');
      host.revertReview = async () => ({
        kind: 'stopped',
        reason: stop,
        path: 'd3.md',
        changed: false,
        inTrash: [],
      });
      const result = await settling.reviewReject({
        ...expectation(),
        reviewId: review.reviewId,
        revision: review.revision,
      });
      expect(result).toMatchObject({ ok: false, ...refusal });
      if (result.ok) throw new Error('a stopped reject succeeded');
      expect(result.failureCode).toBe('failureCode' in refusal ? refusal.failureCode : undefined);
      expect(result.message).toContain(`Nothing was put back ${cause}`);
      expect(gate.holds()).toEqual(['bulk-review-required']);
      expect(settling.eventSummary()?.stale).toBe(false);
    },
  );

  test('reject refuses with the other pause named when the folder will not grant it, and refuses outright when the folder cannot put changes back', async () => {
    await heldForFiftyDeletes();
    const review = settling.currentReview;
    if (review === null) throw new Error('no review');
    const exact = { ...expectation(), reviewId: review.reviewId, revision: review.revision };
    expect(await settling.reviewReject(exact)).toMatchObject({ ok: false, reason: 'failed' });
    host.revertReview = async () => ({
      kind: 'refused',
      reason: 'held',
      holds: ['branch-mismatch'],
    });
    const held = await settling.reviewReject(exact);
    expect(held).toMatchObject({ ok: false, reason: 'failed', failureCode: 'held' });
    if (held.ok) throw new Error('a held reject succeeded');
    expect(held.message).toContain('branch-mismatch');
    expect(gate.holds()).toEqual(['bulk-review-required']);
    expect(settling.currentReview?.revision).toBe(review.revision);
  });

  test('activity during a hold marks the review stale, and approval waits for it to settle and then refuses the stale revision', async () => {
    await heldForFiftyDeletes();
    const review = settling.currentReview;
    if (review === null) throw new Error('no review');
    host.local = [present('d0', 'base-d0'), ...host.local.slice(1)];
    settling.signal({ scope: 'path', relPath: 'd0.md' }, 'relevant');
    expect(settling.eventSummary()?.stale).toBe(true);
    const exact = { ...expectation(), reviewId: review.reviewId, revision: review.revision };
    expect(await settling.reviewApprove(exact)).toMatchObject({ ok: false, reason: 'settling' });
    time.advance(1_000);
    const stale = await settling.reviewApprove(exact);
    expect(stale).toMatchObject({ ok: false, reason: 'review-stale' });
    if (stale.ok) throw new Error('approved a stale review');
    expect(stale.staleReasons?.map((reason) => reason.code)).toEqual(
      expect.arrayContaining(['local-changed', 'candidate-removed']),
    );
  });

  test('refresh records a new revision without carrying anything forward, and a zero-change refresh resumes only through resume', async () => {
    await heldForFiftyDeletes();
    const first = settling.currentReview;
    if (first === null) throw new Error('no review');
    host.local = host.baseline.map((entity) => present(entity.relPath.slice(0, -3), entity.digest));
    const refreshed = await settling.reviewRefresh(expectation());
    if (!refreshed.ok || refreshed.review === null) throw new Error('refresh failed');
    expect(refreshed.review.revision).not.toBe(first.revision);
    expect(refreshed.review.sequence).toBeGreaterThan(first.sequence);
    expect(refreshed.review.zeroChange).toBe(true);
    expect(gate.holds()).toEqual(['bulk-review-required']);
    expect(
      custody
        .reviewsFor(identity.workspaceId)
        .history()
        .map((entry) => entry.revision),
    ).toEqual([first.revision]);

    gate.raise('git-unverified', { cause: 'test' });
    expect(
      await settling.reviewResume({
        ...expectation(),
        reviewId: refreshed.review.reviewId,
        revision: refreshed.review.revision,
      }),
    ).toMatchObject({ ok: false, reason: 'review-stale' });
    const again = await settling.reviewRefresh(expectation());
    if (!again.ok || again.review === null) throw new Error('refresh failed');
    const resumed = await settling.reviewResume({
      ...expectation(),
      reviewId: again.review.reviewId,
      revision: again.review.revision,
    });
    expect(resumed).toMatchObject({ ok: true, review: null });
    expect(gate.holds()).toEqual(['git-unverified']);
  });

  test('resume refuses a review that still holds changes', async () => {
    await heldForFiftyDeletes();
    const review = settling.currentReview;
    if (review === null) throw new Error('no review');
    expect(
      await settling.reviewResume({
        ...expectation(),
        reviewId: review.reviewId,
        revision: review.revision,
      }),
    ).toMatchObject({ ok: false, reason: 'not-zero-change' });
    expect(gate.holds()).toEqual(['bulk-review-required']);
  });

  test('pages come from the current revision or a retained earlier one, and a cursor from another revision is stale', async () => {
    await heldForFiftyDeletes();
    const first = settling.currentReview;
    if (first === null) throw new Error('no review');
    const page = settling.reviewPage({ ...expectation(), cursor: null });
    if (!page.ok) throw new Error(page.message);
    expect(page.page).toMatchObject({ revision: first.revision, complete: true });
    expect(page.page.entries).toHaveLength(50);
    host.local = host.local.slice(1);
    const refreshed = await settling.reviewRefresh(expectation());
    if (!refreshed.ok || refreshed.review === null) throw new Error('refresh failed');
    expect(settling.reviewPage({ ...expectation(), cursor: `${first.revision}:1` })).toMatchObject({
      ok: false,
      reason: 'stale-cursor',
    });
    const historical = settling.reviewPage({ ...expectation(), revision: first.revision });
    if (!historical.ok) throw new Error(historical.message);
    expect(historical.page.revision).toBe(first.revision);
    expect(settling.reviewPage({ ...expectation(), revision: 'e'.repeat(64) })).toMatchObject({
      ok: false,
      reason: 'review-mismatch',
    });
  });

  test('keep paused records the choice for the current revision and changes nothing else', async () => {
    await heldForFiftyDeletes();
    const kept = settling.reviewKeepPaused(expectation());
    expect(kept).toMatchObject({ ok: true });
    if (!kept.ok) throw new Error('keep paused failed');
    expect(kept.review?.keptPausedAtMs).toBe(kept.keptPausedAtMs);
    expect(gate.holds()).toEqual(['bulk-review-required']);
    expect(host.published).toEqual([]);
  });

  function restartUnderAnotherPolicy(): void {
    settling.dispose();
    const raw = new DatabaseSync(dbPath);
    raw.exec('UPDATE binding_review SET policy_version = 99');
    raw.close();
    settling = build();
  }

  test('a review recorded under another detector policy version is not approvable after a restart, and its hold stops claiming a bulk change', async () => {
    await heldForFiftyDeletes();
    const review = settling.currentReview;
    if (review === null) throw new Error('no review');
    expect(gate.causes('bulk-review-required').map((hold) => hold.detail)).toEqual([
      { cause: 'bulk-change' },
    ]);
    restartUnderAnotherPolicy();
    expect(settling.currentReview).toBeNull();
    expect(settling.eventSummary()).toMatchObject({ revision: null, stale: true });
    expect(gate.holds()).toEqual(['bulk-review-required']);
    expect(gate.causes('bulk-review-required').map((hold) => hold.detail)).toEqual([{}]);
    expect(
      await settling.reviewApprove({
        ...expectation(),
        reviewId: review.reviewId,
        revision: review.revision,
      }),
    ).toMatchObject({ ok: false, reason: 'no-review' });
    const refreshed = await settling.reviewRefresh(expectation());
    expect(refreshed).toMatchObject({ ok: true, review: { counts: { affected: 50 } } });
    expect(gate.holds()).toEqual(['bulk-review-required']);
    expect(gate.causes('bulk-review-required').map((hold) => hold.detail)).toEqual([{}]);
  });

  test('a link review recorded under another detector policy version still names the link after a restart', async () => {
    host.heldLinks = () => [{ path: 'notes', cause: 'link-held' }];
    host.baseline = [doc('a')];
    host.local = [present('a', 'edited')];
    settling.signal({ scope: 'path', relPath: 'a.md' }, 'relevant');
    await quiet();
    expect(settling.currentReview).not.toBeNull();
    restartUnderAnotherPolicy();
    expect(settling.currentReview).toBeNull();
    expect(gate.causes('bulk-review-required').map((hold) => hold.detail)).toEqual([
      { cause: 'link-held', path: 'notes' },
    ]);
  });

  test('a binding hint marks every path dirty until the episode settles', async () => {
    settling.signal({ scope: 'binding' }, 'relevant');
    expect(settling.covers('anything/at/all.md')).toBe(true);
    await quiet();
    expect(settling.covers('anything/at/all.md')).toBe(false);
  });

  test('a review whose rename dependencies were not fully enumerated is never handed to the runner, and a complete enumeration is', async () => {
    let gaps = true;
    const port: ReviewCloudPort = {
      bind: async (operations) => {
        const rename = operations.find((op) => op.kind === 'rename');
        return {
          operations,
          gaps:
            gaps && rename !== undefined
              ? [{ operationId: rename.operationId, path: 'a.md', reason: 'too-large' }]
              : [],
        };
      },
      observe: async (guards) => echoGuards(guards),
      missingDocuments: async () => new Set(),
    };
    host.reviewCloud = () => port;
    settling.dispose();
    settling = build({
      capabilities: () => ({ executableVariants: [...OPERATION_VARIANTS] }),
      run: async (batch) => {
        runs.push(batch);
        return { kind: 'applied' };
      },
    });
    host.baseline = [{ ...doc('a'), inode: '7' }];
    host.local = [
      absent('a'),
      { kind: 'present', lane: 'document', relPath: 'b.md', digest: 'base-a', inode: '7' },
    ];
    host.cloudItems.set(documentItemId('a'), { kind: 'present', version: 'v1' });
    gate.raise('bulk-review-required', { cause: 'test' });
    const first = await settling.reviewRefresh(expectation());
    if (!first.ok || first.review === null) throw new Error('refresh failed');
    expect(first.review.dependenciesPending).toBe(true);
    const refused = await settling.reviewApprove({
      ...expectation(),
      reviewId: first.review.reviewId,
      revision: first.review.revision,
    });
    expect(refused).toMatchObject({ ok: false, reason: 'review-stale' });
    if (refused.ok) throw new Error('approved an incomplete rename');
    expect(refused.staleReasons).toEqual([
      {
        code: 'dependencies-incomplete',
        subject: 'a.md',
        dependency: { path: 'a.md', reason: 'too-large' },
      },
    ]);
    expect(runs).toEqual([]);

    gaps = false;
    const second = await settling.reviewRefresh(expectation());
    if (!second.ok || second.review === null) throw new Error('refresh failed');
    expect(second.review.dependenciesPending).toBe(false);
    expect(
      await settling.reviewApprove({
        ...expectation(),
        reviewId: second.review.reviewId,
        revision: second.review.revision,
      }),
    ).toMatchObject({ ok: true });
    expect(runs).toHaveLength(1);
    expect(gate.holds()).toEqual([]);
  });

  test('an approval that applied clears an interruption hold left by an earlier attempt along with the review hold', async () => {
    await heldForFiftyDeletes();
    gate.raise('batch-interrupted', { cause: 'approved-batch' });
    settling.dispose();
    settling = build({
      capabilities: () => ({ executableVariants: [...OPERATION_VARIANTS] }),
      run: async () => ({ kind: 'applied' }),
    });
    const refreshed = await settling.reviewRefresh(expectation());
    if (!refreshed.ok || refreshed.review === null) throw new Error('refresh failed');
    expect(
      await settling.reviewApprove({
        ...expectation(),
        reviewId: refreshed.review.reviewId,
        revision: refreshed.review.revision,
      }),
    ).toMatchObject({ ok: true });
    expect(gate.holds()).toEqual([]);
  });

  test('a recovered approval completes only the current review, clearing its review and interruption holds', async () => {
    await heldForFiftyDeletes();
    gate.raise('batch-interrupted', { cause: 'restart' });
    const review = settling.currentReview;
    if (review === null) throw new Error('no review');
    expect(settling.completeApplied('another-review')).toBe(false);
    expect(gate.holds()).toEqual(['bulk-review-required', 'batch-interrupted']);
    expect(settling.completeApplied(review.reviewId)).toBe(true);
    expect(gate.holds()).toEqual([]);
    expect(settling.currentReview).toBeNull();
  });

  test('a link held back by pages in the cloud folder raises a review whose cause says the cloud folder holds it', async () => {
    host.heldLinks = () => [{ path: 'notes', cause: 'link-cloud-not-empty' }];
    host.baseline = [doc('a')];
    host.local = [present('a', 'edited')];
    settling.signal({ scope: 'path', relPath: 'a.md' }, 'relevant');
    await quiet();
    expect(host.published).toEqual([]);
    expect(gate.causes('bulk-review-required').map((hold) => hold.detail)).toEqual([
      { cause: 'link-cloud-not-empty', path: 'notes' },
    ]);
  });

  test('a link held back by unsynced folder content raises a review naming that folder for an ordinary change instead of publishing it', async () => {
    host.heldLinks = () => [{ path: 'notes', cause: 'link-held' }];
    host.baseline = [doc('a')];
    host.local = [present('a', 'edited')];
    settling.signal({ scope: 'path', relPath: 'a.md' }, 'relevant');
    await quiet();
    expect(host.published).toEqual([]);
    expect(gate.holds()).toEqual(['bulk-review-required']);
    expect(gate.causes('bulk-review-required').map((hold) => hold.detail)).toEqual([
      { cause: 'link-held', path: 'notes' },
    ]);
    expect(
      settling.currentReview?.operations.map(
        (operation) => operation.destinationPath ?? operation.sourcePath,
      ),
    ).toEqual(['a.md']);
  });

  test('a staged conflict choice raises a review even for an ordinary change, and that review needs Apply rather than Resume', async () => {
    const choice: StagedConflictChoice = {
      conflictId: 'c',
      path: 'c.md',
      local: { kind: 'present', digest: 'ours' },
      cloud: { kind: 'version', itemId: 'document:c', version: 'v-c' },
      strategy: 'cloud',
      manualDigest: null,
    };
    host.stagedCount = () => 1;
    host.stagedReview = async () => ({
      choices: [choice],
      operations: [],
      effects: [
        {
          effectId: 'take-cloud:c',
          kind: 'replace',
          conflictId: 'c',
          path: 'c.md',
          fromPath: null,
          expectedLocal: { kind: 'present', digest: 'ours' },
          landDigest: 'theirs',
          cloudSource: choice.cloud,
          dependsOn: [],
        },
      ],
      local: new Map([['c.md', { kind: 'present', digest: 'ours' }]]),
      reserved: new Set(['document:c']),
    });
    host.baseline = [doc('a')];
    host.local = [present('a', 'edited')];
    settling.signal({ scope: 'path', relPath: 'a.md' }, 'relevant');
    await quiet();
    expect(host.published).toEqual([]);
    expect(gate.holds()).toEqual(['bulk-review-required']);
    const review = settling.currentReview;
    if (review === null) throw new Error('no review');
    expect(review.stagedChoices).toEqual([choice]);
    expect(review.localEffects.map((effect) => effect.effectId)).toEqual(['take-cloud:c']);
    expect(isZeroChangeReview(review)).toBe(false);
    expect(
      await settling.reviewResume({
        ...expectation(),
        reviewId: review.reviewId,
        revision: review.revision,
      }),
    ).toMatchObject({ ok: false, reason: 'not-zero-change' });
  });

  test('review item content answers only for the current revision and a key it holds', async () => {
    await heldForFiftyDeletes();
    const review = settling.currentReview;
    if (review === null) throw new Error('no review');
    host.itemContent = async (entry) => ({
      local: { kind: 'absent' },
      cloud: { kind: 'document', text: entry.kind },
    });
    const request = {
      bindingId: gate.bindingId ?? '',
      reviewId: review.reviewId,
      revision: review.revision,
    };
    const key = review.operations[0]?.operationId ?? '';
    expect(await settling.reviewItemContent({ ...request, itemKey: key })).toEqual({
      ok: true,
      local: { kind: 'absent' },
      cloud: { kind: 'document', text: 'operation' },
    });
    expect(await settling.reviewItemContent({ ...request, itemKey: 'missing' })).toMatchObject({
      ok: false,
      reason: 'not-found',
    });
    expect(
      await settling.reviewItemContent({ ...request, revision: 'f'.repeat(64), itemKey: key }),
    ).toMatchObject({ ok: false, reason: 'stale-review' });
  });

  test('an ordinary save records how long the binding waited and how long after its last change it published', async () => {
    const before = await folderSyncPoints();
    host.baseline = [doc('a')];
    host.local = [present('a', 'edited')];
    settling.signal({ scope: 'path', relPath: 'a.md' }, 'relevant');
    time.advance(400);
    settling.signal({ scope: 'path', relPath: 'a.md' }, 'relevant');
    await quiet();
    expect(host.published).toHaveLength(1);
    const after = await folderSyncPoints();
    expect(grewBy(before, after, SETTLING_WAIT, { outcome: 'published' })).toEqual({
      value: 1,
      sum: 1_400,
    });
    expect(grewBy(before, after, PUBLICATION_LATENCY)).toEqual({ value: 1, sum: 1_000 });
    expect(grewBy(before, after, SETTLING_WAIT, { outcome: 'review' }).value).toBe(0);
    expect(grewBy(before, after, REVIEWS, { event: 'created' }).value).toBe(0);
  });

  test('a bulk plan ends its wait in review and publishes nothing, and each review command counts only when it is accepted', async () => {
    const before = await folderSyncPoints();
    await heldForFiftyDeletes();
    const held = await folderSyncPoints();
    expect(grewBy(before, held, SETTLING_WAIT, { outcome: 'review' })).toEqual({
      value: 1,
      sum: 1_000,
    });
    expect(grewBy(before, held, REVIEWS, { event: 'created' }).value).toBe(1);
    expect(grewBy(before, held, PUBLICATION_LATENCY).value).toBe(0);
    expect(host.published).toEqual([]);

    expect(settling.reviewKeepPaused({ ...expectation(), generation: 0 })).toMatchObject({
      ok: false,
    });
    expect(settling.reviewKeepPaused(expectation())).toMatchObject({ ok: true });
    const refreshed = await settling.reviewRefresh(expectation());
    if (!refreshed.ok || refreshed.review === null) throw new Error('refresh failed');
    const exact = {
      ...expectation(),
      reviewId: refreshed.review.reviewId,
      revision: refreshed.review.revision,
    };
    expect(await settling.reviewApprove({ ...exact, generation: 0 })).toMatchObject({
      ok: false,
      reason: 'stale',
    });
    expect(await settling.reviewApprove(exact)).toMatchObject({
      ok: false,
      reason: 'upgrade-required',
    });
    const refused = await folderSyncPoints();
    expect(grewBy(held, refused, REVIEWS, { event: 'kept-paused' }).value).toBe(1);
    expect(grewBy(held, refused, REVIEWS, { event: 'refreshed' }).value).toBe(1);
    expect(grewBy(held, refused, REVIEWS, { event: 'approved' }).value).toBe(0);

    settling.dispose();
    settling = build({
      capabilities: () => ({ executableVariants: ['document_delete'] }),
      run: async () => ({ kind: 'applied' }),
    });
    expect(await settling.reviewApprove({ ...exact, generation: gate.generation })).toMatchObject({
      ok: true,
    });
    const applied = await folderSyncPoints();
    expect(grewBy(refused, applied, REVIEWS, { event: 'approved' }).value).toBe(1);
    expect(grewBy(refused, applied, REVIEWS, { event: 'resumed' }).value).toBe(0);
  });

  test('only an accepted zero-change resume counts as resumed', async () => {
    await heldForFiftyDeletes();
    const review = settling.currentReview;
    if (review === null) throw new Error('no review');
    const before = await folderSyncPoints();
    expect(
      await settling.reviewResume({
        ...expectation(),
        reviewId: review.reviewId,
        revision: review.revision,
      }),
    ).toMatchObject({ ok: false, reason: 'not-zero-change' });
    expect(grewBy(before, await folderSyncPoints(), REVIEWS, { event: 'resumed' }).value).toBe(0);

    host.local = host.baseline.map((entity) => present(entity.relPath.slice(0, -3), entity.digest));
    const zero = await settling.reviewRefresh(expectation());
    if (!zero.ok || zero.review === null) throw new Error('refresh failed');
    expect(
      await settling.reviewResume({
        ...expectation(),
        reviewId: zero.review.reviewId,
        revision: zero.review.revision,
      }),
    ).toMatchObject({ ok: true });
    const after = await folderSyncPoints();
    expect(grewBy(before, after, REVIEWS, { event: 'resumed' }).value).toBe(1);
    expect(grewBy(before, after, REVIEWS, { event: 'refreshed' }).value).toBe(1);
  });

  test('a pass that finds the binding paused ends the wait as held and stops refreshing the waiting status', async () => {
    let refreshes = 0;
    host.statusChanged = () => {
      refreshes += 1;
    };
    host.baseline = [doc('a')];
    host.local = [present('a', 'edited')];
    for (let step = 0; step < 6; step += 1) {
      settling.signal({ scope: 'path', relPath: 'a.md' }, 'relevant');
      time.advance(900);
    }
    expect(refreshes).toBeGreaterThan(0);
    expect(settling.detail().phase).toBe('settling');
    expect(settling.detail().waitingSinceMs).not.toBeNull();

    const before = await folderSyncPoints();
    const observe = host.observe;
    host.observe = async (dirty) => {
      gate.raise('git-unverified', { cause: 'test' });
      return observe(dirty);
    };
    await quiet();
    expect(gate.holds()).toEqual(['git-unverified']);
    expect(host.published).toEqual([]);
    expect(grewBy(before, await folderSyncPoints(), SETTLING_WAIT, { outcome: 'held' })).toEqual({
      value: 1,
      sum: 6_400,
    });
    expect(settling.detail().waitingSinceMs).toBeNull();
    refreshes = 0;
    time.advance(30_000);
    expect(refreshes).toBe(0);
  });

  test('a classification that comes due while a Git check runs waits for the check to end and then publishes', async () => {
    host.baseline = [doc('a')];
    host.local = [present('a', 'edited')];
    const scheduled: Promise<unknown>[] = [];
    const schedule = host.schedule;
    host.schedule = <T>(task: () => Promise<T>): Promise<T> => {
      const run = schedule(task);
      scheduled.push(run);
      return run;
    };
    settling.signal({ scope: 'binding' }, 'relevant');
    gate.beginRecheck('git:index');
    expect(gate.phase).toBe('checking');

    time.advance(1_000);
    await Promise.all(scheduled);
    expect(scheduled).toHaveLength(1);
    time.advance(30_000);
    await Promise.all(scheduled);
    expect(host.observed).toEqual([]);
    expect(settling.detail()).toMatchObject({
      phase: 'quiet',
      outboundOpen: false,
      rescanRequired: true,
    });

    gate.endRecheck();
    expect(gate.holds()).toEqual([]);
    await vi.waitFor(() => expect(host.published).toHaveLength(1));
    expect(host.observed).toEqual([{ kind: 'rescan' }]);
    await settling.whenSettled();
    expect(gate.phase).toBe('ready');
  });

  test.each([
    [
      'a path change',
      { scope: 'path', relPath: 'a.md' },
      { kind: 'hints', hints: [{ relPath: 'a.md', scope: 'path' }] },
    ],
    ['a binding-wide change', { scope: 'binding' }, { kind: 'rescan' }],
  ] as const)(
    'a classification that a Git check overtakes for %s publishes nothing during the check and observes the same change again once the check ends',
    async (_label, hint, overtaken) => {
      host.baseline = [doc('a')];
      host.local = [present('a', 'edited')];
      const observe = host.observe;
      host.observe = async (dirty) => {
        if (host.observed.length === 0) gate.beginRecheck('git:index');
        return observe(dirty);
      };
      settling.signal(hint, 'relevant');
      time.advance(1_000);
      await vi.waitFor(() => expect(host.observed).toHaveLength(1));
      expect(host.observed).toEqual([overtaken]);
      expect(gate.phase).toBe('checking');
      time.advance(30_000);
      expect(host.published).toEqual([]);

      gate.endRecheck();
      expect(gate.holds()).toEqual([]);
      time.advance(1_000);
      await vi.waitFor(() => expect(host.published).toHaveLength(1));
      expect(host.observed).toEqual([overtaken, overtaken]);
      expect(host.published[0]?.local).toEqual([present('a', 'edited')]);
      await settling.whenSettled();
      expect(gate.phase).toBe('ready');
    },
  );

  test('past 4,096 distinct changed paths the binding stops tracking paths and the next pass rescans everything, and no path reaches a metric', async () => {
    for (let index = 0; index < 4_096; index += 1)
      settling.signal({ scope: 'path', relPath: `many/${index}.md` }, 'relevant');
    expect(settling.detail()).toMatchObject({ hintCount: 4_096, rescanRequired: false });
    expect(settling.covers('untouched/elsewhere.md')).toBe(false);
    await quiet();
    const tracked = host.observed.at(-1);
    expect(tracked?.kind === 'hints' ? tracked.hints.length : -1).toBe(4_096);

    for (let index = 0; index <= 4_096; index += 1)
      settling.signal({ scope: 'path', relPath: `more/${index}.md` }, 'relevant');
    expect(settling.detail()).toMatchObject({ hintCount: 0, rescanRequired: true });
    expect(settling.covers('untouched/elsewhere.md')).toBe(true);
    await quiet();
    expect(host.observed.at(-1)).toEqual({ kind: 'rescan' });

    const points = await folderSyncPoints();
    expect(points.length).toBeGreaterThan(0);
    expect(unboundedAttributes(points, ['many/', 'more/', '.md'])).toEqual([]);
    expect(
      unboundedAttributes([{ ...points[0], attributes: { outcome: 'more/1.md' } }], ['more/']),
    ).not.toEqual([]);
  });
});

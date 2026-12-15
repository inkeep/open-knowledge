import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { unknownRecoveryEvidence } from '@inkeep/openknowledge-sqlite-storage/local-projection/recovery-state';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { CustodyStore } from './custody-store.ts';
import type { DaemonEvent } from './events.ts';
import type { PublicationRecord } from './publication.ts';
import { type StuckMark, StuckRegistry, type StuckRegistryConfig } from './stuck-registry.ts';

const key = { workspaceId: 'ws-origin', docId: 'note' };
const mark: StuckMark = {
  docId: key.docId,
  relPath: 'note.md',
  reason: 'unreachable',
  owner: 'system',
  detail: 'read failed',
};
const permission: StuckMark = {
  ...mark,
  reason: 'permission',
  owner: 'user',
  detail: 'EACCES: permission denied',
};
const { owner: _observedOwner, ...observation } = mark;
const baseBytes = new TextEncoder().encode('Earlier agreed text');
const incomingBytes = new TextEncoder().encode('Published text');
const replicaBytes = Uint8Array.of(9, 8, 7);
const publication: PublicationRecord = {
  version: 2,
  id: 'aaaaaaaa-0000-0000-0000-000000000001',
  seq: 2,
  relPath: 'note.md',
  phase: 'held',
  holdReason: 'destination-recreated',
  accountedBytes: baseBytes,
  incomingBytes,
  displacedBytes: baseBytes,
  localBytes: null,
  stagedIdentity: '5:8',
  displacedIdentity: '5:7',
  publicationSucceeded: true,
  acknowledgedDestination: null,
  sourceRemoval: null,
};
const noObligations = {
  conflicts: [],
  quarantine: null,
  pendingOps: [],
  publication: null,
  publicationAbsence: null,
  baseAhead: false,
};
let dir: string;
let custody: CustodyStore;
let events: DaemonEvent[];

function registry(config: Partial<StuckRegistryConfig> = {}): StuckRegistry {
  return new StuckRegistry({
    custody,
    workspaceId: key.workspaceId,
    emit: (event) => events.push(event),
    reachable: () => true,
    now: () => 1_000,
    random: () => 0.5,
    ...config,
  });
}

function admitDownload(operationId: string): string {
  custody.startOriginalOperation({
    ...key,
    accountId: 'account',
    bindingId: 'binding',
    operationId,
    incidentId: 'download-incident',
    origin: 'cloud-appearance',
    evidence: unknownRecoveryEvidence(),
    startedAtMs: 1_000,
    deadlineAtMs: 901_000,
    maxAttempts: 6,
  });
  return operationId;
}

function reopen(): StuckRegistry {
  custody.close();
  custody = CustodyStore.open(join(dir, 'custody.db'));
  const restarted = registry();
  restarted.hydrate();
  restarted.announce();
  return restarted;
}

function settleContent(): void {
  custody.commit({
    key,
    seq: 1,
    replicaUpdate: replicaBytes,
    baseBytes,
    mapping: { relPath: 'note.md' },
  });
  expect(custody.readReplica(key)).toEqual({ seq: 1, updateBytes: replicaBytes });
  expect(custody.readBase(key)).toEqual({ seq: 1, baseBytes });
  expect(custody.readMapping(key)).toMatchObject({ relPath: 'note.md' });
}

function retirementObligations() {
  return {
    conflicts: custody.readConflicts(key, true),
    quarantine: custody.readQuarantine(key),
    pendingOps: custody.readPendingOps(key),
    publication: custody.readPublication(key),
    publicationAbsence: custody.readPublicationAbsence(key),
    baseAhead: custody.checkCustody(key).baseAhead,
  };
}

function retainedArtifacts() {
  return {
    ...retirementObligations(),
    replica: custody.readReplica(key),
    base: custody.readBase(key),
    mapping: custody.readMapping(key),
    acknowledgedFile: custody.readAcknowledgedFile(key),
  };
}

function expectRetirementRefused(live: StuckRegistry, incidentId: string): void {
  const entry = structuredClone(live.get(key.docId));
  const status = custody.readDocStatus(key);
  expect(entry).toMatchObject({ incidentId, origin: 'excluded-download', owner: 'user' });
  expect(status).toMatchObject({ incidentId, origin: 'excluded-download', owner: 'user' });
  const snapshot = live.snapshot();
  const history = live.history();
  const emitted = structuredClone(events);
  const artifacts = retainedArtifacts();
  expect(live.clearExcludedDownload(key.docId, incidentId)).toBeNull();
  expect(live.get(key.docId)).toEqual(entry);
  expect(custody.readDocStatus(key)).toEqual(status);
  expect(live.snapshot()).toEqual(snapshot);
  expect(live.history()).toEqual(history);
  expect(events).toEqual(emitted);
  expect(retainedArtifacts()).toEqual(artifacts);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ok-download-origin-'));
  custody = CustodyStore.open(join(dir, 'custody.db'));
  events = [];
});

afterEach(() => {
  custody.close();
  rmSync(dir, { recursive: true, force: true });
});

test('excluded ownership is truthful in the live registry and storage, and admitted manual retry resumes', () => {
  const live = registry();
  const first = { ...live.mark(mark) };
  live.setRetryEnabled(key.docId, false);
  const expected = {
    ...first,
    owner: 'user',
    nextRetryAtMs: null,
    recovery: { ...first.recovery, lifecycle: 'blocked', nextDueAtMs: null },
  };
  expect(live.get(key.docId)).toEqual(expected);
  expect(live.all()).toEqual([expected]);
  expect(custody.readDocStatus(key)).toMatchObject({
    incidentId: first.incidentId,
    owner: 'user',
    nextRetryAtMs: null,
  });
  expect(live.snapshot()).toContainEqual(
    expect.objectContaining({ owner: 'user', nextRetryAt: null }),
  );
  expect(events.at(-1)).toMatchObject({ kind: 'doc-stuck', owner: 'user', nextRetryAt: null });
  live.setRetryEnabled(key.docId, true);
  expect(live.resetForManualRetry(key.docId)).toMatchObject({
    incidentId: first.incidentId,
    owner: 'system',
    attempts: 0,
    nextRetryAtMs: 1_000,
  });
  expect(live.dueForRetry(1)).toHaveLength(1);
});

test('a download-only incident retains its identity across another failure and restart, then retires', () => {
  const live = registry();
  const first = live.markExcludedDownload(mark);
  expect(live.markExcludedDownload(mark).incidentId).toBe(first.incidentId);
  expect(custody.readDocStatus(key)).toMatchObject({ origin: 'excluded-download', owner: 'user' });
  expect(custody.allDocStatus(key.workspaceId)).toEqual([custody.readDocStatus(key)]);
  const restarted = reopen();
  expect(restarted.get(key.docId)).toMatchObject({
    incidentId: first.incidentId,
    origin: 'excluded-download',
  });
  expect(restarted.clearExcludedDownload(key.docId, first.incidentId)).not.toBeNull();
  expect(custody.readDocStatus(key)).toBeNull();
  expect(restarted.snapshot()).toEqual([]);
  expect(restarted.history()).toContainEqual(
    expect.objectContaining({ incidentId: first.incidentId }),
  );
  expect(events.at(-1)).toMatchObject({ kind: 'doc-unstuck', incidentId: first.incidentId });
});

test.each(['user', 'system'] as const)(
  'an ordinary %s mark invalidates download ownership even with the same classification and identity',
  (owner) => {
    const live = registry();
    const first = live.markExcludedDownload(mark);
    const ordinary = live.mark({ ...mark, owner });
    const expectedOrdinary = { ...ordinary };
    expect(ordinary.incidentId).toBe(first.incidentId);
    const retained = custody.readDocStatus(key);
    expect(retained).not.toHaveProperty('origin');
    expect.soft(live.markExcludedDownload(mark)).toEqual(expectedOrdinary);
    const restarted = reopen();
    expect(restarted.clearExcludedDownload(key.docId, first.incidentId)).toBeNull();
    expect(custody.readDocStatus(key)).toEqual(retained);
    expect(restarted.snapshot()).toContainEqual(
      expect.objectContaining({ incidentId: first.incidentId, owner }),
    );
  },
);

test.each([null, 'unknown-origin'])(
  'an unproven stored origin %s cannot authorize download retirement',
  (origin) => {
    const live = registry();
    const first = live.mark(mark);
    const raw = new DatabaseSync(join(dir, 'custody.db'));
    try {
      raw
        .prepare('UPDATE doc_status SET origin = ? WHERE workspace_id = ? AND doc_id = ?')
        .run(origin, key.workspaceId, key.docId);
    } finally {
      raw.close();
    }
    const restarted = reopen();
    expect(custody.readDocStatus(key)).not.toHaveProperty('origin');
    expect(restarted.markExcludedDownload(mark).incidentId).toBe(first.incidentId);
    restarted.setRetryEnabled(key.docId, false);
    expect(restarted.clearExcludedDownload(key.docId, first.incidentId)).toBeNull();
    expect(restarted.get(key.docId)).toMatchObject({
      incidentId: first.incidentId,
      owner: 'user',
      nextRetryAtMs: null,
    });
    expect(custody.readDocStatus(key)).toMatchObject({
      incidentId: first.incidentId,
      owner: 'user',
      nextRetryAtMs: null,
    });
  },
);

test('retirement preserves same-document conflict and quarantine custody even with a stale download origin', () => {
  const live = registry();
  const first = live.markExcludedDownload(mark);
  custody.recordConflict(key, {
    reason: 'conflict',
    base: 'base',
    ours: 'private',
    theirs: 'cloud',
  });
  custody.recordQuarantine(key, { reason: 'private quarantine' });
  const conflicts = custody.readConflicts(key, true);
  expect(conflicts).toHaveLength(1);
  expect(live.clearExcludedDownload(key.docId, first.incidentId)).toBeNull();
  expect(custody.readDocStatus(key)).toMatchObject({ incidentId: first.incidentId });
  expect(custody.readConflicts(key, true)).toEqual(conflicts);
  expect(custody.readQuarantine(key)).toEqual({ reason: 'private quarantine' });
});

test('a completed older attempt cannot retire a replacement incident', () => {
  const live = registry();
  const firstId = live.markExcludedDownload(mark).incidentId;
  live.clear(key.docId, 'local');
  const replacementId = live.markExcludedDownload(mark).incidentId;
  expect(replacementId).not.toBe(firstId);
  expect(live.clearExcludedDownload(key.docId, firstId)).toBeNull();
  expect(custody.readDocStatus(key)).toMatchObject({ incidentId: replacementId });
  expect(live.clearExcludedDownload(key.docId, replacementId)).not.toBeNull();
});

test('conflict alone prevents excluded-download retirement', () => {
  const live = registry();
  const first = live.markExcludedDownload(mark);
  settleContent();
  const conflict = { reason: 'conflict', base: 'base', ours: 'private', theirs: 'cloud' };
  custody.recordConflict(key, conflict);
  expect(retirementObligations()).toEqual({
    ...noObligations,
    conflicts: [{ ...conflict, createdSeq: null }],
  });
  expectRetirementRefused(live, first.incidentId);
});

test('quarantine alone prevents excluded-download retirement', () => {
  const live = registry();
  const first = live.markExcludedDownload(mark);
  settleContent();
  const quarantine = { reason: 'private quarantine' };
  custody.recordQuarantine(key, quarantine);
  expect(retirementObligations()).toEqual({ ...noObligations, quarantine });
  expectRetirementRefused(live, first.incidentId);
});

test('pending ordinary operation alone prevents excluded-download retirement', () => {
  const live = registry();
  const first = live.markExcludedDownload(mark);
  settleContent();
  const pendingOps = [{ opId: 'ordinary-edit', payload: Uint8Array.of(4, 5, 6) }];
  custody.commitReplicaPhase({ key, seq: 2, replicaUpdate: replicaBytes, baseBytes, pendingOps });
  expect(retirementObligations()).toEqual({ ...noObligations, pendingOps });
  expectRetirementRefused(live, first.incidentId);
});

test('publication alone prevents excluded-download retirement', () => {
  const live = registry();
  const first = live.markExcludedDownload(mark);
  settleContent();
  custody.commitReplicaPhase({
    key,
    seq: 3,
    replicaUpdate: replicaBytes,
    baseBytes: incomingBytes,
  });
  custody.writePublication(key, publication);
  expect(retirementObligations()).toEqual({ ...noObligations, publication });
  expectRetirementRefused(live, first.incidentId);
});

test('publication absence alone prevents excluded-download retirement', () => {
  const live = registry();
  const first = live.markExcludedDownload(mark);
  settleContent();
  custody.commitReplicaPhase({
    key,
    seq: 3,
    replicaUpdate: replicaBytes,
    baseBytes: incomingBytes,
  });
  custody.writePublication(key, publication);
  expect(custody.accountPublicationAbsence(key, publication.id)).toBe(true);
  expect(custody.clearPublication(key, publication.id)).toBe(true);
  expect(retirementObligations()).toEqual({
    ...noObligations,
    publicationAbsence: { publicationId: publication.id, relPath: 'note.md' },
  });
  expect(custody.readReplica(key)).toEqual({ seq: 3, updateBytes: replicaBytes });
  expect(custody.readBase(key)).toEqual({ seq: 2, baseBytes: incomingBytes });
  expectRetirementRefused(live, first.incidentId);
});

test('persisted base-ahead recovery state alone prevents excluded-download retirement', () => {
  const live = registry();
  const first = live.markExcludedDownload(mark);
  settleContent();
  custody.close();
  const raw = new DatabaseSync(join(dir, 'custody.db'));
  try {
    expect(
      raw
        .prepare('UPDATE base_content SET seq = 5 WHERE workspace_id = ? AND doc_id = ?')
        .run(key.workspaceId, key.docId).changes,
    ).toBe(1);
  } finally {
    raw.close();
    custody = CustodyStore.open(join(dir, 'custody.db'));
  }
  const recovered = registry();
  recovered.hydrate();
  recovered.announce();
  expect(retirementObligations()).toEqual({ ...noObligations, baseAhead: true });
  expect(custody.checkCustody(key)).toEqual({ replicaSeq: 1, baseSeq: 5, baseAhead: true });
  expect(custody.readReplica(key)).toEqual({ seq: 1, updateBytes: replicaBytes });
  expect(custody.readBase(key)).toEqual({ seq: 5, baseBytes });
  expectRetirementRefused(recovered, first.incidentId);
});

test('settled mapping replica and base artifacts survive successful excluded-download retirement', () => {
  const live = registry();
  const first = live.markExcludedDownload(mark);
  settleContent();
  expect(retirementObligations()).toEqual(noObligations);
  const artifacts = retainedArtifacts();
  expect(live.clearExcludedDownload(key.docId, first.incidentId)).toMatchObject({
    incidentId: first.incidentId,
  });
  expect(live.get(key.docId)).toBeNull();
  expect(custody.readDocStatus(key)).toBeNull();
  expect(live.snapshot()).toEqual([]);
  expect(live.history()).toContainEqual(expect.objectContaining({ incidentId: first.incidentId }));
  expect(events.at(-1)).toMatchObject({ kind: 'doc-unstuck', incidentId: first.incidentId });
  expect(retainedArtifacts()).toEqual(artifacts);
});

test.each([
  ['unreachable', mark],
  ['permission', permission],
] as const)(
  'an admitted download that fails as %s records its origin and keeps its classified owner',
  (_reason, failure) => {
    const live = registry();
    const entry = live.mark(
      { ...failure, originalOperationId: admitDownload('first') },
      'excluded-download',
    );
    expect(entry).toMatchObject({
      origin: 'excluded-download',
      reason: failure.reason,
      owner: failure.owner,
      recovery: { origin: 'original' },
    });
    expect(custody.readDocStatus(key)).toMatchObject({
      incidentId: entry.incidentId,
      origin: 'excluded-download',
      owner: failure.owner,
      nextRetryAtMs: failure.owner === 'system' ? expect.any(Number) : null,
    });
    expect(reopen().get(key.docId)).toMatchObject({
      incidentId: entry.incidentId,
      origin: 'excluded-download',
      owner: failure.owner,
    });
  },
);

test('a later observation of an admitted download leaves its owner, schedule and attempts alone', () => {
  const live = registry();
  const entry = structuredClone(
    live.mark({ ...mark, originalOperationId: admitDownload('first') }, 'excluded-download'),
  );
  const status = custody.readDocStatus(key);
  const emitted = structuredClone(events);
  expect(live.markExcludedDownload(observation)).toEqual(entry);
  expect(custody.readDocStatus(key)).toEqual(status);
  expect(events).toEqual(emitted);
});

test('a permission-blocked admitted download can reopen on verified evidence, a best-effort one cannot', () => {
  const live = registry();
  live.mark({ ...permission, originalOperationId: admitDownload('first') }, 'excluded-download');
  expect(live.rearm(key.docId, 'cloud-change')).toMatchObject({
    origin: 'excluded-download',
    owner: 'user',
    recovery: { lifecycle: 'scheduled' },
  });
  live.clear(key.docId, 'local');
  live.markExcludedDownload(observation);
  expect(live.rearmable(key.docId)).toBeNull();
});

test('a download failure joining an observed recovery episode stays untagged and can reopen', () => {
  const live = registry();
  const observed = live.mark(mark);
  const episode = custody.readRecoveryEpisode(key);
  expect(episode).toMatchObject({ origin: 'observed-system', lifecycle: 'scheduled' });
  assert(episode !== null && episode.nextDueAtMs !== null);
  const dueAtMs = episode.nextDueAtMs;
  const { started } = custody.startOriginalOperation({
    ...key,
    accountId: 'account',
    bindingId: 'binding',
    operationId: 'joined',
    incidentId: observed.incidentId,
    origin: 'cloud-appearance',
    evidence: unknownRecoveryEvidence(),
    startedAtMs: dueAtMs,
    deadlineAtMs: dueAtMs + 900_000,
    maxAttempts: 6,
  });
  expect(started).toBe(true);
  expect(custody.readRecoveryEpisode(key)).toMatchObject({ origin: 'observed-system' });
  const joined = live.mark({ ...permission, originalOperationId: 'joined' }, 'excluded-download');
  expect(joined).toMatchObject({ incidentId: observed.incidentId, reason: 'permission' });
  expect(joined).not.toHaveProperty('origin');
  expect(custody.readDocStatus(key)).not.toHaveProperty('origin');
  expect(live.rearmable(key.docId, 'cloud-change')).toMatchObject({
    incidentId: observed.incidentId,
  });
});

test('retained custody keeps an admitted download failure ordinary', () => {
  custody.recordConflict(key, {
    reason: 'conflict',
    base: 'base',
    ours: 'private',
    theirs: 'cloud',
  });
  const live = registry();
  live.mark({ ...permission, originalOperationId: admitDownload('first') }, 'excluded-download');
  expect(live.get(key.docId)).not.toHaveProperty('origin');
  expect(custody.readDocStatus(key)).not.toHaveProperty('origin');
});

test('an ordinary failure revokes an admitted download origin while its recovery still runs', () => {
  const live = registry();
  const entry = live.mark(
    { ...mark, originalOperationId: admitDownload('first') },
    'excluded-download',
  );
  expect(entry).toMatchObject({
    origin: 'excluded-download',
    recovery: { origin: 'original', lifecycle: 'scheduled' },
  });
  live.mark(mark);
  expect(live.get(key.docId)).toMatchObject({ incidentId: entry.incidentId });
  expect(live.get(key.docId)).not.toHaveProperty('origin');
  expect(custody.readDocStatus(key)).toMatchObject({ incidentId: entry.incidentId });
  expect(custody.readDocStatus(key)).not.toHaveProperty('origin');
  expect(live.clearExcludedDownload(key.docId, entry.incidentId)).toBeNull();
});

test('an ordinary failure revokes an admitted download origin after recovery stopped', () => {
  const live = registry({ escalation: { attempts: 1, ms: 900_000 } });
  const entry = live.mark(
    { ...mark, reason: 'internal', originalOperationId: admitDownload('first') },
    'excluded-download',
  );
  expect(entry).toMatchObject({
    origin: 'excluded-download',
    recovery: { lifecycle: 'exhausted' },
  });
  live.mark({ ...mark, reason: 'path-refused', owner: 'user', detail: 'not a file' });
  expect(live.get(key.docId)).toMatchObject({
    incidentId: entry.incidentId,
    recovery: { lifecycle: 'exhausted' },
  });
  expect(live.get(key.docId)).not.toHaveProperty('origin');
  expect(custody.readDocStatus(key)).not.toHaveProperty('origin');
  expect(live.clearExcludedDownload(key.docId, entry.incidentId)).toBeNull();
});

test('an admitted download retires through the download exit and keeps its failed receipt', () => {
  const live = registry();
  const entry = live.mark(
    { ...permission, originalOperationId: admitDownload('first') },
    'excluded-download',
  );
  expect(live.clearExcludedDownload(key.docId, entry.incidentId)).toMatchObject({
    incidentId: entry.incidentId,
  });
  expect(custody.readDocStatus(key)).toBeNull();
  expect(custody.readRecoveryOperation('first')).toMatchObject({ outcome: 'failed' });
  expect(live.history()).toContainEqual(
    expect.objectContaining({ incidentId: entry.incidentId, outcome: 'server' }),
  );
});

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { unknownRecoveryEvidence } from '@inkeep/openknowledge-sqlite-storage/local-projection/recovery-state';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { CustodyStore, type DocStatusRow } from './custody-store.ts';
import type { DaemonEvent } from './events.ts';
import { DEFAULT_OWNER } from './failure-classes.ts';
import { StuckRegistry } from './stuck-registry.ts';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
let directory: string;
let path: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'ok-recovery-custody-'));
  path = join(directory, 'custody.db');
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

test('a legacy technical escalation keeps its incident and consumed work without a fresh retry', () => {
  seedLegacy([
    legacyStatus({ reason: 'internal', shape: null, detail: 'synthetic failure', attempts: 6 }),
  ]);
  const store = CustodyStore.open(path, { logger });
  try {
    registry(store).hydrate();
    expect(store.readRecoveryEpisode({ workspaceId: 'project', docId: 'document' })).toMatchObject({
      incidentId: 'incident',
      origin: 'legacy-system',
      lifecycle: 'exhausted',
      attempts: 6,
      startedAtMs: 1000,
      nextDueAtMs: null,
    });
  } finally {
    store.close();
  }
});

function legacyStatus(overrides: Partial<DocStatusRow> = {}): DocStatusRow {
  return {
    docId: 'document',
    incidentId: 'incident',
    relPath: 'note.md',
    reason: 'conflict',
    owner: 'user',
    shape: 'both-modified',
    detail: null,
    attempts: 1,
    firstSeenMs: 1000,
    nextRetryAtMs: null,
    ...overrides,
  };
}

function seedLegacy(rows: DocStatusRow[]): void {
  const store = CustodyStore.open(path, { logger });
  try {
    for (const row of rows) store.upsertDocStatus('project', row);
    store.captureFile(
      { workspaceId: 'project', docId: 'document' },
      'note.md',
      new Uint8Array([0, 1, 255]),
      'synthetic retained bytes',
    );
    store.appendIncident('project', { ...legacyStatus(), outcome: 'resolve', resolvedAtMs: 500 });
  } finally {
    store.close();
  }
  const raw = new DatabaseSync(path);
  raw.exec('DELETE FROM recovery_operation; DELETE FROM recovery_episode');
  raw.close();
}

function registry(
  store: CustodyStore,
  now: () => number = () => 1000,
  events: DaemonEvent[] = [],
): StuckRegistry {
  return new StuckRegistry({
    custody: store,
    workspaceId: 'project',
    now,
    random: () => 0.5,
    reachable: () => true,
    emit: (event) => events.push(event),
    scope: () => ({ accountId: 'account', bindingId: 'binding' }),
  });
}

test('known legacy user conditions remain blocked and retain custody and history across repeated opens', () => {
  seedLegacy([legacyStatus()]);
  for (let reopen = 0; reopen < 2; reopen++) {
    const store = CustodyStore.open(path, { logger });
    try {
      const incidents = registry(store);
      incidents.hydrate();
      expect(incidents.get('document')).toMatchObject({
        incidentId: 'incident',
        owner: 'user',
        recovery: {
          origin: 'legacy-user',
          lifecycle: 'blocked',
          attempts: 1,
          accountId: null,
          bindingId: null,
          checkpointRefs: [],
        },
      });
      expect(incidents.history()).toHaveLength(1);
      expect(incidents.dueForRetry(4)).toEqual([]);
    } finally {
      store.close();
    }
  }
  const raw = new DatabaseSync(path);
  try {
    expect(raw.prepare('SELECT bytes FROM recovery_version').get()?.bytes).toEqual(
      new Uint8Array([0, 1, 255]),
    );
    expect(raw.prepare('SELECT count(*) AS count FROM recovery_episode').get()?.count).toBe(1);
  } finally {
    raw.close();
  }
});

const REASONS_NEWER_THAN_RECOVERY_EPISODES: ReadonlySet<string> = new Set([
  'project-storage-full',
  'page-storage-limit',
  'cloud-open-failed',
]);

test('every condition a person owns by default is adopted as a known user hold, not an unknown one', () => {
  const userReasons = Object.entries(DEFAULT_OWNER)
    .filter(
      ([reason, owner]) => owner === 'user' && !REASONS_NEWER_THAN_RECOVERY_EPISODES.has(reason),
    )
    .map(([reason]) => reason as DocStatusRow['reason']);
  seedLegacy(
    userReasons.map((reason) =>
      legacyStatus({ docId: reason, incidentId: reason, reason, shape: null }),
    ),
  );
  const store = CustodyStore.open(path, { logger });
  try {
    const incidents = registry(store);
    incidents.hydrate();
    for (const reason of userReasons)
      expect(incidents.get(reason)?.recovery, reason).toMatchObject({
        origin: 'legacy-user',
        lifecycle: 'blocked',
      });
  } finally {
    store.close();
  }
});

test('every condition the system owns by default is adopted as a system hold, so no system reason is frozen as a user hold', () => {
  const systemReasons = Object.entries(DEFAULT_OWNER)
    .filter(([, owner]) => owner === 'system')
    .map(([reason]) => reason as DocStatusRow['reason']);
  seedLegacy(
    systemReasons.map((reason) =>
      legacyStatus({ docId: reason, incidentId: reason, reason, owner: 'system', shape: null }),
    ),
  );
  const store = CustodyStore.open(path, { logger });
  try {
    const incidents = registry(store);
    incidents.hydrate();
    for (const reason of systemReasons)
      expect(incidents.get(reason)?.recovery.origin, reason).toBe('legacy-system');
  } finally {
    store.close();
  }
});

test('the two indistinguishable baseline rejection histories keep their unknown origin and cannot gain a fresh attempt', () => {
  seedLegacy(
    ['original-user', 'expired-system'].map((docId) =>
      legacyStatus({
        docId,
        incidentId: docId,
        reason: 'cloud-rejected',
        shape: null,
        detail: 'create-page note.md failed: 400 rejected by the project',
      }),
    ),
  );
  for (let reopen = 0; reopen < 2; reopen++) {
    const store = CustodyStore.open(path, { logger });
    try {
      const incidents = registry(store, () => 50_000_000);
      incidents.hydrate();
      for (const docId of ['original-user', 'expired-system']) {
        incidents.mark({
          docId,
          relPath: 'note.md',
          reason: 'cloud-rejected',
          owner: 'system',
          trigger: 'retry',
        });
        incidents.resetForManualRetry(docId);
        incidents.relocate(docId, 'renamed.md');
        expect(() => incidents.clear(docId, 'repair')).toThrow('requires verified evidence');
        expect(incidents.get(docId)).toMatchObject({
          incidentId: docId,
          owner: 'user',
          attempts: 1,
          recovery: {
            origin: 'legacy-unknown',
            lifecycle: 'blocked',
            trigger: null,
            startedAtMs: 1000,
            nextDueAtMs: null,
          },
        });
      }
      incidents.sweepEscalations();
      expect(incidents.dueForRetry(4)).toEqual([]);
    } finally {
      store.close();
    }
  }
});

const original = {
  workspaceId: 'project',
  docId: 'document',
  accountId: 'account',
  bindingId: 'binding',
  operationId: 'operation',
  incidentId: 'incident',
  origin: 'watcher',
  evidence: {
    ...unknownRecoveryEvidence(),
    local: { kind: 'present' as const, digest: 'sha256', identity: 'inode-1' },
    build: 'build-1',
  },
  startedAtMs: 1000,
  deadlineAtMs: 901000,
  maxAttempts: 6,
};

test('settled episodes stay bounded per workspace while each file keeps its latest and checkpointed episodes', () => {
  const store = CustodyStore.open(path, { logger });
  const settle = (docId: string, turn: number, checkpoint?: string) => {
    const operationId = `operation-${turn}`;
    const incidentId = `incident-${turn}`;
    store.startOriginalOperation({
      ...original,
      docId,
      operationId,
      incidentId,
      startedAtMs: turn * 1000,
    });
    if (checkpoint !== undefined) store.retainRecoveryCheckpoint(incidentId, checkpoint);
    store.completeOriginalOperation(operationId, 'succeeded', turn * 1000 + 1);
  };
  try {
    settle('quiet', 1);
    settle('document', 2, 'checkpoint-kept');
    for (let turn = 3; turn <= 641; turn++) settle('document', turn);
  } finally {
    store.close();
  }
  const observer = new DatabaseSync(path, { readOnly: true });
  try {
    const count = (table: string) =>
      observer.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count;
    expect(count('recovery_episode')).toBe(503);
    expect(count('recovery_operation')).toBe(503);
    const kept = (incidentId: string) =>
      observer.prepare('SELECT 1 FROM recovery_episode WHERE incident_id = ?').get(incidentId);
    expect(kept('incident-1')).toBeDefined();
    expect(kept('incident-2')).toBeDefined();
    expect(kept('incident-3')).toBeUndefined();
    expect(kept('incident-641')).toBeDefined();
  } finally {
    observer.close();
  }
});

test('settled episodes stay bounded across restarts that each admit only a few edits', () => {
  let turn = 0;
  for (let lifetime = 0; lifetime < 60; lifetime++) {
    const store = CustodyStore.open(path, { logger });
    try {
      for (let edit = 0; edit < 10; edit++) {
        turn += 1;
        store.startOriginalOperation({
          ...original,
          operationId: `operation-${turn}`,
          incidentId: `incident-${turn}`,
          startedAtMs: turn * 1000,
        });
        store.completeOriginalOperation(`operation-${turn}`, 'succeeded', turn * 1000 + 1);
      }
    } finally {
      store.close();
    }
  }
  const observer = new DatabaseSync(path, { readOnly: true });
  try {
    const settled = observer.prepare('SELECT count(*) AS count FROM recovery_episode').get()?.count;
    expect(settled).toBeLessThanOrEqual(510);
  } finally {
    observer.close();
  }
});

test('repeated failure attachment consumes only the admitted original charge', () => {
  const store = CustodyStore.open(path, { logger });
  const observer = new DatabaseSync(path, { readOnly: true });
  try {
    store.startOriginalOperation(original);
    const incidents = registry(store);
    const failure = {
      docId: original.docId,
      relPath: 'note.md',
      reason: 'internal' as const,
      owner: 'system' as const,
      originalOperationId: original.operationId,
    };
    incidents.mark(failure);
    incidents.mark(failure);
    expect(incidents.get(original.docId)?.attempts).toBe(1);
    expect(observer.prepare('SELECT attempts FROM recovery_episode').get()).toEqual({
      attempts: 1,
    });
    expect(observer.prepare('SELECT count(*) AS count FROM recovery_operation').get()).toEqual({
      count: 1,
    });
  } finally {
    observer.close();
    store.close();
  }
});

test('interrupted creation cannot be reported successful or retried without resolving its identity', () => {
  let store = CustodyStore.open(path, { logger });
  store.startOriginalOperation(original);
  store.prepareOriginalCreation(
    original.operationId,
    'note.md',
    new TextEncoder().encode('retained work'),
  );
  store.close();
  store = CustodyStore.open(path, { logger });
  try {
    expect(() =>
      store.completeOriginalOperation(original.operationId, 'succeeded', 2000),
    ).toThrow();
    const incidents = registry(store);
    incidents.mark({
      docId: original.docId,
      relPath: 'note.md',
      reason: 'internal',
      owner: 'system',
      originalOperationId: original.operationId,
    });
    expect(incidents.get(original.docId)).toMatchObject({ attempts: 1, nextRetryAtMs: null });
    incidents.resetForManualRetry(original.docId);
    expect(() => incidents.clear(original.docId, 'local')).toThrow();
    expect(() =>
      store.startOriginalOperation({ ...original, operationId: 'another', startedAtMs: 3000 }),
    ).toThrow();
    const observer = new DatabaseSync(path, { readOnly: true });
    try {
      expect(observer.prepare('SELECT bytes FROM recovery_version').get()?.bytes).toEqual(
        new TextEncoder().encode('retained work'),
      );
      expect(observer.prepare('SELECT attempts FROM recovery_episode').get()).toEqual({
        attempts: 1,
      });
    } finally {
      observer.close();
    }
  } finally {
    store.close();
  }
});

test('an uncertain creation on an existing episode attaches its new charge and persists the specific hold', () => {
  const store = CustodyStore.open(path, { logger });
  try {
    const incidents = registry(store);
    store.startOriginalOperation(original);
    incidents.mark({
      docId: original.docId,
      relPath: 'note.md',
      reason: 'internal',
      owner: 'system',
      originalOperationId: original.operationId,
    });
    const second = { ...original, operationId: 'second', startedAtMs: 3000 };
    store.startOriginalOperation(second);
    store.prepareOriginalCreation(
      second.operationId,
      'note.md',
      new TextEncoder().encode('retained'),
    );
    incidents.mark({
      docId: original.docId,
      relPath: 'note.md',
      reason: 'internal',
      owner: 'system',
      detail: 'Creation identity is uncertain',
      originalOperationId: second.operationId,
    });
    expect(store.readRecoveryOperation(second.operationId)).toMatchObject({ outcome: 'failed' });
    expect(incidents.get(original.docId)).toMatchObject({
      attempts: 2,
      nextRetryAtMs: null,
      detail: 'Creation identity is uncertain',
      recovery: { lifecycle: 'blocked', outcome: 'identity-uncertain' },
    });
    const observer = new DatabaseSync(path, { readOnly: true });
    try {
      expect(observer.prepare('SELECT attempts, detail FROM doc_status').get()).toEqual({
        attempts: 2,
        detail: 'Creation identity is uncertain',
      });
    } finally {
      observer.close();
    }
  } finally {
    store.close();
  }
});

test('a bound creation that cannot close its operation leaves the creation uncertain and the operation open', () => {
  let store = CustodyStore.open(path, { logger });
  const second = { ...original, operationId: 'second', startedAtMs: 3000 };
  let uncertain: ReturnType<CustodyStore['readRecoveryEpisode']> = null;
  try {
    store.startOriginalOperation(original);
    registry(store).mark({
      docId: original.docId,
      relPath: 'note.md',
      reason: 'internal',
      owner: 'system',
      originalOperationId: original.operationId,
    });
    store.startOriginalOperation(second);
    store.prepareOriginalCreation(
      second.operationId,
      'note.md',
      new TextEncoder().encode('retained'),
    );
    uncertain = store.readRecoveryEpisode(original);
    expect(uncertain).toMatchObject({ lifecycle: 'running', outcome: 'identity-uncertain' });
    expect(() => store.completeBoundCreation(second.operationId, 'cloud-page', 4000)).toThrow(
      'Visible incidents must resolve through the incident registry',
    );
  } finally {
    store.close();
  }
  store = CustodyStore.open(path, { logger });
  try {
    expect(store.readRecoveryOperation(second.operationId)).toMatchObject({
      completedAtMs: null,
      outcome: null,
    });
    expect(store.readRecoveryEpisode(original)).toEqual(uncertain);
  } finally {
    store.close();
  }
});

test('a due fresh operation charges the existing episode before effects and retains the charge on reopen', () => {
  let store = CustodyStore.open(path, { logger });
  store.startOriginalOperation(original);
  const incidents = registry(store);
  incidents.mark({
    docId: original.docId,
    relPath: 'note.md',
    reason: 'internal',
    owner: 'system',
    originalOperationId: original.operationId,
  });
  try {
    const next = store.startOriginalOperation({
      ...original,
      operationId: 'second',
      startedAtMs: 3000,
    });
    expect(next.started).toBe(true);
    const observer = new DatabaseSync(path, { readOnly: true });
    try {
      expect(observer.prepare('SELECT attempts, lifecycle FROM recovery_episode').get()).toEqual({
        attempts: 2,
        lifecycle: 'running',
      });
      expect(observer.prepare('SELECT count(*) AS count FROM recovery_operation').get()).toEqual({
        count: 2,
      });
    } finally {
      observer.close();
    }
  } finally {
    store.close();
  }
  store = CustodyStore.open(path, { logger });
  try {
    expect(store.readRecoveryEpisode(original)).toMatchObject({
      attempts: 2,
      startedAtMs: 1000,
      deadlineAtMs: 901000,
      lifecycle: 'running',
    });
    expect(store.readRecoveryOperation('second')).toMatchObject({ completedAtMs: null });
    expect(() =>
      store.startOriginalOperation({ ...original, operationId: 'third', startedAtMs: 4000 }),
    ).toThrow();
  } finally {
    store.close();
  }
});

test('an interrupted original stays charged after reopen and rejects another operation or scope', () => {
  let store = CustodyStore.open(path, { logger });
  expect(store.startOriginalOperation(original).started).toBe(true);
  store.close();
  store = CustodyStore.open(path, { logger });
  try {
    expect(store.startOriginalOperation(original)).toMatchObject({
      started: false,
      receipt: { completedAtMs: null },
    });
    expect(store.readRecoveryEpisode(original)).toMatchObject({
      attempts: 1,
      lifecycle: 'running',
      evidence: original.evidence,
      origin: 'original',
      trigger: 'watcher',
      accountId: 'account',
      bindingId: 'binding',
      deadlineAtMs: 901000,
    });
    expect(() => store.startOriginalOperation({ ...original, operationId: 'second' })).toThrow(
      'already has',
    );
    expect(() => store.startOriginalOperation({ ...original, accountId: 'other-account' })).toThrow(
      'different custody',
    );
    expect(store.allDocStatus('project')).toEqual([]);
  } finally {
    store.close();
  }
});

test('a rearmed legacy hold takes the scope of its first admitted start and holds later starts to it', () => {
  seedLegacy([legacyStatus({ reason: 'cloud-open-too-large', shape: null })]);
  const store = CustodyStore.open(path, { logger });
  try {
    const incidents = registry(store, () => 2000);
    incidents.hydrate();
    expect(incidents.rearm('document', 'local-change')).not.toBeNull();
    expect(store.startOriginalOperation({ ...original, startedAtMs: 2000 }).started).toBe(true);
    expect(store.readRecoveryEpisode(original)).toMatchObject({
      incidentId: 'incident',
      origin: 'legacy-user',
      lifecycle: 'running',
      attempts: 1,
      accountId: 'account',
      bindingId: 'binding',
    });
    expect(
      store.recoverySubjectForFile({
        workspaceId: 'project',
        accountId: 'account',
        bindingId: 'binding',
        fileIdentity: 'inode-1',
      })?.incidentId,
    ).toBe('incident');
    incidents.mark({
      docId: original.docId,
      relPath: 'note.md',
      reason: 'internal',
      owner: 'system',
      originalOperationId: original.operationId,
    });
    const due = { ...original, operationId: 'second', startedAtMs: 100_000 };
    expect(() => store.startOriginalOperation({ ...due, accountId: 'other-account' })).toThrow(
      'cannot admit a new start',
    );
    expect(store.startOriginalOperation(due).started).toBe(true);
  } finally {
    store.close();
  }
});

test('a due episode recorded for another account refuses a start from this one', () => {
  const store = CustodyStore.open(path, { logger });
  try {
    store.startOriginalOperation(original);
    registry(store).mark({
      docId: original.docId,
      relPath: 'note.md',
      reason: 'internal',
      owner: 'system',
      originalOperationId: original.operationId,
    });
    expect(() =>
      store.startOriginalOperation({
        ...original,
        operationId: 'second',
        accountId: 'other-account',
        startedAtMs: 3000,
      }),
    ).toThrow('cannot admit a new start');
  } finally {
    store.close();
  }
});

test('a successful original settles quietly and a failed original attaches its existing charge to one incident', () => {
  const store = CustodyStore.open(path, { logger });
  try {
    store.startOriginalOperation(original);
    store.completeOriginalOperation('operation', 'succeeded', 1100);
    expect(store.readRecoveryEpisodeById('incident')).toMatchObject({
      lifecycle: 'completed',
      outcome: 'succeeded',
      attempts: 1,
    });
    expect(store.allDocStatus('project')).toEqual([]);
    expect(store.readIncidentHistory('project')).toEqual([]);
    store.startOriginalOperation({
      ...original,
      operationId: 'failed-operation',
      incidentId: 'failed-incident',
    });
    const events: DaemonEvent[] = [];
    const incidents = registry(store, () => 1100, events);
    const entry = incidents.mark({
      docId: 'document',
      relPath: 'note.md',
      reason: 'internal',
      owner: 'system',
      originalOperationId: 'failed-operation',
    });
    expect(entry).toMatchObject({ incidentId: 'failed-incident', attempts: 1 });
    expect(store.readRecoveryOperation('failed-operation')).toMatchObject({ outcome: 'failed' });
    expect(events).toHaveLength(1);
    store.retainRecoveryCheckpoint('failed-incident', 'checkpoint-1', 'replacement-1');
    expect(() =>
      store.retainRecoveryCheckpoint('failed-incident', 'checkpoint-2', 'replacement-2'),
    ).toThrow('already has a logical replacement');
    incidents.relocate('document', 'renamed.md');
    incidents.resetForManualRetry('document');
    incidents.clear('document', 'retry');
    expect(store.readRecoveryEpisodeById('failed-incident')).toMatchObject({
      lifecycle: 'completed',
      checkpointRefs: ['checkpoint-1'],
      replacementId: 'replacement-1',
    });
    expect(store.allDocStatus('project')).toEqual([]);
    expect(store.readIncidentHistory('project')).toMatchObject([
      { incidentId: 'failed-incident', relPath: 'renamed.md' },
    ]);
  } finally {
    store.close();
  }
});

test('SQLite refuses a receipt atomically before a caller can report an admitted start', () => {
  const store = CustodyStore.open(path, { logger });
  const raw = new DatabaseSync(path);
  raw.exec(
    "CREATE TRIGGER refuse_receipt BEFORE INSERT ON recovery_operation BEGIN SELECT RAISE(ABORT, 'synthetic receipt failure'); END",
  );
  try {
    let started = false;
    expect(() => {
      store.startOriginalOperation(original);
      started = true;
    }).toThrow('synthetic receipt failure');
    expect(started).toBe(false);
    expect(store.readRecoveryEpisode(original)).toBeNull();
    expect(store.readRecoveryOperation('operation')).toBeNull();
  } finally {
    raw.close();
    store.close();
  }
});

test('a failure completed before incident attachment still consumes only its original charge after reopening', () => {
  let store = CustodyStore.open(path, { logger });
  store.startOriginalOperation(original);
  store.completeOriginalOperation('operation', 'failed', 1200);
  store.close();
  store = CustodyStore.open(path, { logger });
  try {
    const incidents = registry(store, () => 1500);
    incidents.hydrate();
    expect(incidents.size).toBe(0);
    const entry = incidents.mark({
      docId: 'document',
      relPath: 'renamed.md',
      reason: 'internal',
      owner: 'system',
      originalOperationId: 'operation',
    });
    expect(entry).toMatchObject({
      incidentId: 'incident',
      attempts: 1,
      firstSeenMs: 1000,
      recovery: { deadlineAtMs: 901000, nextDueAtMs: 3500 },
    });
    expect(store.readRecoveryOperation('operation')).toMatchObject({
      completedAtMs: 1200,
      outcome: 'failed',
    });
  } finally {
    store.close();
  }
});

test('resolution and explicit retry preserve retained bytes and checkpoint discovery after reopening', () => {
  let store = CustodyStore.open(path, { logger });
  const incidents = registry(store);
  const entry = incidents.mark({
    docId: 'document',
    relPath: 'note.md',
    reason: 'internal',
    owner: 'system',
  });
  store.captureFile(original, 'note.md', new Uint8Array([0, 255, 3]), 'retained');
  store.retainRecoveryCheckpoint(entry.incidentId, 'checkpoint');
  incidents.resetForManualRetry('document');
  incidents.clear('document', 'retry');
  store.close();
  store = CustodyStore.open(path, { logger });
  const raw = new DatabaseSync(path);
  try {
    expect(store.readRecoveryEpisodeById(entry.incidentId)).toMatchObject({
      lifecycle: 'completed',
      checkpointRefs: ['checkpoint'],
    });
    expect(raw.prepare('SELECT bytes FROM recovery_version').get()?.bytes).toEqual(
      new Uint8Array([0, 255, 3]),
    );
    expect(store.readIncidentHistory('project')).toHaveLength(1);
    expect(store.allDocStatus('project')).toEqual([]);
  } finally {
    raw.close();
    store.close();
  }
});

test('a failed resolution rolls back history, active lifecycle and incident removal together', () => {
  const store = CustodyStore.open(path, { logger });
  const events: DaemonEvent[] = [];
  const incidents = registry(store, () => 1000, events);
  const entry = incidents.mark({
    docId: 'document',
    relPath: 'note.md',
    reason: 'internal',
    owner: 'system',
  });
  const raw = new DatabaseSync(path);
  try {
    raw.exec(
      "CREATE TRIGGER refuse_history BEFORE INSERT ON incident_history BEGIN SELECT RAISE(ABORT, 'synthetic history failure'); END",
    );
    expect(() => incidents.clear('document', 'retry')).toThrow('synthetic history failure');
    expect(store.readRecoveryEpisodeById(entry.incidentId)?.lifecycle).toBe('scheduled');
    expect(store.readDocStatus(original)?.incidentId).toBe(entry.incidentId);
    expect(incidents.get('document')?.incidentId).toBe(entry.incidentId);
    expect(events).toHaveLength(1);
    expect(store.readIncidentHistory('project')).toEqual([]);
  } finally {
    raw.close();
    store.close();
  }
});

test('failed incident writes and resolution preserve the durable incident, its bytes and the session projection', () => {
  const store = CustodyStore.open(path, { logger });
  const raw = new DatabaseSync(path);
  const events: DaemonEvent[] = [];
  const incidents = registry(store, () => 1000, events);
  try {
    store.captureFile(original, 'note.md', new Uint8Array([1, 2, 3]), 'retained');
    raw.exec(
      "CREATE TRIGGER refuse_status BEFORE INSERT ON doc_status BEGIN SELECT RAISE(ABORT, 'synthetic status failure'); END",
    );
    const mark = {
      docId: 'document',
      relPath: 'note.md',
      reason: 'internal' as const,
      owner: 'system' as const,
    };
    expect(() => incidents.mark(mark)).toThrow('synthetic status failure');
    expect(incidents.size).toBe(0);
    expect(events).toEqual([]);
    expect(store.readRecoveryEpisode(original)).toBeNull();
    raw.exec('DROP TRIGGER refuse_status');
    const entry = incidents.mark(mark);
    store.retainRecoveryCheckpoint(entry.incidentId, 'checkpoint');
    raw.exec(
      "CREATE TRIGGER refuse_history BEFORE INSERT ON incident_history BEGIN SELECT RAISE(ABORT, 'synthetic history failure'); END",
    );
    expect(() => incidents.clear('document', 'retry')).toThrow('synthetic history failure');
    expect(incidents.get('document')?.incidentId).toBe(entry.incidentId);
    expect(store.readDocStatus(original)?.incidentId).toBe(entry.incidentId);
    expect(store.readRecoveryEpisode(original)).toMatchObject({
      lifecycle: 'scheduled',
      checkpointRefs: ['checkpoint'],
    });
    expect(raw.prepare('SELECT bytes FROM recovery_version').get()?.bytes).toEqual(
      new Uint8Array([1, 2, 3]),
    );
    expect(events).toHaveLength(1);
  } finally {
    raw.close();
    store.close();
  }
});

test('adopting legacy incidents again preserves all three classifications and the retained bytes', () => {
  seedLegacy([
    legacyStatus({
      docId: 'technical',
      incidentId: 'technical',
      reason: 'internal',
      shape: null,
      attempts: 6,
    }),
    legacyStatus({
      docId: 'scheduled',
      incidentId: 'scheduled',
      reason: 'cloud-rejected',
      owner: 'system',
      shape: null,
      attempts: 2,
      nextRetryAtMs: 5000,
    }),
    legacyStatus({ docId: 'user', incidentId: 'user' }),
    legacyStatus({
      docId: 'unknown',
      incidentId: 'unknown',
      reason: 'cloud-rejected',
      shape: null,
    }),
  ]);
  for (let reopen = 0; reopen < 2; reopen++) {
    const store = CustodyStore.open(path, { logger });
    store.adoptLegacyIncidents();
    store.close();
  }
  const raw = new DatabaseSync(path);
  try {
    expect(
      raw
        .prepare(
          'SELECT incident_id, origin, lifecycle, attempts, account_id, binding_id FROM recovery_episode ORDER BY incident_id',
        )
        .all(),
    ).toEqual([
      {
        incident_id: 'scheduled',
        origin: 'legacy-system',
        lifecycle: 'scheduled',
        attempts: 2,
        account_id: null,
        binding_id: null,
      },
      {
        incident_id: 'technical',
        origin: 'legacy-system',
        lifecycle: 'exhausted',
        attempts: 6,
        account_id: null,
        binding_id: null,
      },
      {
        incident_id: 'unknown',
        origin: 'legacy-unknown',
        lifecycle: 'blocked',
        attempts: 1,
        account_id: null,
        binding_id: null,
      },
      {
        incident_id: 'user',
        origin: 'legacy-user',
        lifecycle: 'blocked',
        attempts: 1,
        account_id: null,
        binding_id: null,
      },
    ]);
    expect(raw.prepare('SELECT bytes FROM recovery_version').get()?.bytes).toEqual(
      new Uint8Array([0, 1, 255]),
    );
  } finally {
    raw.close();
  }
});

test('a recovery checkpoint keeps every role of byte-identical, empty and opaque versions exactly', () => {
  const store = CustodyStore.open(path, { logger });
  store.startOriginalOperation(original);
  const shared = new TextEncoder().encode('# Same bytes\r\n');
  const opaque = new Uint8Array([0, 255, 1, 254]);
  store.captureRecoveryCheckpoint({
    key: original,
    incidentId: original.incidentId,
    checkpointId: 'checkpoint-1',
    replacementId: 'replacement-1',
    relPath: 'note.md',
    versions: [
      { role: 'disk', bytes: shared },
      { role: 'base', bytes: shared },
      { role: 'live', bytes: new Uint8Array() },
      { role: 'replica-opaque', bytes: opaque },
    ],
  });
  store.close();
  const reopened = CustodyStore.open(path, { logger });
  try {
    const retained = reopened.readRecoveryCheckpoint(original, 'checkpoint-1');
    expect(retained.map(({ role, bytes }) => [role, [...bytes]])).toEqual([
      ['disk', [...shared]],
      ['base', [...shared]],
      ['live', []],
      ['replica-opaque', [...opaque]],
    ]);
    expect(reopened.readRecoveryEpisode(original)).toMatchObject({
      replacementId: 'replacement-1',
      checkpointRefs: ['checkpoint-1'],
    });
  } finally {
    reopened.close();
  }
});

test('a checkpoint that cannot retain every version leaves no partial checkpoint behind', () => {
  const store = CustodyStore.open(path, { logger });
  try {
    store.startOriginalOperation(original);
    const fault = new DatabaseSync(path);
    try {
      fault.exec(
        "CREATE TRIGGER refuse_live BEFORE INSERT ON recovery_version WHEN NEW.reason LIKE '%:live' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
      );
      expect(() =>
        store.captureRecoveryCheckpoint({
          key: original,
          incidentId: original.incidentId,
          checkpointId: 'checkpoint-2',
          relPath: 'note.md',
          versions: [
            { role: 'disk', bytes: new TextEncoder().encode('# Disk\n') },
            { role: 'live', bytes: new Uint8Array([1, 2]) },
          ],
        }),
      ).toThrow('disk full');
    } finally {
      fault.close();
    }
    expect(store.readRecoveryCheckpoint(original, 'checkpoint-2')).toEqual([]);
    expect(store.readRecoveryEpisode(original)).toMatchObject({
      replacementId: null,
      checkpointRefs: [],
    });
  } finally {
    store.close();
  }
});

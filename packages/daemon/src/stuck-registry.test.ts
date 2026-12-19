import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { unknownRecoveryEvidence } from '@inkeep/openknowledge-sqlite-storage/local-projection/recovery-state';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { CustodyStore, type DocKey } from './custody-store.ts';
import {
  DocumentOpenTooLargeError,
  LiveResidentLimitError,
  ResidentLimitError,
} from './doc-connection.ts';
import type { DaemonEvent } from './events.ts';
import { classifyFailure, RESIDENT_LIMIT } from './failure-classes.ts';
import {
  isBestEffortDownload,
  type StuckEntry,
  StuckRegistry,
  type StuckRegistryConfig,
} from './stuck-registry.ts';
import { CollaborationUnavailableError } from './transport.ts';

const WORKSPACE = 'ws-registry';

describe('StuckRegistry', () => {
  let dir: string;
  let custody: CustodyStore;
  let events: DaemonEvent[];
  let now: number;
  let reachable: boolean;

  const key = (docId: string): DocKey => ({ workspaceId: WORKSPACE, docId });

  function build(overrides: Partial<StuckRegistryConfig> = {}): StuckRegistry {
    return new StuckRegistry({
      custody,
      workspaceId: WORKSPACE,
      emit: (event) => events.push(event),
      reachable: () => reachable,
      now: () => now,
      random: () => 0.5,
      backoffMs: [100, 200, 400],
      escalation: { attempts: 3, ms: 10_000 },
      ...overrides,
    });
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ok-stuck-registry-'));
    custody = CustodyStore.open(join(dir, 'custody.db'));
    events = [];
    now = 1_000;
    reachable = true;
  });

  afterEach(() => {
    custody.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function stuckEvents(): Array<Extract<DaemonEvent, { kind: 'doc-stuck' }>> {
    return events.filter((event) => event.kind === 'doc-stuck');
  }

  describe('finding a row by page path', () => {
    const resume = {
      nfc: 'résumé'.normalize('NFC'),
      nfd: 'résumé'.normalize('NFD'),
      mixed: `r${'é'.normalize('NFC')}sum${'é'.normalize('NFD')}`,
    };
    const markAt = (registry: StuckRegistry, docId: string, name: string) =>
      registry.mark({ docId, relPath: `${name}.md`, reason: 'internal', owner: 'system' });

    test('takes the row spelled exactly that way before one that differs only in Unicode form', () => {
      const registry = build();
      markAt(registry, 'composed', resume.nfc);
      markAt(registry, 'decomposed', resume.nfd);

      expect(registry.byPath(`${resume.nfd}.md`)?.docId).toBe('decomposed');
      expect(registry.byPath(`${resume.nfc}.md`)?.docId).toBe('composed');
    });

    test('takes the one row that differs only in Unicode form, and none when two do', () => {
      const registry = build();
      markAt(registry, 'decomposed', resume.nfd);
      expect(registry.byPath(`${resume.nfc}.md`)?.docId).toBe('decomposed');

      markAt(registry, 'mixed', resume.mixed);
      expect(registry.byPath(`${resume.nfc}.md`)).toBeNull();
    });
  });

  test('a first mark creates an incident, persists it and emits once', () => {
    const registry = build();
    const entry = registry.mark({
      docId: 'note',
      relPath: 'note.md',
      reason: 'internal',
      owner: 'system',
      detail: 'boom',
    });

    expect(entry.attempts).toBe(1);
    expect(entry.documentPath).toBe('note.md');
    expect(entry.nextRetryAtMs).toBe(now + 100);
    expect(stuckEvents()).toHaveLength(1);
    expect(custody.readDocStatus(key('note'))).toMatchObject({
      incidentId: entry.incidentId,
      reason: 'internal',
      owner: 'system',
      attempts: 1,
    });
  });

  test('a first rate limit longer than the retry window keeps the incident retrying until the wait ends', () => {
    const registry = build();
    const wait = 15 * 60_000;
    registry.mark({
      docId: 'note',
      relPath: 'note.md',
      reason: 'cloud-rejected',
      owner: 'system',
      retryAfterMs: wait,
    });
    now += wait - 1;
    registry.sweepEscalations();
    expect(registry.get('note')).toMatchObject({ recovery: { lifecycle: 'scheduled' } });
    expect(registry.dueForRetry(1)).toEqual([]);
    now += 1;
    registry.sweepEscalations();
    expect(registry.dueForRetry(1)).toMatchObject([{ docId: 'note', attempts: 1 }]);
  });

  test('a second rate limit can outlast the local retry window and a restart', () => {
    const registry = build();
    const file = {
      docId: 'note',
      relPath: 'note.md',
      reason: 'cloud-rejected',
      owner: 'system',
    } as const;
    registry.mark(file);
    now += 100;
    const wait = 15 * 60_000;
    registry.mark({ ...file, retryAfterMs: wait });
    const restarted = build();
    restarted.hydrate();
    now += wait - 1;
    restarted.sweepEscalations();
    expect(restarted.dueForRetry(1)).toEqual([]);
    now += 1;
    expect(restarted.dueForRetry(1)).toMatchObject([{ docId: 'note', attempts: 2 }]);
  });

  test('re-marking the same document keeps the incident id and bumps attempts', () => {
    const registry = build();
    const first = registry.mark({
      docId: 'note',
      relPath: 'note.md',
      reason: 'internal',
      owner: 'system',
    });
    const second = registry.mark({
      docId: 'note',
      relPath: 'note.md',
      reason: 'internal',
      owner: 'system',
    });

    expect(second.incidentId).toBe(first.incidentId);
    expect(second.attempts).toBe(2);
    expect(stuckEvents()).toHaveLength(2);
  });

  test('a failure outside the retry slot of an admitted episode neither spends an attempt nor delays the retry', () => {
    const registry = build();
    custody.startOriginalOperation({
      workspaceId: WORKSPACE,
      docId: 'note',
      accountId: 'account',
      bindingId: 'binding',
      operationId: 'operation',
      incidentId: 'incident',
      origin: 'watcher',
      evidence: unknownRecoveryEvidence(),
      startedAtMs: now,
      deadlineAtMs: now + 10_000,
      maxAttempts: 3,
    });
    const mark = {
      docId: 'note',
      relPath: 'note.md',
      reason: 'internal',
      owner: 'system',
    } as const;
    expect(registry.mark({ ...mark, originalOperationId: 'operation' })).toMatchObject({
      attempts: 1,
      nextRetryAtMs: 1_100,
    });
    now += 50;
    expect(registry.mark(mark)).toMatchObject({ attempts: 1, nextRetryAtMs: 1_100 });
    now += 60;
    expect(registry.mark(mark).attempts).toBe(2);
  });

  test('backoff grows with attempts and caps at the last step', () => {
    const registry = build();
    const schedule: Array<number | null> = [];
    for (let i = 0; i < 5; i++) {
      schedule.push(
        registry.mark({ docId: 'note', relPath: 'note.md', reason: 'internal', owner: 'system' })
          .nextRetryAtMs,
      );
    }
    expect(schedule).toEqual([now + 100, now + 200, null, null, null]);
  });

  test('a re-armed incident keeps the failure site that raised it while its trigger records the re-arm', () => {
    const registry = build();
    const raise = () =>
      registry.mark({
        docId: 'note',
        relPath: 'note.md',
        reason: 'internal',
        owner: 'system',
        trigger: 'batch-op',
      });
    raise();
    raise();
    expect(raise().recovery.lifecycle).toBe('exhausted');

    expect(registry.rearm('note', 'local-change')).not.toBeNull();

    expect(custody.readRecoveryEpisode(key('note'))).toMatchObject({
      trigger: 'rearm:local-change',
      evidence: { initiatedBy: 'batch-op' },
    });
  });

  test('an incident recorded before its cause was kept stays without one after a re-arm', () => {
    const registry = build();
    const raise = () =>
      registry.mark({
        docId: 'note',
        relPath: 'note.md',
        reason: 'internal',
        owner: 'system',
        trigger: 'batch-op',
      });
    raise();
    const raw = new DatabaseSync(join(dir, 'custody.db'));
    raw
      .prepare("UPDATE recovery_episode SET evidence = json_remove(evidence, '$.initiatedBy')")
      .run();
    raw.close();
    expect(custody.readRecoveryEpisode(key('note'))?.evidence.initiatedBy).toBeUndefined();
    raise();
    expect(raise().recovery.lifecycle).toBe('exhausted');

    expect(registry.rearm('note', 'local-change')).not.toBeNull();

    const episode = custody.readRecoveryEpisode(key('note'));
    expect(episode?.trigger).toBe('rearm:local-change');
    expect(episode?.evidence.initiatedBy).toBeUndefined();
  });

  test('a cloud operation retried inside an incident a local edit started keeps the local edit as its cause', () => {
    const registry = build();
    const operation = (operationId: string, origin: string) =>
      custody.startOriginalOperation({
        workspaceId: WORKSPACE,
        docId: 'note',
        accountId: 'account',
        bindingId: 'binding',
        operationId,
        incidentId: 'incident',
        origin,
        evidence: unknownRecoveryEvidence(),
        startedAtMs: now,
        deadlineAtMs: now + 10_000,
        maxAttempts: 3,
      });
    const mark = {
      docId: 'note',
      relPath: 'note.md',
      reason: 'unreachable',
      owner: 'system',
    } as const;
    operation('edit', 'local-edit');
    expect(registry.mark({ ...mark, originalOperationId: 'edit' })).toMatchObject({
      attempts: 1,
      nextRetryAtMs: 1_100,
    });
    now = 1_100;
    expect(operation('server', 'server-change').started).toBe(true);
    registry.mark({ ...mark, originalOperationId: 'server' });

    expect(custody.recoveryOperationsNewestFirst('incident').map(({ origin }) => origin)).toEqual([
      'server-change',
      'local-edit',
    ]);
    expect(custody.readRecoveryEpisode(key('note'))?.evidence.initiatedBy).toBe('local-edit');
  });

  test('a system-owned incident escalates to the user after the attempt budget', () => {
    const registry = build();
    registry.mark({ docId: 'note', relPath: 'note.md', reason: 'internal', owner: 'system' });
    registry.mark({ docId: 'note', relPath: 'note.md', reason: 'internal', owner: 'system' });
    const escalated = registry.mark({
      docId: 'note',
      relPath: 'note.md',
      reason: 'internal',
      owner: 'system',
    });

    expect(escalated.attempts).toBe(3);
    expect(escalated.owner).toBe('system');
    expect(escalated.recovery.lifecycle).toBe('exhausted');
    expect(escalated.reason).toBe('internal');
    expect(escalated.nextRetryAtMs).toBeNull();
  });

  test('a stuck file reports whether its local copy was there when the change failed, and keeps saying so once retries stop', () => {
    const registry = build();
    registry.mark({
      docId: 'gone',
      relPath: 'gone.md',
      reason: 'internal',
      owner: 'system',
      evidence: { local: { kind: 'absent' } },
    });
    registry.mark({
      docId: 'kept',
      relPath: 'kept.md',
      reason: 'internal',
      owner: 'system',
      evidence: { local: { kind: 'present', digest: 'abc', identity: null } },
    });
    registry.mark({ docId: 'unseen', relPath: 'unseen.md', reason: 'internal', owner: 'system' });
    const reported = () =>
      Object.fromEntries(
        registry.snapshot().map((doc) => [doc.relPath, doc.recovery?.localCopy ?? 'not reported']),
      );
    expect(reported()).toEqual({
      'gone.md': 'absent',
      'kept.md': 'present',
      'unseen.md': 'not reported',
    });
    expect(stuckEvents().map((event) => event.recovery?.localCopy ?? 'not reported')).toEqual([
      'absent',
      'present',
      'not reported',
    ]);

    now += 11_000;
    registry.sweepEscalations();
    expect(registry.snapshot().find((doc) => doc.relPath === 'gone.md')?.recovery).toMatchObject({
      lifecycle: 'exhausted',
      localCopy: 'absent',
    });
  });

  test('the time budget escalates a quiet incident on a sweep', () => {
    const registry = build();
    registry.mark({ docId: 'note', relPath: 'note.md', reason: 'internal', owner: 'system' });
    now += 9_000;
    registry.sweepEscalations();
    expect(registry.get('note')?.owner).toBe('system');

    now += 2_000;
    registry.sweepEscalations();
    expect(registry.get('note')).toMatchObject({
      owner: 'system',
      recovery: { lifecycle: 'exhausted' },
    });
  });

  test('while unreachable an unreachable incident neither counts attempts nor escalates', () => {
    const registry = build();
    reachable = false;
    for (let i = 0; i < 5; i++) {
      registry.mark({ docId: 'note', relPath: 'note.md', reason: 'unreachable', owner: 'system' });
    }
    now += 60_000;
    registry.sweepEscalations();

    const entry = registry.get('note');
    expect(entry?.attempts).toBe(1);
    expect(entry?.owner).toBe('system');
  });

  function markFailure(registry: StuckRegistry, docId: string, err: Error): StuckEntry {
    const { reason, owner, detail } = classifyFailure(err, 'batch-op');
    return registry.mark({ docId, relPath: `${docId}.md`, reason, owner, detail });
  }

  function admit(registry: StuckRegistry, operationId: string, docId = 'note'): void {
    const active = custody.readRecoveryEpisode(key(docId));
    custody.startOriginalOperation({
      workspaceId: WORKSPACE,
      docId,
      accountId: 'account',
      bindingId: 'binding',
      operationId,
      incidentId: active?.incidentId ?? `${docId}-incident`,
      origin: 'retry',
      evidence: unknownRecoveryEvidence(),
      startedAtMs: now,
      deadlineAtMs: active?.deadlineAtMs ?? now + 10_000,
      maxAttempts: registry.attemptLimit(docId),
    });
  }

  function admitAndFail(
    registry: StuckRegistry,
    operationId: string,
    err: Error,
    docId = 'note',
  ): StuckEntry {
    admit(registry, operationId, docId);
    const { reason, owner, detail } = classifyFailure(err, 'batch-op');
    const entry = registry.mark({
      docId,
      relPath: `${docId}.md`,
      reason,
      owner,
      detail,
      originalOperationId: operationId,
    });
    now = entry.nextRetryAtMs ?? now;
    return entry;
  }

  const attemptRecords = (docId = 'note'): string[] =>
    custody
      .recoveryOperationsNewestFirst(`${docId}-incident`)
      .map(({ operationId }) => operationId);

  test('an oversized cloud page needs user recovery and never schedules a capacity retry', () => {
    const registry = build();
    markFailure(registry, 'large', new DocumentOpenTooLargeError('large'));
    now += 60_000;
    registry.sweepEscalations();
    expect(registry.get('large')).toMatchObject({
      reason: 'cloud-open-too-large',
      owner: 'user',
      nextRetryAtMs: null,
      attempts: 1,
    });
  });

  test.each([
    ['resident-limit', ResidentLimitError],
    ['live-resident-limit', LiveResidentLimitError],
  ] as const)('a %s refusal keeps retrying past both escalation budgets', (_reason, Refusal) => {
    const registry = build();
    for (let i = 0; i < 5; i++) markFailure(registry, 'note', new Refusal('note'));
    now += 60_000;
    registry.sweepEscalations();

    const entry = registry.get('note');
    expect(entry?.attempts).toBe(5);
    expect(entry?.owner).toBe('system');
    expect(entry?.nextRetryAtMs).not.toBeNull();
  });

  test.each([
    ['resident-limit', ResidentLimitError],
    ['live-resident-limit', LiveResidentLimitError],
  ] as const)(
    'a %s row opens a new capacity round only once its attempts are spent and its retry is due',
    (_reason, Refusal) => {
      const registry = build();
      for (let i = 0; i < 3; i++) markFailure(registry, 'spent', new Refusal('spent'));
      markFailure(registry, 'fresh', new Refusal('fresh'));
      const spent = registry.get('spent');
      expect(spent).toMatchObject({ attempts: 3, recovery: { lifecycle: 'scheduled' } });
      expect(registry.get('fresh')).toMatchObject({ attempts: 1 });
      expect(registry.rearm('spent', 'capacity-round')).toBeNull();

      now = spent?.nextRetryAtMs ?? Number.POSITIVE_INFINITY;
      expect(registry.rearm('fresh', 'capacity-round')).toBeNull();
      expect(registry.rearm('spent', 'capacity-round')).not.toBeNull();

      expect(registry.get('spent')).toMatchObject({
        attempts: 0,
        nextRetryAtMs: now,
        recovery: { lifecycle: 'scheduled', deadlineAtMs: now + 10_000 },
      });
      expect(custody.readRecoveryEpisode(key('spent'))?.trigger).toBe('rearm:capacity-round');
    },
  );

  test('a resident-limit row whose deadline passed opens a new capacity round before its attempts are spent', () => {
    const registry = build();
    const late = markFailure(registry, 'late', new ResidentLimitError('late'));
    expect(late).toMatchObject({ attempts: 1, recovery: { lifecycle: 'scheduled' } });

    now = late.recovery.deadlineAtMs;
    expect(registry.rearm('late', 'capacity-round')).not.toBeNull();

    expect(registry.get('late')).toMatchObject({
      attempts: 0,
      nextRetryAtMs: now,
      recovery: { lifecycle: 'scheduled', deadlineAtMs: now + 10_000 },
    });
  });

  test('a row waiting on anything but the open-document limit gets no capacity round', () => {
    const registry = build({ paused: () => true });
    markFailure(registry, 'offline', new CollaborationUnavailableError('offline'));
    now += 10_000;
    registry.sweepEscalations();
    expect(registry.get('offline')).toMatchObject({
      attempts: 1,
      recovery: { lifecycle: 'scheduled' },
    });

    expect(registry.rearm('offline', 'capacity-round')).toBeNull();
    expect(registry.get('offline')).toMatchObject({ attempts: 1 });
  });

  test('an unreachable incident that is not a resident-limit refusal moves to the slow schedule once its budget is spent', () => {
    const registry = build();
    for (let i = 0; i < 3; i++) {
      markFailure(registry, 'note', new CollaborationUnavailableError('note'));
    }
    expect(registry.get('note')).toMatchObject({
      owner: 'system',
      attempts: 3,
      nextRetryAtMs: now + 600_000,
      recovery: { lifecycle: 'scheduled' },
    });
  });

  test('a document named resident-limit gets the slow schedule of an ordinary unreachable failure on both budgets', () => {
    const registry = build();
    for (let i = 0; i < 3; i++) {
      markFailure(registry, 'resident-limit', new CollaborationUnavailableError('resident-limit'));
    }
    expect(registry.get('resident-limit')).toMatchObject({
      owner: 'system',
      nextRetryAtMs: now + 600_000,
      recovery: { lifecycle: 'scheduled' },
    });

    const timed = build();
    markFailure(
      timed,
      'resident-limit-notes',
      new Error('create-page x.md failed: 503 resident-limit'),
    );
    now += 60_000;
    timed.sweepEscalations();
    expect(timed.get('resident-limit-notes')).toMatchObject({
      reason: 'unreachable',
      owner: 'system',
      recovery: { lifecycle: 'scheduled', deadlineAtMs: now + 10_000 },
    });
  });

  test('a different unreachable failure on a resident-limit row starts its own budget before the slow schedule', () => {
    const registry = build();
    for (let i = 0; i < 5; i++) markFailure(registry, 'note', new ResidentLimitError('note'));
    now += 60_000;

    markFailure(registry, 'note', new CollaborationUnavailableError('note'));
    expect(registry.get('note')).toMatchObject({ owner: 'system', attempts: 1 });
    registry.sweepEscalations();
    expect(registry.get('note')?.owner).toBe('system');

    markFailure(registry, 'note', new CollaborationUnavailableError('note'));
    expect(registry.get('note')).toMatchObject({ attempts: 2, nextRetryAtMs: now + 200 });
    markFailure(registry, 'note', new CollaborationUnavailableError('note'));
    expect(registry.get('note')).toMatchObject({
      owner: 'system',
      attempts: 3,
      nextRetryAtMs: now + 600_000,
      recovery: { lifecycle: 'scheduled' },
    });
  });

  test('a different failure inside an admitted operation on a resident-limit row starts its own budget before the slow schedule', () => {
    const registry = build();
    admitAndFail(registry, 'first', new ResidentLimitError('note'));
    expect(admitAndFail(registry, 'second', new ResidentLimitError('note'))).toMatchObject({
      attempts: 2,
    });

    expect(
      admitAndFail(registry, 'third', new CollaborationUnavailableError('note')),
    ).toMatchObject({
      owner: 'system',
      attempts: 1,
      recovery: { lifecycle: 'scheduled' },
    });
    expect(custody.readRecoveryEpisode(key('note'))).toMatchObject({
      attempts: 1,
      lifecycle: 'scheduled',
    });

    admitAndFail(registry, 'fourth', new CollaborationUnavailableError('note'));
    const failedAt = now;
    expect(
      admitAndFail(registry, 'fifth', new CollaborationUnavailableError('note')),
    ).toMatchObject({
      owner: 'system',
      attempts: 3,
      nextRetryAtMs: failedAt + 600_000,
      recovery: { lifecycle: 'scheduled', outcome: null },
    });
  });

  test('repeated refusals at the open-document limit keep only the first and latest attempt records', () => {
    const registry = build();
    admitAndFail(registry, 'first', new ResidentLimitError('note'));
    admitAndFail(registry, 'second', new ResidentLimitError('note'));
    expect(attemptRecords()).toEqual(['second', 'first']);

    expect(admitAndFail(registry, 'third', new ResidentLimitError('note'))).toMatchObject({
      attempts: 3,
      recovery: { lifecycle: 'scheduled' },
    });
    expect(attemptRecords()).toEqual(['third', 'first']);
    expect(custody.readRecoveryOperation('third')).toMatchObject({ outcome: 'failed' });
    expect(custody.readDocStatus(key('note'))).toMatchObject({ attempts: 3 });
  });

  test('an attempt whose outcome is unknown keeps its record through repeated refusals at the open-document limit', () => {
    const registry = build({ escalation: { attempts: 6, ms: 10_000 } });
    admitAndFail(registry, 'first', new ResidentLimitError('note'));
    admitAndFail(registry, 'second', new ResidentLimitError('note'));
    admit(registry, 'open');
    now = markFailure(registry, 'note', new ResidentLimitError('note')).nextRetryAtMs ?? now;
    expect(custody.readRecoveryOperation('open')).toMatchObject({ completedAtMs: null });

    admitAndFail(registry, 'fourth', new ResidentLimitError('note'));
    expect(attemptRecords()).toEqual(['fourth', 'open', 'first']);
  });

  test('a refusal at the open-document limit right after another kind of failure keeps every attempt record', () => {
    const registry = build({ escalation: { attempts: 6, ms: 10_000 } });
    admitAndFail(registry, 'first', new ResidentLimitError('note'));
    admitAndFail(registry, 'second', new CollaborationUnavailableError('note'));
    admitAndFail(registry, 'third', new ResidentLimitError('note'));
    expect(attemptRecords()).toEqual(['third', 'second', 'first']);

    admitAndFail(registry, 'fourth', new ResidentLimitError('note'));
    expect(attemptRecords()).toEqual(['fourth', 'first']);
  });

  test("repeated refusals at the open-document limit leave another waiting file's attempt records alone", () => {
    const registry = build({ escalation: { attempts: 6, ms: 10_000 } });
    admitAndFail(registry, 'note-1', new ResidentLimitError('note'));
    admitAndFail(registry, 'other-1', new ResidentLimitError('other'), 'other');
    admitAndFail(registry, 'note-2', new ResidentLimitError('note'));
    admitAndFail(registry, 'other-2', new ResidentLimitError('other'), 'other');
    admitAndFail(registry, 'note-3', new ResidentLimitError('note'));

    expect(attemptRecords()).toEqual(['note-3', 'note-1']);
    expect(attemptRecords('other')).toEqual(['other-2', 'other-1']);
  });

  test('a resident-limit refusal stays exempt from escalation after a restart', () => {
    const first = build();
    for (let i = 0; i < 5; i++) markFailure(first, 'note', new ResidentLimitError('note'));
    custody.close();
    custody = CustodyStore.open(join(dir, 'custody.db'));

    const second = build();
    second.hydrate();
    now += 60_000;
    second.sweepEscalations();
    expect(second.get('note')).toMatchObject({ owner: 'system', attempts: 5 });
    markFailure(second, 'note', new ResidentLimitError('note'));
    expect(second.get('note')).toMatchObject({ owner: 'system', attempts: 6 });
  });

  test('a resident-limit row an earlier build saved with the project wording stays exempt after a restart', () => {
    const first = build();
    const earlierDetail = `The cloud project is already holding its maximum number of open documents (${RESIDENT_LIMIT}).`;
    for (let i = 0; i < 5; i++) {
      first.mark({
        docId: 'note',
        relPath: 'note.md',
        reason: 'unreachable',
        owner: 'system',
        detail: earlierDetail,
      });
    }
    custody.close();
    custody = CustodyStore.open(join(dir, 'custody.db'));

    const second = build();
    second.hydrate();
    now += 60_000;
    second.sweepEscalations();
    expect(second.get('note')).toMatchObject({ owner: 'system', attempts: 5 });
    expect(second.get('note')?.nextRetryAtMs).not.toBeNull();
    expect(second.get('note')?.recovery.lifecycle).not.toBe('exhausted');
    markFailure(second, 'note', new ResidentLimitError('note'));
    expect(second.get('note')).toMatchObject({ owner: 'system', attempts: 6 });
  });

  test('a repeated user-owned conflict does not re-emit or bump attempts', () => {
    const registry = build();
    registry.mark({
      docId: 'note',
      relPath: 'note.md',
      reason: 'conflict',
      owner: 'user',
      shape: 'modify-delete',
    });
    registry.mark({
      docId: 'note',
      relPath: 'note.md',
      reason: 'conflict',
      owner: 'user',
      shape: 'modify-delete',
    });

    expect(stuckEvents()).toHaveLength(1);
    expect(registry.get('note')?.attempts).toBe(1);
  });

  test('a file moved from one refused name to another is announced again under the new one', () => {
    const registry = build();
    const refusedAs = (relPath: string) =>
      registry.mark({
        docId: 'page',
        relPath,
        reason: 'name-refused',
        owner: 'user',
        detail: `'${relPath}' stays on this computer`,
      });

    refusedAs('a?.md');
    refusedAs('b?.md');
    refusedAs('b?.md');

    expect(stuckEvents().map(({ relPath }) => relPath)).toEqual(['a?.md', 'b?.md']);
  });

  test('a held file is announced with its upload limit, quietly kept at the same limit, and announced again when the limit changes', () => {
    const registry = build();
    const hold = (limitBytes: number) =>
      registry.mark({
        docId: 'asset:big',
        relPath: 'media/big.mov',
        reason: 'too-large',
        owner: 'user',
        limitBytes,
      });

    hold(24 * 1024 ** 2);
    hold(24 * 1024 ** 2);
    hold(27 * 1024 ** 2);

    expect(stuckEvents().map((event) => [event.reason, event.limitBytes, event.attempts])).toEqual([
      ['too-large', 24 * 1024 ** 2, 1],
      ['too-large', 27 * 1024 ** 2, 1],
    ]);
    expect(registry.snapshot()).toEqual([
      expect.objectContaining({ relPath: 'media/big.mov', limitBytes: 27 * 1024 ** 2 }),
    ]);
  });

  test('a clash row is announced naming the file it clashes with, quietly kept while that stays, and announced again when it changes', () => {
    const registry = build();
    const clash = (clashesWith: string) =>
      registry.mark({
        docId: 'asset:photo',
        relPath: 'media/photo.png',
        reason: 'name-clash',
        owner: 'user',
        clashesWith,
      });

    clash('media/Photo.png');
    clash('media/Photo.png');
    clash('media/PHOTO.png');

    expect(stuckEvents().map((event) => [event.reason, event.clashesWith, event.attempts])).toEqual(
      [
        ['name-clash', 'media/Photo.png', 1],
        ['name-clash', 'media/PHOTO.png', 1],
      ],
    );
    expect(registry.snapshot()).toEqual([
      expect.objectContaining({ relPath: 'media/photo.png', clashesWith: 'media/PHOTO.png' }),
    ]);
  });

  test('a held file restored after a restart is announced with the limit known at load, before the lane names it again', () => {
    build().mark({
      docId: 'asset:big',
      relPath: 'big.mov',
      reason: 'too-large',
      owner: 'user',
      limitBytes: 1024,
    });
    events = [];
    const restarted = build({
      restoredFactsOf: (entry) => ({ limitBytes: entry.reason === 'too-large' ? 2048 : null }),
    });
    restarted.hydrate();

    expect(restarted.snapshot()).toEqual([
      expect.objectContaining({ relPath: 'big.mov', limitBytes: 2048 }),
    ]);
    restarted.announce();
    expect(stuckEvents().map((event) => event.limitBytes)).toEqual([2048]);
  });

  test('a clash row, a changes-too-often row and a damaged-copy row restored after a restart are announced with their other name, last sync, automatic recheck and failed check, before the lane names them again', () => {
    const registry = build();
    registry.mark({
      docId: 'asset:photo.png',
      relPath: 'photo.png',
      reason: 'name-clash',
      owner: 'user',
      clashesWith: 'Photo.png',
    });
    registry.mark({
      docId: 'asset:app.log',
      relPath: 'app.log',
      reason: 'changes-too-often',
      owner: 'user',
      lastSyncedAt: 1_234,
    });
    registry.mark({
      docId: 'asset:chart.png',
      relPath: 'chart.png',
      reason: 'cloud-copy-damaged',
      owner: 'user',
      failedCheck: 'download-not-found',
    });
    events = [];
    const restarted = build({
      restoredFactsOf: (entry) => ({
        limitBytes: null,
        ...(entry.reason === 'name-clash' ? { clashesWith: 'Photo.png' } : {}),
        ...(entry.reason === 'changes-too-often'
          ? { lastSyncedAt: 1_234, automaticRecheck: 'background' as const }
          : {}),
        ...(entry.reason === 'cloud-copy-damaged'
          ? { failedCheck: 'download-not-found' as const }
          : {}),
      }),
    });
    restarted.hydrate();
    restarted.announce();

    expect(
      stuckEvents()
        .map((event) => ({
          relPath: event.relPath,
          clashesWith: event.clashesWith,
          lastSyncedAt: event.lastSyncedAt,
          automaticRecheck: event.automaticRecheck,
          failedCheck: event.failedCheck,
        }))
        .sort((a, b) => a.relPath.localeCompare(b.relPath)),
    ).toEqual([
      {
        relPath: 'app.log',
        clashesWith: undefined,
        lastSyncedAt: 1_234,
        automaticRecheck: 'background',
        failedCheck: undefined,
      },
      {
        relPath: 'chart.png',
        clashesWith: undefined,
        lastSyncedAt: undefined,
        automaticRecheck: undefined,
        failedCheck: 'download-not-found',
      },
      {
        relPath: 'photo.png',
        clashesWith: 'Photo.png',
        lastSyncedAt: undefined,
        automaticRecheck: undefined,
        failedCheck: undefined,
      },
    ]);
  });

  test('a row cleared and held again by a reattempt keeps its incident while its condition is unchanged, and gets a new one when it changes, the file synced or the file was removed in between', () => {
    const registry = build();
    const held = {
      docId: 'asset:big',
      relPath: 'big.mov',
      reason: 'too-large',
      owner: 'user',
    } as const;
    const first = registry.mark({ ...held, limitBytes: 1024 }).incidentId;

    registry.reattempt('asset:big');
    registry.clear('asset:big', 'local');
    expect(registry.mark({ ...held, limitBytes: 1024 }).incidentId).toBe(first);

    registry.reattempt('asset:big');
    registry.clear('asset:big', 'local');
    const changed = registry.mark({ ...held, limitBytes: 2048 }).incidentId;
    expect(changed).not.toBe(first);

    registry.reattempt('asset:big');
    registry.clear('asset:big', 'local');
    registry.settledAt('big.mov');
    expect(registry.mark({ ...held, limitBytes: 2048 }).incidentId).not.toBe(changed);
    registry.clear('asset:big', 'local');

    const afterSync = registry.mark({ ...held, limitBytes: 2048 }).incidentId;
    registry.reattempt('asset:big');
    registry.clear('asset:big', 'local');
    registry.unlinkedAt('big.mov');
    expect(registry.mark({ ...held, limitBytes: 2048 }).incidentId).not.toBe(afterSync);

    registry.clear('asset:big', 'local');
    const unprompted = registry.mark({ ...held, limitBytes: 2048 }).incidentId;
    registry.clear('asset:big', 'local');
    expect(registry.mark({ ...held, limitBytes: 2048 }).incidentId).not.toBe(unprompted);
  });

  test('clearing emits doc-unstuck, moves the incident to history and drops conflict rows', () => {
    const registry = build();
    custody.recordConflict(key('note'), {
      reason: 'block-conflict',
      base: 'b',
      ours: 'o',
      theirs: 't',
    });
    registry.mark({ docId: 'note', relPath: 'note.md', reason: 'conflict', owner: 'user' });

    now += 500;
    registry.clear('note', 'resolve');

    expect(registry.get('note')).toBeNull();
    expect(custody.readDocStatus(key('note'))).toBeNull();
    expect(custody.readConflicts(key('note'))).toEqual([]);
    const unstuck = events.filter((event) => event.kind === 'doc-unstuck');
    expect(unstuck).toHaveLength(1);
    expect(registry.history()).toMatchObject([
      {
        documentPath: 'note.md',
        reason: 'conflict',
        owner: 'user',
        outcome: 'resolve',
        resolvedAt: now,
      },
    ]);
  });

  test('clearing a quarantine incident also drops the quarantine row', () => {
    const registry = build();
    custody.recordQuarantine(key('note'), { reason: 'conflict-markers' });
    registry.mark({
      docId: 'note',
      relPath: 'note.md',
      reason: 'cloud-conflict-markers',
      owner: 'user',
    });
    registry.clear('note', 'server');

    expect(custody.readQuarantine(key('note'))).toBeNull();
  });

  test('a recovered incident follows a renamed durable document mapping', () => {
    custody.commitMapping(key('note'), 1, { relPath: 'note.md' });
    custody.recordConflict(key('note'), {
      reason: 'block-conflict',
      base: 'b',
      ours: 'o',
      theirs: 't',
    });
    const first = build();
    const entry = first.mark({
      docId: 'note',
      relPath: 'note.md',
      reason: 'conflict',
      owner: 'user',
      shape: 'both-modified',
    });
    custody.commitMapping(key('note'), 2, { relPath: 'renamed.md' });
    custody.close();
    custody = CustodyStore.open(join(dir, 'custody.db'));
    const second = build();
    second.hydrate();
    expect(second.byPath('renamed.md')).toMatchObject({
      incidentId: entry.incidentId,
      relPath: 'renamed.md',
      reason: 'conflict',
      attempts: 1,
    });
    expect(second.byPath('note.md')).toBeNull();
    expect(custody.readConflicts(key('note'))).toContainEqual(
      expect.objectContaining({ ours: 'o' }),
    );
    events = [];
    second.announce();
    expect(stuckEvents()).toMatchObject([
      { incidentId: entry.incidentId, documentPath: 'renamed.md' },
    ]);
    expect(custody.readDocStatus(key('note'))).toMatchObject({ relPath: 'renamed.md' });
  });

  test('persisted incidents survive a restart and are announced once', () => {
    const first = build();
    first.mark({ docId: 'note', relPath: 'note.md', reason: 'internal', owner: 'system' });
    events = [];

    const second = build();
    second.hydrate();
    expect(events).toEqual([]);

    second.announce();
    expect(stuckEvents()).toHaveLength(1);
    expect(second.get('note')?.attempts).toBe(1);

    second.announce();
    expect(stuckEvents()).toHaveLength(1);
  });

  test('clearing an incident that was never announced emits nothing but still records history', () => {
    const first = build();
    first.mark({ docId: 'note', relPath: 'note.md', reason: 'internal', owner: 'system' });

    const second = build();
    second.hydrate();
    events = [];
    second.clear('note', 'server');

    expect(events).toEqual([]);
    expect(second.history()).toHaveLength(1);
  });

  test('pre-existing conflict and quarantine rows migrate into visible incidents', () => {
    custody.recordConflict(key('old-conflict'), {
      reason: 'block-conflict',
      base: '',
      ours: 'mine',
      theirs: 'theirs',
    });
    custody.recordQuarantine(key('old-quarantine'), { reason: 'conflict-markers' });
    custody.commitMapping(key('old-conflict'), 1, { relPath: 'notes/old-conflict.md' });

    const registry = build();
    registry.hydrate();
    registry.announce();

    const byDoc = new Map(stuckEvents().map((event) => [event.documentPath, event]));
    expect(byDoc.get('notes/old-conflict.md')).toMatchObject({
      reason: 'conflict',
      owner: 'user',
      shape: 'both-modified',
    });
    expect(byDoc.get('old-quarantine')).toMatchObject({
      reason: 'cloud-conflict-markers',
      owner: 'user',
    });
  });

  test('migration ignores documents that already have a persisted status row', () => {
    const first = build();
    first.mark({ docId: 'note', relPath: 'note.md', reason: 'permission', owner: 'user' });
    custody.recordConflict(key('note'), {
      reason: 'block-conflict',
      base: '',
      ours: '',
      theirs: '',
    });

    const second = build();
    second.hydrate();
    expect(second.get('note')?.reason).toBe('permission');
    expect(second.all()).toHaveLength(1);
  });

  test('a manual retry resets attempts on an exhausted machine incident', () => {
    const registry = build();
    for (let i = 0; i < 4; i++) {
      registry.mark({ docId: 'note', relPath: 'note.md', reason: 'internal', owner: 'system' });
    }
    expect(registry.get('note')).toMatchObject({
      owner: 'system',
      recovery: { lifecycle: 'exhausted' },
    });

    const reset = registry.resetForManualRetry('note');
    expect(reset?.attempts).toBe(0);
    expect(reset?.owner).toBe('system');
    expect(reset?.nextRetryAtMs).toBe(now);
  });

  test('a manual retry leaves an inherently user-owned reason with the user', () => {
    const registry = build();
    registry.mark({ docId: 'note', relPath: 'note.md', reason: 'permission', owner: 'user' });
    expect(registry.resetForManualRetry('note')?.owner).toBe('user');
  });

  test('a refused manual retry on a user-owned hold settles back to blocked and announces it', () => {
    const registry = build();
    registry.mark({ docId: 'note', relPath: 'note.md', reason: 'permission', owner: 'user' });
    registry.resetForManualRetry('note');
    expect(stuckEvents().at(-1)).toMatchObject({ recovery: { lifecycle: 'scheduled' } });

    registry.settleManualRetry('note');
    expect(stuckEvents().at(-1)).toMatchObject({
      nextRetryAt: null,
      recovery: { lifecycle: 'blocked' },
    });
  });

  test('dueForRetry returns only system-owned entries past their schedule, bounded', () => {
    const registry = build();
    for (const docId of ['a', 'b', 'c']) {
      registry.mark({ docId, relPath: `${docId}.md`, reason: 'internal', owner: 'system' });
    }
    registry.mark({ docId: 'd', relPath: 'd.md', reason: 'conflict', owner: 'user' });

    expect(registry.dueForRetry(10)).toEqual([]);
    now += 1_000;
    expect(registry.dueForRetry(10).map((entry) => entry.docId)).toEqual(['a', 'b', 'c']);
    expect(registry.dueForRetry(2)).toHaveLength(2);
  });

  test('the snapshot matches the wire shape the bridge carries', () => {
    const registry = build();
    const entry = registry.mark({
      docId: 'note',
      relPath: 'notes/note.md',
      reason: 'conflict',
      owner: 'user',
      shape: 'both-modified',
      detail: 'block-conflict',
    });

    expect(registry.snapshot()).toEqual([
      {
        incidentId: entry.incidentId,
        documentPath: 'notes/note.md',
        relPath: 'notes/note.md',
        reason: 'conflict',
        owner: 'user',
        shape: 'both-modified',
        detail: 'block-conflict',
        attempts: 1,
        since: now,
        nextRetryAt: null,
        recovery: {
          lifecycle: 'blocked',
          stage: 'ordinary',
          stop: null,
          identityUncertain: false,
          maxAttempts: 3,
          deadlineAt: now + 10_000,
        },
      },
    ]);
  });

  describe('an unreachable page that keeps failing after its budget', () => {
    const unreachable = (registry: StuckRegistry, docId = 'note') =>
      markFailure(registry, docId, new Error(`create-page ${docId}.md failed: 503 busy`));

    test('waits 10, 20 and 40 minutes, then every hour, and never stops', () => {
      const registry = build();
      const waits: Array<number | null> = [];
      for (let i = 0; i < 8; i++) {
        const entry = unreachable(registry);
        waits.push(entry.nextRetryAtMs === null ? null : entry.nextRetryAtMs - now);
        now += 10 * 3_600_000;
        registry.sweepEscalations();
      }
      expect(waits).toEqual([
        100, 200, 600_000, 1_200_000, 2_400_000, 3_600_000, 3_600_000, 3_600_000,
      ]);
      expect(registry.get('note')).toMatchObject({
        owner: 'system',
        attempts: 8,
        recovery: { lifecycle: 'scheduled', outcome: null, deadlineAtMs: now + 10_000 },
      });
      expect(registry.snapshot()[0]?.recovery).toMatchObject({
        lifecycle: 'scheduled',
        stop: null,
        retriesUntilResolved: true,
      });
    });

    test('an unclassified failure and a Cloud refusal still stop once their budget is spent', () => {
      const registry = build();
      for (let i = 0; i < 3; i++) {
        markFailure(registry, 'internal', new Error('an unforeseen daemon failure'));
        markFailure(registry, 'refused', new Error('create-page refused.md failed: 400 bad'));
      }
      for (const docId of ['internal', 'refused']) {
        expect(registry.get(docId)).toMatchObject({
          nextRetryAtMs: null,
          recovery: { lifecycle: 'exhausted', outcome: 'attempts' },
        });
      }
      expect(registry.snapshot().map((doc) => doc.recovery?.retriesUntilResolved)).toEqual([
        undefined,
        undefined,
      ]);
      expect(registry.attemptLimit('internal')).toBe(3);
      expect(registry.attemptLimit('refused')).toBe(3);
    });

    test('a page an earlier build stopped is not reported as retrying until resolved', () => {
      const first = build();
      for (let i = 0; i < 3; i++)
        markFailure(first, 'note', new Error('an unforeseen daemon failure'));
      const raw = new DatabaseSync(join(dir, 'custody.db'));
      raw
        .prepare("UPDATE doc_status SET reason = 'unreachable', detail = ? WHERE doc_id = 'note'")
        .run('create-page note.md failed: 503 busy');
      raw.close();

      const second = build();
      second.hydrate();
      expect(second.snapshot()).toEqual([
        expect.objectContaining({
          reason: 'unreachable',
          recovery: expect.objectContaining({ lifecycle: 'exhausted', stop: 'attempts' }),
        }),
      ]);
      expect(second.snapshot()[0]?.recovery?.retriesUntilResolved).toBeUndefined();
    });

    test('keeps only its first and latest finished starts while it retries slowly', () => {
      const registry = build();
      for (const operationId of ['first', 'second', 'third', 'fourth', 'fifth']) {
        registry.sweepEscalations();
        admitAndFail(registry, operationId, new CollaborationUnavailableError('note'));
      }
      expect(registry.get('note')).toMatchObject({
        attempts: 5,
        recovery: { lifecycle: 'scheduled' },
      });
      expect(custody.readDocStatus(key('note'))).toMatchObject({ attempts: 5 });
      expect(attemptRecords()).toEqual(['fifth', 'first']);
    });

    test('has no attempt limit at admission', () => {
      const registry = build();
      unreachable(registry);
      expect(registry.attemptLimit('note')).toBe(Number.POSITIVE_INFINITY);
    });

    test('a slow wait can be reopened by new evidence, but a fast-round wait cannot', () => {
      const registry = build();
      unreachable(registry);
      expect(registry.retryingSlowly('note')).toBe(false);
      expect(registry.rearm('note', 'local-change')).toBeNull();

      unreachable(registry);
      unreachable(registry);
      expect(registry.retryingSlowly('note')).toBe(true);
      expect(registry.rearm('note', 'cloud-change')).not.toBeNull();
      expect(registry.get('note')).toMatchObject({
        attempts: 0,
        nextRetryAtMs: now,
        recovery: {
          lifecycle: 'scheduled',
          trigger: 'rearm:cloud-change',
          deadlineAtMs: now + 10_000,
        },
      });
      expect(registry.retryingSlowly('note')).toBe(false);
    });

    test('a page on its fast round is offered before a slow one that came due earlier', () => {
      const registry = build();
      for (let i = 0; i < 3; i++) unreachable(registry, 'slow');
      now += 600_000;
      unreachable(registry, 'fast');
      now += 1_000;
      expect(registry.dueForRetry(10).map((entry) => entry.docId)).toEqual(['fast', 'slow']);
    });

    test('a saved wait longer than the schedule allows is cut back after a restart', () => {
      const first = build();
      unreachable(first, 'fresh');
      now = 30 * 86_400_000;
      for (let i = 0; i < 3; i++) unreachable(first, 'skewed');
      custody.close();
      custody = CustodyStore.open(join(dir, 'custody.db'));

      now = 1_000;
      const second = build();
      second.hydrate();
      expect(second.get('skewed')).toMatchObject({ attempts: 3, nextRetryAtMs: now + 4_320_000 });
      expect(second.get('fresh')).toMatchObject({ attempts: 1, nextRetryAtMs: now + 100 });
    });
  });

  test('history is capped and newest first', () => {
    const registry = build();
    for (let i = 0; i < 205; i++) {
      registry.mark({ docId: `d${i}`, relPath: `d${i}.md`, reason: 'internal', owner: 'system' });
      now += 1;
      registry.clear(`d${i}`, 'retry');
    }
    const history = registry.history();
    expect(history).toHaveLength(200);
    expect(history[0]?.documentPath).toBe('d204.md');
  });

  describe('announcing an automatic recheck that a withdrawn download origin changes', () => {
    const subjectRecheck: StuckRegistryConfig['subjectRecheck'] = (entry) =>
      entry.owner === 'user' && isBestEffortDownload(entry) ? 'background' : undefined;

    function announcedRow(path: string) {
      return stuckEvents().findLast((event) => event.documentPath === path);
    }

    test('a recurring failure without the download announces the changed recheck', () => {
      const registry = build({ subjectRecheck });
      registry.markExcludedDownload({ docId: 'page', relPath: 'page.md', reason: 'permission' });
      expect(announcedRow('page.md')).toMatchObject({ automaticRecheck: 'background' });

      registry.mark({ docId: 'page', relPath: 'page.md', reason: 'permission', owner: 'user' });

      const [row] = registry.snapshot();
      expect(row).toMatchObject({ relPath: 'page.md', owner: 'user' });
      expect(row?.automaticRecheck).toBeUndefined();
      expect(announcedRow('page.md')).toEqual({ kind: 'doc-stuck', ...row });
    });

    test('custody retained after the download announces the changed recheck', () => {
      const registry = build({ subjectRecheck });
      registry.markExcludedDownload({ docId: 'page', relPath: 'page.md', reason: 'unreachable' });
      expect(announcedRow('page.md')).toMatchObject({ automaticRecheck: 'background' });
      custody.recordConflict(key('page'), {
        reason: 'block-conflict',
        base: 'b0',
        ours: 'o0',
        theirs: 't0',
      });

      registry.markExcludedDownload({ docId: 'page', relPath: 'page.md', reason: 'unreachable' });

      const [row] = registry.snapshot();
      expect(row).toMatchObject({ relPath: 'page.md' });
      expect(row?.automaticRecheck).toBeUndefined();
      expect(announcedRow('page.md')).toEqual({ kind: 'doc-stuck', ...row });
    });

    test('a custody write that fails while withdrawing the download leaves the withdrawal to the next failure', () => {
      const registry = build({ subjectRecheck });
      registry.markExcludedDownload({ docId: 'page', relPath: 'page.md', reason: 'unreachable' });
      custody.recordConflict(key('page'), {
        reason: 'block-conflict',
        base: 'b0',
        ours: 'o0',
        theirs: 't0',
      });
      const write = vi.spyOn(custody, 'recordRecoveryIncident').mockImplementationOnce(() => {
        throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
      });
      expect(() =>
        registry.markExcludedDownload({ docId: 'page', relPath: 'page.md', reason: 'unreachable' }),
      ).toThrow('database or disk is full');
      write.mockRestore();
      expect(registry.snapshot()).toMatchObject([
        { relPath: 'page.md', automaticRecheck: 'background' },
      ]);
      expect(announcedRow('page.md')).toMatchObject({ automaticRecheck: 'background' });

      registry.markExcludedDownload({ docId: 'page', relPath: 'page.md', reason: 'unreachable' });

      const [row] = registry.snapshot();
      expect(row).toMatchObject({ relPath: 'page.md' });
      expect(row?.automaticRecheck).toBeUndefined();
      expect(announcedRow('page.md')).toEqual({ kind: 'doc-stuck', ...row });
    });
  });

  test('a restored-access rearm announces that a person-owned permission hold no longer rechecks itself', () => {
    const registry = build({
      subjectRecheck: (entry) =>
        entry.reason === 'permission' && registry.rearmable(entry.docId) !== null
          ? 'document-access'
          : undefined,
    });
    const announced = () => stuckEvents().findLast((event) => event.documentPath === 'page.md');
    registry.mark({ docId: 'page', relPath: 'page.md', reason: 'permission', owner: 'user' });
    expect(announced()).toMatchObject({ automaticRecheck: 'document-access' });

    expect(registry.rearm('page', 'access-restored')).not.toBeNull();

    const [row] = registry.snapshot();
    expect(row).toMatchObject({ relPath: 'page.md', owner: 'system' });
    expect(row?.automaticRecheck).toBeUndefined();
    expect(announced()).toEqual({ kind: 'doc-stuck', ...row });
  });

  test('a restored-access rearm hands a person-owned hold to the retry queue, which keeps it after a failed settlement write', () => {
    const registry = build();
    registry.mark({ docId: 'page', relPath: 'page.md', reason: 'permission', owner: 'user' });
    expect(registry.dueForRetry(10)).toEqual([]);

    expect(registry.rearm('page', 'access-restored')).not.toBeNull();
    expect(registry.dueForRetry(10)).toMatchObject([{ docId: 'page', owner: 'system' }]);

    const write = vi.spyOn(custody, 'resolveRecoveryIncident').mockImplementationOnce(() => {
      throw new Error('SQLITE_IOERR: disk I/O error');
    });
    expect(() => registry.clear('page', 'retry')).toThrow('SQLITE_IOERR');
    write.mockRestore();
    expect(registry.dueForRetry(10)).toMatchObject([{ docId: 'page' }]);
  });
});

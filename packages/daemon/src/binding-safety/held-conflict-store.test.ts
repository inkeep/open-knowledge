import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { CustodyStore } from '../custody-store.ts';
import type { LocalEffect } from '../review-snapshot.ts';

const choice = {
  conflictId: 'notes/a',
  docId: 'notes/a',
  relPath: 'notes/a.md',
  conflictRevision: 'rev-1',
  strategy: 'cloud' as const,
  local: { kind: 'present' as const, digest: 'ours' },
  cloud: { kind: 'version' as const, itemId: 'document:d1', version: 'v1' },
  cloudDigest: 'theirs',
  manualContent: null,
  manualDigest: null,
  copyPath: null,
  copyGuard: null,
};

const effect: LocalEffect = {
  effectId: 'take-cloud:notes/a',
  kind: 'replace',
  conflictId: 'notes/a',
  path: 'notes/a.md',
  fromPath: null,
  expectedLocal: { kind: 'present', digest: 'ours' },
  landDigest: 'theirs',
  cloudSource: { kind: 'version', itemId: 'document:d1', version: 'v1' },
  dependsOn: [],
};

describe('HeldConflictStore over real custody', () => {
  let dir: string;
  let path: string;
  const open: CustodyStore[] = [];

  function openCustody(): CustodyStore {
    const custody = CustodyStore.open(path);
    open.push(custody);
    return custody;
  }

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-held-conflicts-')));
    path = join(dir, 'custody.db');
  });

  afterEach(() => {
    for (const custody of open.splice(0)) custody.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test('a staged choice belongs to the workspace that staged it', () => {
    const custody = openCustody();
    custody.heldConflictsFor('ws-1').stage(choice);
    expect(custody.heldConflictsFor('ws-2').staged()).toEqual([]);
    expect(custody.heldConflictsFor('ws-1').stagedCount()).toBe(1);
  });

  test('a later choice for the same conflict replaces the earlier one, and unstaging removes it', () => {
    const store = openCustody().heldConflictsFor('ws-1');
    store.stage(choice);
    store.stage({
      ...choice,
      strategy: 'content',
      manualContent: '# Merged\n',
      manualDigest: 'merged',
    });
    expect(store.staged()).toEqual([
      expect.objectContaining({ strategy: 'content', manualContent: '# Merged\n' }),
    ]);
    expect(store.unstage('notes/a')).toBe(true);
    expect(store.unstage('notes/a')).toBe(false);
    expect(store.staged()).toEqual([]);
  });

  test('local steps keep their order, phases and read witness across a reopen', () => {
    const store = openCustody().heldConflictsFor('ws-1');
    store.stage(choice);
    store.recordSteps('review-1', [
      { kind: 'effect', conflictId: 'notes/a', effect },
      {
        kind: 'complete',
        conflictId: 'notes/a',
        completion: {
          docId: 'notes/a',
          relPath: 'notes/a.md',
          strategy: 'cloud',
          local: choice.local,
          cloud: choice.cloud,
          baselineDigest: 'theirs',
          operationIds: [],
        },
      },
    ]);
    store.recordWitness('review-1', effect.effectId, {
      version: 'v1',
      digest: 'theirs',
      readAtMs: 5,
    });
    store.markPhase('review-1', 'complete:notes/a', 'interrupted', 'not-attempted');
    open.pop()?.close();
    const reopened = openCustody().heldConflictsFor('ws-1');
    expect(
      reopened.steps('review-1').map((step) => [step.stepId, step.kind, step.phase, step.witness]),
    ).toEqual([
      [
        'take-cloud:notes/a',
        'effect',
        'witnessed',
        { version: 'v1', digest: 'theirs', readAtMs: 5 },
      ],
      ['complete:notes/a', 'complete', 'interrupted', null],
    ]);
    expect(reopened.staged()).toEqual([expect.objectContaining({ conflictId: 'notes/a' })]);
  });
  test('projects only reviews with recoverable effects or completion bookkeeping, scoped to their workspace', () => {
    const custody = openCustody();
    const store = custody.heldConflictsFor('ws-1');
    const expected = [];
    for (const phase of [
      'pending',
      'witnessed',
      'landed',
      'done',
      'refused',
      'interrupted',
    ] as const) {
      for (const kind of ['effect', 'complete'] as const) {
        const reviewId = `${kind}-${phase}`;
        store.recordSteps(reviewId, [
          kind === 'effect'
            ? { kind, conflictId: 'notes/a', effect }
            : {
                kind,
                conflictId: 'notes/a',
                completion: {
                  docId: 'notes/a',
                  relPath: 'notes/a.md',
                  strategy: 'mine',
                  local: choice.local,
                  cloud: choice.cloud,
                  baselineDigest: 'ours',
                  operationIds: ['op'],
                },
              },
        ]);
        store.markPhase(reviewId, kind === 'effect' ? effect.effectId : 'complete:notes/a', phase);
        if (
          ['pending', 'witnessed', 'landed'].includes(phase) ||
          (kind === 'complete' && phase === 'interrupted')
        )
          expected.push(reviewId);
      }
    }
    expect([...store.recoverableReviewIds()].sort()).toEqual(expected.sort());
    expect([...custody.heldConflictsFor('ws-2').recoverableReviewIds()]).toEqual([]);
  });
});

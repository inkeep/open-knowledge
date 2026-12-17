import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reconcile } from '@inkeep/openknowledge-server/merge';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  type ApplyDecision,
  decideApply,
  decideLocalPush,
  droppedOursLines,
  isSuspectEmptying,
  isSuspectLocalEmptying,
} from './apply-decision.ts';
import { CustodyStore, type DocKey } from './custody-store.ts';
import type { ReconcileInput, ReconcileOutcome } from './guarded-merge.ts';

const DOC = 'daemon-doc';

function input(base: string, ours: string, theirs: string): ReconcileInput {
  return { documentPath: DOC, base, ours, theirs };
}

describe('the loss tripwire flags dropped ours-only lines by multiset containment', () => {
  test('a line our side inserted and the result dropped is reported', () => {
    expect(droppedOursLines('a', 'a\nb', 'a')).toEqual(['b']);
  });

  test('a result that keeps every ours-only line reports nothing', () => {
    expect(droppedOursLines('a', 'a\nb', 'a\nb\nc')).toEqual([]);
  });

  test('a line the other side deleted from base is not ours to protect', () => {
    expect(droppedOursLines('a\nb', 'a\nb', 'b')).toEqual([]);
  });

  test('block trimming and blank-line normalization are tolerated', () => {
    expect(droppedOursLines('a', 'a\n\n    b', 'a\n\nb')).toEqual([]);
  });

  test('an emptied result drops every ours-only line', () => {
    expect(droppedOursLines('a', 'a\nb\nc', '')).toEqual(['b', 'c']);
  });
});

describe('the emptying guard distrusts a whole-doc wipe from one local read', () => {
  const substantial =
    '# Title\n\nA reasonably sized paragraph of synced content that matters here.';

  test('a substantial doc gutted while our side still holds content is suspect', () => {
    expect(isSuspectEmptying(substantial, substantial, '')).toBe(true);
  });

  test('a substantial doc shrunk many-fold while our side is unchanged is suspect', () => {
    expect(isSuspectEmptying(substantial, substantial, 'x')).toBe(true);
  });

  test('an intended emptying on our own side is not suspect', () => {
    expect(isSuspectEmptying(substantial, '', '')).toBe(false);
  });

  test('an ordinary edit that keeps the doc substantial is not suspect', () => {
    expect(isSuspectEmptying(substantial, substantial, `${substantial} plus an edit`)).toBe(false);
  });

  test('a doc that was never substantial has nothing to protect', () => {
    expect(isSuspectEmptying('hi', 'hi', '')).toBe(false);
  });
});

describe('decideLocalPush guards a local emptying before it is pushed to the server', () => {
  const substantial =
    '# Title\n\nA reasonably sized paragraph of synced content that matters here.';

  test('a zero-byte read of a substantial doc is a suspect local emptying', () => {
    expect(isSuspectLocalEmptying(substantial, '')).toBe(true);
  });

  test('a many-fold shrink of a substantial doc is a suspect local emptying', () => {
    expect(isSuspectLocalEmptying(substantial, 'x')).toBe(true);
  });

  test('an ordinary local edit that keeps the doc substantial is not suspect', () => {
    expect(isSuspectLocalEmptying(substantial, `${substantial} and more`)).toBe(false);
  });

  test('a doc that was never substantial has nothing to protect', () => {
    expect(isSuspectLocalEmptying('hi', '')).toBe(false);
  });

  test('a whole-doc emptying escalates to a suspect-emptying conflict rather than pushing', () => {
    const decision = decideLocalPush(substantial, '');
    expect(decision.kind).toBe('conflict');
    if (decision.kind !== 'conflict') throw new Error('expected a conflict decision');
    expect(decision.record.reason).toBe('suspect-emptying');
    expect(decision.record.base).toBe(substantial);
    expect(decision.record.ours).toBe('');
    expect(decision.record.theirs).toBe(substantial);
  });

  test('a trustworthy local edit is pushed verbatim', () => {
    const edited = `${substantial}\n\nAppended locally.`;
    expect(decideLocalPush(substantial, edited)).toEqual({ kind: 'push', content: edited });
  });
});

describe('decideApply keeps clean and merged results safe before applying', () => {
  test('a merged result that retains every ours-only line applies without escalation', () => {
    const base = 'shared';
    const ours = 'shared\n\nlocal only line';
    const theirs = 'shared\n\nremote line';
    const merged: ReconcileOutcome = {
      kind: 'merged',
      newContent: 'shared\n\nremote line\n\nlocal only line',
      mergedBlocks: 3,
    };
    expect(decideApply(input(base, ours, theirs), merged)).toEqual({
      kind: 'apply',
      newContent: merged.newContent,
    });
  });

  test('a merged result that dropped an ours-only line escalates instead of applying', () => {
    const base = 'shared';
    const ours = 'shared\n\nlocal only line';
    const theirs = 'shared\n\nremote line';
    const lossy: ReconcileOutcome = {
      kind: 'merged',
      newContent: 'shared\n\nremote line',
      mergedBlocks: 2,
    };

    const decision = decideApply(input(base, ours, theirs), lossy);

    expect(decision.kind).toBe('conflict');
    if (decision.kind !== 'conflict') return;
    expect(decision.record.reason).toBe('dropped-local-line');
    expect(decision.record).toMatchObject({ base, ours, theirs });
  });

  test('a clean result that wipes a substantial doc our side still holds escalates', () => {
    const base = '# Title\n\nA reasonably sized paragraph of synced content that matters here.';
    const outcome: ReconcileOutcome = { kind: 'clean', newContent: '' };

    const decision = decideApply(input(base, base, ''), outcome);

    expect(decision.kind).toBe('conflict');
    if (decision.kind === 'conflict') expect(decision.record.reason).toBe('suspect-emptying');
  });

  test('a clean result with no ours-only insertions applies', () => {
    const outcome: ReconcileOutcome = { kind: 'clean', newContent: 'the remote content' };
    expect(decideApply(input('base', 'base', 'the remote content'), outcome)).toEqual({
      kind: 'apply',
      newContent: 'the remote content',
    });
  });
});

describe('every non-applied outcome is a visible conflict or quarantine, never silent', () => {
  test('a conflicts outcome becomes a conflict record retaining base, ours and theirs', () => {
    const outcome: ReconcileOutcome = {
      kind: 'conflicts',
      newContent: 'o',
      conflicts: [{ blockIndex: 0, base: 'b', ours: 'o', theirs: 't' }],
    };
    expect(decideApply(input('b', 'o', 't'), outcome)).toEqual({
      kind: 'conflict',
      record: { reason: 'block-conflict', base: 'b', ours: 'o', theirs: 't' },
    });
  });

  test('a conflict record carries no in-file conflict markers', () => {
    const marked = 'body\n\n<<<<<<< HEAD\nmine\n=======\nyours\n>>>>>>> other';
    const outcome: ReconcileOutcome = {
      kind: 'conflicts',
      newContent: 'o',
      conflicts: [{ blockIndex: 0, base: 'b', ours: 'o', theirs: marked }],
    };
    const decision = decideApply(input('b', 'o', marked), outcome);
    if (decision.kind !== 'conflict') throw new Error('expected a conflict decision');
    expect(decision.kind).toBe('conflict');
    expect('newContent' in decision).toBe(false);
  });

  test('a refused outcome becomes a surfaced quarantine status', () => {
    expect(decideApply(input('b', 'o', 't'), { kind: 'refused', reason: 'too-large' })).toEqual({
      kind: 'quarantine',
      status: { reason: 'too-large' },
    });
  });

  test('a noop stands the local side with no record', () => {
    expect(decideApply(input('b', 'o', 't'), { kind: 'noop' })).toEqual({ kind: 'noop' });
  });
});

describe('a merged result is normalized rather than byte-faithful', () => {
  test('the observed normalization is documented, and the tripwire still applies it', () => {
    const base = 'alpha\n\nbeta';
    const ours = 'alpha\n\nbeta\n\n    indented gamma';
    const theirs = 'alpha EDITED\n\nbeta';

    const outcome = reconcile(input(base, ours, theirs));

    expect(outcome.kind).toBe('merged');
    if (outcome.kind !== 'merged') return;
    expect(outcome.newContent).toContain('indented gamma');
    expect(outcome.newContent).not.toContain('    indented gamma');
    expect(outcome.newContent).toContain('alpha EDITED\n\nbeta');
    expect(outcome.newContent.endsWith('\n')).toBe(true);
    expect(decideApply(input(base, ours, theirs), outcome).kind).toBe('apply');
  });
});

describe('a decision persists as a durable record in custody', () => {
  const KEY: DocKey = { workspaceId: 'ws-1', docId: 'doc-1' };
  let dir: string;
  let store: CustodyStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ok-daemon-apply-'));
    store = CustodyStore.open(join(dir, 'custody.db'));
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test('a conflict decision records base, ours and theirs with no conflicted-copy file', () => {
    const base = 'shared';
    const ours = 'shared\n\nlocal only line';
    const theirs = 'shared\n\nremote line';
    const lossy: ReconcileOutcome = {
      kind: 'merged',
      newContent: 'shared\n\nremote line',
      mergedBlocks: 2,
    };

    const decision = decideApply(input(base, ours, theirs), lossy);
    if (decision.kind !== 'conflict') throw new Error('expected a conflict decision');
    store.recordConflict(KEY, decision.record);

    expect(store.readConflicts(KEY)).toEqual([
      { reason: 'dropped-local-line', base, ours, theirs, createdSeq: null },
    ]);
    expect(readdirSync(dir).every((name) => name.startsWith('custody.db'))).toBe(true);
  });

  test('a quarantine decision records a surfaced status that survives reopen', () => {
    const decision = decideApply(input('b', 'o', 't'), { kind: 'refused', reason: 'too-large' });
    if (decision.kind !== 'quarantine') throw new Error('expected a quarantine decision');
    store.recordQuarantine(KEY, decision.status);
    store.close();

    const reopened = CustodyStore.open(join(dir, 'custody.db'));
    try {
      expect(reopened.readQuarantine(KEY)).toEqual({ reason: 'too-large' });
    } finally {
      store = reopened;
    }
  });
});

describe('the outcome contract stays exhaustive', () => {
  test('every ApplyDecision kind is reachable', () => {
    const kinds = new Set<ApplyDecision['kind']>([
      decideApply(input('b', 'o', 't'), { kind: 'noop' }).kind,
      decideApply(input('b', 'b', 'next'), { kind: 'clean', newContent: 'next' }).kind,
      decideApply(input('b', 'o', 't'), { kind: 'refused', reason: 'too-large' }).kind,
      decideApply(input('b', 'o', 't'), {
        kind: 'conflicts',
        newContent: 'o',
        conflicts: [],
      }).kind,
    ]);
    expect(kinds).toEqual(new Set(['noop', 'apply', 'quarantine', 'conflict']));
  });
});

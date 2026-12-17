import {
  AGENT_WRITE_NEXT_STEP_MEANINGS,
  AGENT_WRITE_OUTCOME_MEANINGS,
} from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import type { AgentWriteIntake, AgentWriteSettle, AgentWriteTakeIn } from './agent-write-disk.ts';
import {
  holdOfHostWrite,
  outcomeOfHostWrite,
  outcomeOfSavedWrite,
  REFUSAL_OUTCOMES,
  SKILL_FILE_HOLD_OUTCOMES,
} from './agent-write-outcome.ts';
import { hostWriteHoldDetail } from './held-save-detail.ts';
import type { HeldSaveReason } from './held-save-reason.ts';

const steps = (fields: { outcome: string; saved: boolean; nextStep: string }) =>
  `${fields.outcome}/${fields.saved ? 'saved' : 'unsaved'}/${fields.nextStep}`;

describe('the outcome of each refusal', () => {
  test('a mistake in the request is retried once corrected, and only the unchangeable ones say none', () => {
    expect(
      Object.fromEntries(Object.entries(REFUSAL_OUTCOMES).map(([type, f]) => [type, steps(f)])),
    ).toEqual({
      'urn:openknowledge:error:concurrent-overwrite-refused': 'refused/unsaved/retry',
      'urn:openknowledge:error:too-many-agent-sessions': 'refused/unsaved/retry',
      'urn:openknowledge:error:brain-busy': 'refused/unsaved/retry',
      'urn:openknowledge:error:document-not-found': 'refused/unsaved/retry',
      'urn:openknowledge:error:reserved-document-name': 'refused/unsaved/retry',
      'urn:openknowledge:error:frontmatter-malformed': 'refused/unsaved/retry',
      'urn:openknowledge:error:frontmatter-edit-not-supported': 'refused/unsaved/retry',
      'urn:openknowledge:error:invalid-frontmatter-patch': 'refused/unsaved/retry',
      'urn:openknowledge:error:target-not-found': 'refused/unsaved/re-read',
      'urn:openknowledge:error:stale-target': 'refused/unsaved/re-read',
      'urn:openknowledge:error:document-removed': 'refused/unsaved/re-read',
      'urn:openknowledge:error:document-in-conflict': 'refused/unsaved/none',
      'urn:openknowledge:error:brain-open-failed': 'refused/unsaved/none',
    });
  });
});

describe('a saved write', () => {
  test('reads both-kept over merged-first over applied', () => {
    expect(steps(outcomeOfSavedWrite(undefined, null))).toBe('applied/saved/none');
    expect(steps(outcomeOfSavedWrite({ reconciled: true, mergeOutcome: 'kept-live' }, null))).toBe(
      'merged-first/saved/re-read',
    );
    expect(
      steps(outcomeOfSavedWrite({ reconciled: true, mergeOutcome: 'clean' }, 'both-kept')),
    ).toBe('both-kept/saved/re-read');
  });
});

describe('an agent write on a host that saves to the file itself', () => {
  const takenIn = (mergeOutcome: AgentWriteTakeIn['mergeOutcome']): AgentWriteTakeIn => ({
    kind: 'taken-in',
    mergeOutcome,
    baseBytes: 10,
    diskBytes: 12,
  });
  const saved: AgentWriteSettle = { saved: true };

  test.each<[string, AgentWriteIntake | undefined, AgentWriteSettle, string]>([
    ['no outside change and a saved file', { kind: 'none' }, saved, 'applied/saved/none'],
    ['no intake before the write', undefined, saved, 'applied/saved/none'],
    ['an intake that ran out of time', { kind: 'deferred' }, saved, 'applied/saved/none'],
    [
      'an outside change merged cleanly first',
      takenIn('clean'),
      saved,
      'merged-first/saved/re-read',
    ],
    ['an outside change merged with ours', takenIn('merged'), saved, 'merged-first/saved/re-read'],
    [
      'an outside change kept as the version here',
      takenIn('kept-live'),
      saved,
      'merged-first/saved/re-read',
    ],
    ['both versions of one block kept', takenIn('both-kept'), saved, 'both-kept/saved/re-read'],
    [
      'both versions kept when the save took in a later outside change',
      { kind: 'none' },
      { saved: true, atSave: takenIn('both-kept') },
      'both-kept/saved/re-read',
    ],
    [
      'a later outside change merged at the save',
      { kind: 'none' },
      { saved: true, atSave: takenIn('merged') },
      'merged-first/saved/re-read',
    ],
    [
      'a held save',
      takenIn('both-kept'),
      { saved: false, reason: 'held' },
      'projection-held/unsaved/re-read',
    ],
    [
      'a save still in conflict, which only a person can end, as the Node server answers its conflict hold',
      { kind: 'none' },
      { saved: false, reason: 'conflict' },
      'refused/unsaved/none',
    ],
    [
      'a save still in conflict because the file is not UTF-8 text',
      { kind: 'none' },
      { saved: false, reason: 'conflict', intakeRefusal: 'invalid-utf8' },
      'refused/unsaved/none',
    ],
    [
      'a save held by a link to its file, which only a person can remove',
      { kind: 'none' },
      {
        saved: false,
        reason: 'path-held',
        hazard: 'hard-link',
        heldPath: 'doc.md',
        heldKind: 'file',
        cause: 'doc.md has more than one hard link; removing the extra links releases the page',
      },
      'refused/unsaved/none',
    ],
    [
      'a save whose file write failed, which a later pass tries again',
      { kind: 'none' },
      {
        saved: false,
        reason: 'write-error',
        heldPath: 'doc.md',
        heldKind: 'file',
        cause:
          'OpenKnowledge could not write doc.md (EBUSY: resource busy or locked) and tries again on every pass',
      },
      'projection-held/unsaved/re-read',
    ],
    [
      'a save fenced by a Git operation',
      { kind: 'none' },
      { saved: false, reason: 'fenced' },
      'projection-held/unsaved/re-read',
    ],
    [
      'a save past its time',
      { kind: 'none' },
      { saved: false, reason: 'late' },
      'projection-held/unsaved/re-read',
    ],
    [
      'a save held while folder sync is paused on another branch',
      { kind: 'none' },
      {
        saved: false,
        reason: 'branch-paused',
        pause: { kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'feature' },
      },
      'projection-held/unsaved/none',
    ],
  ])('%s', (_name, before, settle, expected) => {
    expect(steps(outcomeOfHostWrite(before, settle, false))).toBe(expected);
  });

  test('a write whose text diverged from the request still says to re-read', () => {
    expect(steps(outcomeOfHostWrite({ kind: 'none' }, saved, true))).toBe('applied/saved/re-read');
  });

  test.each<[string, AgentWriteSettle, HeldSaveReason]>([
    [
      'a file that is not UTF-8 text',
      { saved: false, reason: 'conflict', intakeRefusal: 'invalid-utf8' },
      'pending-not-utf8',
    ],
    ['no intake refusal', { saved: false, reason: 'conflict' }, 'pending-conflict'],
  ])(
    'a save in conflict over %s names its hold and is refused with nothing for the agent to send',
    (_name, settle, reason) => {
      expect(holdOfHostWrite(settle)?.reason).toBe(reason);
      expect(steps(outcomeOfHostWrite({ kind: 'none' }, settle, false))).toBe(
        'refused/unsaved/none',
      );
    },
  );

  test.each<[string, Extract<AgentWriteSettle, { reason: 'write-error' }>['heldKind']]>([
    ['file', 'file'],
    ['folder', 'folder'],
  ])(
    'a save whose %s write failed names the write error as its hold, with the error as its cause, and says the edit waits in the document for the next try',
    (_name, heldKind) => {
      const cause = 'OpenKnowledge could not write doc.md (EBUSY: resource busy or locked)';
      const settle: AgentWriteSettle = {
        saved: false,
        reason: 'write-error',
        heldPath: 'doc.md',
        heldKind,
        cause,
      };
      expect(holdOfHostWrite(settle)).toEqual({ reason: 'pending-write-error', cause, heldKind });
      expect(hostWriteHoldDetail(settle, 'write')).toBe(
        `${cause}. The edit is kept in the document. OpenKnowledge saves it to the file once that error clears. If later writes come back with the same error, tell the user which ${heldKind} it is and the error. Do not repeat this write: re-read the document before editing it further.`,
      );
    },
  );

  test.each<[string, AgentWriteSettle]>([
    ['a held save', { saved: false, reason: 'held' }],
    ['a saved write', saved],
  ])('%s names no hold', (_name, settle) => {
    expect(holdOfHostWrite(settle)).toBeUndefined();
  });
});

describe('the meanings a tool gives for each outcome and next step', () => {
  const PAUSE = { kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'feature' };
  const sent = [
    ...Object.values(REFUSAL_OUTCOMES),
    ...Object.values(SKILL_FILE_HOLD_OUTCOMES),
    outcomeOfSavedWrite(undefined, null),
    outcomeOfSavedWrite(undefined, null, true),
    outcomeOfSavedWrite({ reconciled: true }, null),
    outcomeOfSavedWrite(undefined, 'both-kept'),
    ...(
      [
        { saved: false, reason: 'held' },
        { saved: false, reason: 'branch-paused', pause: PAUSE },
        { saved: false, reason: 'conflict' },
        {
          saved: false,
          reason: 'write-error',
          heldPath: 'notes.md',
          heldKind: 'file',
          cause: 'EBUSY',
        },
      ] satisfies AgentWriteSettle[]
    ).map((settle) => outcomeOfHostWrite(undefined, settle, false)),
  ];
  const pairs = [...new Set(sent.map(({ outcome, nextStep }) => `${outcome}/${nextStep}`))].sort();

  test('the server pairs projection-held with both re-read and none', () => {
    expect(pairs).toEqual([
      'applied/none',
      'applied/re-read',
      'both-kept/re-read',
      'merged-first/re-read',
      'projection-held/none',
      'projection-held/re-read',
      'refused/none',
      'refused/re-read',
      'refused/retry',
    ]);
  });

  test('the meaning of none says what to do for every outcome it is sent with', () => {
    expect(AGENT_WRITE_NEXT_STEP_MEANINGS.none).toBe(
      'nothing more to send for this write: with applied, carry on; with refused, nothing the agent sends changes it, so tell the user what the detail says; with projection-held, OpenKnowledge saves it once the hold the detail names ends, and the file does not show the edit until then, so tell the user what the detail says and do not read the file to check the edit',
    );
    for (const pair of pairs.filter((p) => p.endsWith('/none'))) {
      expect(AGENT_WRITE_NEXT_STEP_MEANINGS.none, pair).toContain(`with ${pair.split('/')[0]},`);
    }
  });

  test('projection-held leaves re-reading to its next step, since a paused folder sends none', () => {
    expect(AGENT_WRITE_OUTCOME_MEANINGS['projection-held']).toBe(
      'the write is in the document but not yet in its file, and OpenKnowledge saves it on its own (a held local save, a held cloud projection, or a save waiting for folder sync to resume); never retry it; follow nextStep: with re-read, re-read before the next edit',
    );
  });

  test('applied and refused keep the meanings their next steps rely on', () => {
    expect(AGENT_WRITE_OUTCOME_MEANINGS.applied).toBe(
      'the write landed and is saved to the file; carry on, or re-read first when nextStep says re-read (the stored text differs from what was sent)',
    );
    expect(AGENT_WRITE_OUTCOME_MEANINGS.refused).toBe(
      'not saved; OpenKnowledge saves it only after someone acts: the agent, as nextStep says, or the user; follow nextStep',
    );
  });
});

import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import { SKILL_UNSERVABLE_REASONS } from '../../skills-catalog/served-skill.ts';
import {
  interpretSkillMoveFailure,
  isSkillMoveRetainedDestinationCode,
  isSkillMoveStateCode,
  isSkillRetentionLedgerCode,
  isSkillSourceStateCode,
  normalizeApiWarnings,
  SearchSuccessSchema,
  SKILL_MOVE_RETAINED_DESTINATION,
  SKILL_MOVE_STATE_CODES,
  SKILL_RETENTION_LEDGER_CODES,
  SKILL_SOURCE_STATE_CODES,
  SkillsListEntrySchema,
} from './tags-search.ts';

describe('API warning compatibility', () => {
  test('absent warnings remain compatible with older servers', () => {
    expect(normalizeApiWarnings(undefined)).toEqual([]);
    expect(normalizeApiWarnings([])).toEqual([]);
  });

  test.each([null, 'warning', { warning: 'recovery copy deleted' }, [null]])(
    'malformed present warnings remain visibly unverified: %j',
    (value) => {
      expect(normalizeApiWarnings(value).join(' ')).toContain('treat this result as unverified');
    },
  );

  test('unreadable entries do not erase readable warnings', () => {
    const warnings = normalizeApiWarnings(['A recovery copy was deleted.', null]);
    expect(warnings[0]).toBe('A recovery copy was deleted.');
    expect(warnings[1]).toContain('treat this result as unverified');
    expect(normalizeApiWarnings(['A recovery copy was deleted.'])).toEqual([warnings[0]]);
  });

  test('shared warning entries read as their sentences, whatever their code', () => {
    expect(
      normalizeApiWarnings([
        { code: 'skill_import_record_not_moved', detail: 'The lock entry stayed behind.' },
        { code: 'skill_code_from_a_newer_server', detail: 'Something new happened.' },
      ]),
    ).toEqual(['The lock entry stayed behind.', 'Something new happened.']);
  });
});

describe('move failure compatibility', () => {
  test.each([
    {},
    { moveState: 'nothing_written' },
    { moveState: 'nothing_written', retentionLedger: 'unreadable' },
    { moveState: 'destination_retained', sourceState: 'intact' },
    { moveState: 'destination_retained_blocking', sourceState: 'lossy' },
    { moveState: 'destination_removed' },
  ])('preserves coherent outcomes: %j', (body) => {
    expect(interpretSkillMoveFailure(body)).toEqual({ kind: 'coherent', ...body });
  });

  test.each([
    { moveState: 'future-outcome' },
    { sourceState: 'intact' },
    { retentionLedger: 'future-reason' },
    { moveState: 'destination_retained' },
    { moveState: 'destination_retained', sourceState: 'future-state' },
    { moveState: 'destination_removed', sourceState: 'intact' },
    { moveState: 'destination_retained', sourceState: 'intact', retentionLedger: 'unreadable' },
    { moveState: 'destination_retained', sourceState: 'intact', retentionLedger: 'future-reason' },
    { moveState: 'destination-retained_blocking', sourceState: 'intact' },
    { moveState: 'nothing_written', retentionLedger: 'occupant-unverifiable_' },
  ])('does not treat incomplete or contradictory peer data as coherent: %j', (body) => {
    expect(interpretSkillMoveFailure(body).kind).toBe('unverified');
  });

  test.each([
    [{ moveState: 'nothing-written' }, { moveState: 'nothing_written' }],
    [
      { moveState: 'nothing-written', retentionLedger: 'occupant-unverifiable' },
      { moveState: 'nothing_written', retentionLedger: 'occupant_unverifiable' },
    ],
    [
      { moveState: 'destination-retained-blocking', sourceState: 'lossy' },
      { moveState: 'destination_retained_blocking', sourceState: 'lossy' },
    ],
    [{ moveState: 'partially-applied' }, { moveState: 'partially_applied' }],
  ])('reads an earlier server spelling as the published code: %j', (body, published) => {
    expect(interpretSkillMoveFailure(body)).toEqual({ kind: 'coherent', ...published });
  });
});

describe('skill move-state, source-state and retention-ledger code guards', () => {
  test('the move-state enum carries exactly the seven documented codes', () => {
    expect([...SKILL_MOVE_STATE_CODES]).toEqual([
      'nothing_written',
      'destination_removed',
      'destination_stray',
      'destination_retained',
      'destination_retained_blocking',
      'destination_unreadable',
      'partially_applied',
    ]);
    for (const code of SKILL_MOVE_STATE_CODES) {
      expect(isSkillMoveStateCode(code)).toBe(true);
    }
  });

  test('the source-state enum carries exactly the three documented codes', () => {
    expect([...SKILL_SOURCE_STATE_CODES]).toEqual(['intact', 'lossy', 'unknown']);
    for (const code of SKILL_SOURCE_STATE_CODES) {
      expect(isSkillSourceStateCode(code)).toBe(true);
    }
  });

  test('the retention-ledger enum carries exactly the two documented codes', () => {
    expect([...SKILL_RETENTION_LEDGER_CODES]).toEqual(['unreadable', 'occupant_unverifiable']);
    for (const code of SKILL_RETENTION_LEDGER_CODES) {
      expect(isSkillRetentionLedgerCode(code)).toBe(true);
    }
  });

  test('every move-state code answers the retained-destination question explicitly', () => {
    expect(Object.keys(SKILL_MOVE_RETAINED_DESTINATION).sort()).toEqual(
      [...SKILL_MOVE_STATE_CODES].sort(),
    );
    expect(
      [...SKILL_MOVE_STATE_CODES].filter((code) => isSkillMoveRetainedDestinationCode(code)),
    ).toEqual(['destination_retained', 'destination_retained_blocking']);
  });

  test('all three guards reject near-miss spellings and non-string values', () => {
    const rejected: unknown[] = [
      '',
      ' ',
      'INTACT',
      'Intact',
      'destination-retained',
      'destination_retained ',
      'destination_retained_blocked',
      'partially applied',
      'UNREADABLE',
      'occupant-unverifiable',
      'occupant_unverifiable ',
      null,
      undefined,
      0,
      true,
      ['intact'],
      { code: 'intact' },
    ];
    for (const value of rejected) {
      expect(isSkillMoveStateCode(value)).toBe(false);
      expect(isSkillSourceStateCode(value)).toBe(false);
      expect(isSkillRetentionLedgerCode(value)).toBe(false);
    }
  });

  test('the three enums share no member, so a code identifies which field it came from', () => {
    const all = [
      ...SKILL_MOVE_STATE_CODES,
      ...SKILL_SOURCE_STATE_CODES,
      ...SKILL_RETENTION_LEDGER_CODES,
    ];
    expect(new Set(all).size).toBe(all.length);
  });
});

describe('SkillsListEntrySchema.unservableReason', () => {
  const entry = {
    name: 'pdf',
    scope: 'project',
    path: '.claude/skills/pdf',
    installed: true,
    hosts: [],
  };

  test('an entry without a reason still parses, so local servers need not send one', () => {
    expect(SkillsListEntrySchema.safeParse(entry).success).toBe(true);
  });

  test.each(SKILL_UNSERVABLE_REASONS)('accepts the servability reason %s', (reason) => {
    expect(
      SkillsListEntrySchema.parse({ ...entry, unservableReason: reason }).unservableReason,
    ).toBe(reason);
  });

  test('rejects a reason outside the servability classifier', () => {
    expect(
      SkillsListEntrySchema.safeParse({ ...entry, unservableReason: 'too-weird' }).success,
    ).toBe(false);
  });

  test('the entry stays strict for every other unknown key', () => {
    expect(SkillsListEntrySchema.safeParse({ ...entry, addedLater: 1 }).success).toBe(false);
  });
});

describe('SearchSuccessSchema under zod/compile', () => {
  test('compiles as a whole schema in strict mode', () => {
    expect(() => z.compile(SearchSuccessSchema, { strict: true })).not.toThrow();
  });
});

import { describe, expect, it } from 'vitest';
import {
  DocNoticeRecordSchema,
  DocNoticeWireSchema,
  docNoticeFromRecord,
  docNoticeFromStoredSpelling,
  docNoticeInCurrentSpelling,
  storedDocNoticeHoldCause,
  storedDocNoticeKind,
  storedDocNoticeSpelling,
} from './doc-notices.ts';

describe('DocNoticeStoredSchema', () => {
  it('refuses a stored notice whose cause is not a declared one', () => {
    const stored = {
      id: '7',
      documentPath: 'notes',
      file: 'notes.md',
      firstAt: '2026-12-05T10:00:00.000Z',
      lastAt: '2026-12-05T10:00:00.000Z',
      events: 1,
      kind: 'save_held',
    };
    expect(DocNoticeRecordSchema.safeParse({ ...stored, cause: 'keeps_changing' }).success).toBe(
      true,
    );
    expect(DocNoticeRecordSchema.safeParse({ ...stored, cause: 'disk-quota' }).success).toBe(false);
  });

  it('refuses a stored backup notice whose side or reason is not a declared one', () => {
    const stored = {
      id: '8',
      documentPath: 'notes',
      file: 'notes.md',
      firstAt: '2026-12-05T10:00:00.000Z',
      lastAt: '2026-12-05T10:00:00.000Z',
      events: 1,
      kind: 'moved_to_backup',
      side: 'theirs',
      reason: 'check_failed',
      backup: '~/.openknowledge/edit-backups/discarded/notes.md/2026-12-05.md',
    };
    expect(DocNoticeRecordSchema.safeParse(stored).success).toBe(true);
    expect(DocNoticeRecordSchema.safeParse({ ...stored, side: 'both' }).success).toBe(false);
    expect(DocNoticeRecordSchema.safeParse({ ...stored, reason: 'merge-timeout' }).success).toBe(
      false,
    );
  });
});

describe('docNoticeFromStored', () => {
  it('answers a stored notice’s first event time as its createdAt and keeps every other field', () => {
    const stored = DocNoticeRecordSchema.parse({
      id: '9',
      documentPath: 'notes',
      file: 'notes.md',
      firstAt: '2026-12-01T08:00:00.000Z',
      lastAt: '2026-12-05T10:00:00.000Z',
      events: 3,
      kind: 'both_kept',
      kept: { duplicated: 1, restoredDeletedHere: 0, restoredDeletedOutside: 2 },
    });

    expect(docNoticeFromRecord(stored)).toEqual({
      id: '9',
      path: 'notes',
      file: 'notes.md',
      createdAt: '2026-12-01T08:00:00.000Z',
      lastAt: '2026-12-05T10:00:00.000Z',
      events: 3,
      kind: 'both_kept',
      kept: { duplicated: 1, restoredDeletedHere: 0, restoredDeletedOutside: 2 },
    });
  });
});

describe('docNoticeInCurrentSpelling', () => {
  const common = {
    id: '10',
    path: 'notes',
    file: 'notes.md',
    createdAt: '2026-12-01T08:00:00.000Z',
    lastAt: '2026-12-05T10:00:00.000Z',
    events: 1,
  };

  it.each([
    ['check-failed', 'check_failed'],
    ['too-large', 'too_large'],
    ['conflict-markers', 'conflict_markers'],
    ['no-base', 'no_base'],
    ['no-merge-engine', 'no_merge_engine'],
    ['outside-settings-applied', 'outside_settings_applied'],
    ['outside-settings-invalid', 'outside_settings_invalid'],
  ])('reads a backup notice an earlier release sent with reason %s as %s', (earlier, current) => {
    const sent = {
      ...common,
      kind: 'moved-to-backup',
      side: 'theirs',
      reason: earlier,
      backup: '~/backups/notes.md',
    };

    expect(DocNoticeWireSchema.parse(docNoticeInCurrentSpelling(sent))).toEqual({
      ...sent,
      kind: 'moved_to_backup',
      reason: current,
    });
  });

  it.each([
    ['no-history-or-backup', 'no_history_or_backup'],
    ['keeps-changing', 'keeps_changing'],
    ['not-utf8', 'not_utf8'],
    ['unreadable', 'unreadable'],
  ])('reads a held save an earlier release sent with cause %s as %s', (earlier, current) => {
    const sent = { ...common, kind: 'save-held', cause: earlier };

    expect(DocNoticeWireSchema.parse(docNoticeInCurrentSpelling(sent))).toEqual({
      ...sent,
      kind: 'save_held',
      cause: current,
    });
  });

  it('reads a both-kept notice an earlier release sent', () => {
    const kept = { duplicated: 1, restoredDeletedHere: 0, restoredDeletedOutside: 0 };
    const sent = { ...common, kind: 'both-kept', kept };

    expect(DocNoticeWireSchema.parse(docNoticeInCurrentSpelling(sent))).toEqual({
      ...sent,
      kind: 'both_kept',
    });
  });

  it('respells only the kind, reason and cause, leaving names that look like values as they are', () => {
    const sent = {
      ...common,
      id: 'save-held',
      path: 'too-large',
      file: 'not-utf8.md',
      kind: 'moved-to-backup',
      side: 'theirs',
      reason: 'no-base',
      backup: 'keeps-changing',
      cause: 'not-utf8',
    };

    expect(docNoticeInCurrentSpelling(sent)).toEqual({
      ...sent,
      kind: 'moved_to_backup',
      reason: 'no_base',
    });
  });

  it('returns a notice already in the current spelling, or one it does not recognize, unchanged', () => {
    const current = { ...common, kind: 'save_held', cause: 'keeps_changing' };
    const unknown = { ...common, kind: 'moved-elsewhere', reason: 'too-large' };

    expect(docNoticeInCurrentSpelling(current)).toBe(current);
    expect(docNoticeInCurrentSpelling(unknown)).toBe(unknown);
    expect(docNoticeInCurrentSpelling(undefined)).toBeUndefined();
  });
});

describe('stored document notice spelling', () => {
  const stored = {
    id: '11',
    documentPath: 'notes',
    file: 'notes.md',
    firstAt: '2026-12-01T08:00:00.000Z',
    lastAt: '2026-12-05T10:00:00.000Z',
    events: 2,
  };

  it.each([
    ['check_failed', 'check-failed'],
    ['too_large', 'too-large'],
    ['conflict_markers', 'conflict-markers'],
    ['no_base', 'no-base'],
    ['no_merge_engine', 'no-merge-engine'],
    ['outside_settings_applied', 'outside-settings-applied'],
    ['outside_settings_invalid', 'outside-settings-invalid'],
  ] as const)(
    'stores a backup notice with reason %s as %s, the spelling earlier releases wrote',
    (reason, written) => {
      expect(storedDocNoticeSpelling({ kind: 'moved_to_backup', reason })).toEqual({
        kind: 'moved-to-backup',
        reason: written,
      });
    },
  );

  it.each([
    ['no_history_or_backup', 'no-history-or-backup'],
    ['keeps_changing', 'keeps-changing'],
    ['not_utf8', 'not-utf8'],
    ['unreadable', 'unreadable'],
  ] as const)('stores a held save with cause %s as %s', (cause, written) => {
    expect(storedDocNoticeSpelling({ kind: 'save_held', cause })).toEqual({
      kind: 'save-held',
      cause: written,
    });
  });

  it('stores a both-kept notice and selects backup notices by the kind earlier releases wrote', () => {
    expect(storedDocNoticeSpelling({ kind: 'both_kept' })).toEqual({ kind: 'both-kept' });
    expect(storedDocNoticeKind('moved_to_backup')).toBe('moved-to-backup');
    expect(storedDocNoticeHoldCause('not_utf8')).toBe('not-utf8');
  });

  it('reads a stored notice, from this release or an earlier one, as a record in the published spelling', () => {
    const row = {
      ...stored,
      kind: 'moved-to-backup',
      side: 'ours',
      reason: 'conflict-markers',
      backup: '~/backups/notes.md',
    };

    expect(DocNoticeRecordSchema.safeParse(row).success).toBe(false);
    expect(DocNoticeRecordSchema.parse(docNoticeFromStoredSpelling(row))).toEqual({
      ...row,
      kind: 'moved_to_backup',
      reason: 'conflict_markers',
    });
  });

  it('reads back every notice it stores unchanged', () => {
    const kept = { duplicated: 1, restoredDeletedHere: 0, restoredDeletedOutside: 0 };
    const notices = [
      { ...stored, kind: 'both_kept', kept },
      {
        ...stored,
        kind: 'moved_to_backup',
        side: 'theirs',
        reason: 'outside_settings_applied',
        backup: '~/backups/notes.md',
      },
      { ...stored, kind: 'save_held', cause: 'keeps_changing' },
    ] as const;

    for (const notice of notices) {
      const written = JSON.parse(JSON.stringify({ ...notice, ...storedDocNoticeSpelling(notice) }));
      expect(DocNoticeRecordSchema.parse(docNoticeFromStoredSpelling(written))).toEqual(notice);
    }
  });
});

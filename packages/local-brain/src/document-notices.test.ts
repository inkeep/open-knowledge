import { expect, test } from 'vitest';
import { keptVersionNoticeOf } from './document-notices.ts';

const stored = {
  docName: 'note.md',
  file: 'note.md',
  firstAt: '2026-12-01T08:00:00.000Z',
  lastAt: '2026-12-02T08:00:00.000Z',
  events: 2,
};

const { docName: documentPath, ...fields } = stored;

test('a kept-version notice an earlier release stored reads in the current spelling', () => {
  const kept = { duplicated: 1, restoredDeletedHere: 0, restoredDeletedOutside: 1 };

  expect(
    keptVersionNoticeOf({ id: 4, detail: JSON.stringify({ ...stored, kind: 'both-kept', kept }) }),
  ).toEqual({ ...fields, documentPath, id: '4', kind: 'both_kept', kept });
});

test('a backup notice an earlier release stored reads in the current spelling', () => {
  const backup = { side: 'ours', backup: '~/backups/note.md' };

  expect(
    keptVersionNoticeOf({
      id: 5,
      detail: JSON.stringify({
        ...stored,
        ...backup,
        kind: 'moved-to-backup',
        reason: 'too-large',
      }),
    }),
  ).toEqual({
    ...fields,
    documentPath,
    ...backup,
    id: '5',
    kind: 'moved_to_backup',
    reason: 'too_large',
  });
});

test.each(['save-held', 'save_held'])(
  'a held save stored as %s is not a kept-version notice',
  (kind) => {
    expect(
      keptVersionNoticeOf({
        id: 6,
        detail: JSON.stringify({ ...stored, kind, cause: 'keeps-changing' }),
      }),
    ).toBeUndefined();
  },
);

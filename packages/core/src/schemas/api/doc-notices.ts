import { z } from 'zod';
import { ListTotalCountSchema } from '../../public-api/list-count.ts';
import { responseEnum } from '../../public-api/response-enum.ts';
import { responseUnion } from '../../public-api/response-union.ts';
import { NextCursorSchema } from '../../public-api/schemas.ts';
import { timestampSchema } from '../../public-api/timestamps.ts';

const DOC_NOTICE_SIDES = ['ours', 'theirs'] as const;
const DOC_NOTICE_BACKUP_REASONS = [
  'check_failed',
  'too_large',
  'conflict_markers',
  'no_base',
  'no_merge_engine',
  'outside_settings_applied',
  'outside_settings_invalid',
] as const;
export const DOC_NOTICE_HOLD_CAUSES = [
  'no_history_or_backup',
  'keeps_changing',
  'not_utf8',
  'unreadable',
] as const;

type DocNoticeBackupReason = (typeof DOC_NOTICE_BACKUP_REASONS)[number];
export type DocNoticeHoldCause = (typeof DOC_NOTICE_HOLD_CAUSES)[number];

type DocNoticeKind = 'both_kept' | 'moved_to_backup' | 'save_held';

const STORED_DOC_NOTICE_KINDS = {
  both_kept: 'both-kept',
  moved_to_backup: 'moved-to-backup',
  save_held: 'save-held',
} as const satisfies Record<DocNoticeKind, string>;

const STORED_DOC_NOTICE_BACKUP_REASONS = {
  check_failed: 'check-failed',
  too_large: 'too-large',
  conflict_markers: 'conflict-markers',
  no_base: 'no-base',
  no_merge_engine: 'no-merge-engine',
  outside_settings_applied: 'outside-settings-applied',
  outside_settings_invalid: 'outside-settings-invalid',
} as const satisfies Record<DocNoticeBackupReason, string>;

const STORED_DOC_NOTICE_HOLD_CAUSES = {
  no_history_or_backup: 'no-history-or-backup',
  keeps_changing: 'keeps-changing',
  not_utf8: 'not-utf8',
  unreadable: 'unreadable',
} as const satisfies Record<DocNoticeHoldCause, string>;

export type StoredDocNoticeSpelling =
  | { readonly kind: (typeof STORED_DOC_NOTICE_KINDS)['both_kept'] }
  | {
      readonly kind: (typeof STORED_DOC_NOTICE_KINDS)['moved_to_backup'];
      readonly reason: (typeof STORED_DOC_NOTICE_BACKUP_REASONS)[DocNoticeBackupReason];
    }
  | {
      readonly kind: (typeof STORED_DOC_NOTICE_KINDS)['save_held'];
      readonly cause: (typeof STORED_DOC_NOTICE_HOLD_CAUSES)[DocNoticeHoldCause];
    };

type DocNoticeSpelled =
  | { readonly kind: 'both_kept' }
  | { readonly kind: 'moved_to_backup'; readonly reason: DocNoticeBackupReason }
  | { readonly kind: 'save_held'; readonly cause: DocNoticeHoldCause };

export function storedDocNoticeSpelling(notice: DocNoticeSpelled): StoredDocNoticeSpelling {
  switch (notice.kind) {
    case 'both_kept':
      return { kind: STORED_DOC_NOTICE_KINDS.both_kept };
    case 'moved_to_backup':
      return {
        kind: STORED_DOC_NOTICE_KINDS.moved_to_backup,
        reason: STORED_DOC_NOTICE_BACKUP_REASONS[notice.reason],
      };
    case 'save_held':
      return {
        kind: STORED_DOC_NOTICE_KINDS.save_held,
        cause: STORED_DOC_NOTICE_HOLD_CAUSES[notice.cause],
      };
  }
}

export function storedDocNoticeKind<K extends DocNoticeKind>(
  kind: K,
): (typeof STORED_DOC_NOTICE_KINDS)[K] {
  return STORED_DOC_NOTICE_KINDS[kind];
}

export function storedDocNoticeHoldCause<C extends DocNoticeHoldCause>(
  cause: C,
): (typeof STORED_DOC_NOTICE_HOLD_CAUSES)[C] {
  return STORED_DOC_NOTICE_HOLD_CAUSES[cause];
}

const EARLIER_DOC_NOTICE_KINDS: Readonly<Record<string, DocNoticeKind>> = {
  'both-kept': 'both_kept',
  'moved-to-backup': 'moved_to_backup',
  'save-held': 'save_held',
};

const EARLIER_DOC_NOTICE_BACKUP_REASONS: Readonly<Record<string, DocNoticeBackupReason>> = {
  'check-failed': 'check_failed',
  'too-large': 'too_large',
  'conflict-markers': 'conflict_markers',
  'no-base': 'no_base',
  'no-merge-engine': 'no_merge_engine',
  'outside-settings-applied': 'outside_settings_applied',
  'outside-settings-invalid': 'outside_settings_invalid',
};

const EARLIER_DOC_NOTICE_HOLD_CAUSES: Readonly<Record<string, DocNoticeHoldCause>> = {
  'no-history-or-backup': 'no_history_or_backup',
  'keeps-changing': 'keeps_changing',
  'not-utf8': 'not_utf8',
};

interface DocNoticeSpellingTables {
  readonly kinds: Readonly<Record<string, string>>;
  readonly reasons: Readonly<Record<string, string>>;
  readonly causes: Readonly<Record<string, string>>;
}

function inverted(table: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.entries(table).map(([from, to]) => [to, from]));
}

const FROM_EARLIER_ANSWER: DocNoticeSpellingTables = {
  kinds: EARLIER_DOC_NOTICE_KINDS,
  reasons: EARLIER_DOC_NOTICE_BACKUP_REASONS,
  causes: EARLIER_DOC_NOTICE_HOLD_CAUSES,
};

const FROM_STORAGE: DocNoticeSpellingTables = {
  kinds: inverted(STORED_DOC_NOTICE_KINDS),
  reasons: inverted(STORED_DOC_NOTICE_BACKUP_REASONS),
  causes: inverted(STORED_DOC_NOTICE_HOLD_CAUSES),
};

function inSpelling(value: unknown, table: Readonly<Record<string, string>>): unknown {
  return typeof value === 'string' && Object.hasOwn(table, value) ? table[value] : value;
}

function withSpelledField(
  notice: object,
  key: 'reason' | 'cause',
  table: Readonly<Record<string, string>>,
): Record<string, unknown> {
  if (!Object.hasOwn(notice, key)) return {};
  const value: unknown = Reflect.get(notice, key);
  const spelled = inSpelling(value, table);
  return spelled === value ? {} : { [key]: spelled };
}

function inPublishedSpelling(notice: unknown, tables: DocNoticeSpellingTables): unknown {
  if (typeof notice !== 'object' || notice === null || Array.isArray(notice)) return notice;
  const kind: unknown = Reflect.get(notice, 'kind');
  const published = inSpelling(kind, tables.kinds);
  const respelled = {
    ...(published === kind ? {} : { kind: published }),
    ...(published === 'moved_to_backup' ? withSpelledField(notice, 'reason', tables.reasons) : {}),
    ...(published === 'save_held' ? withSpelledField(notice, 'cause', tables.causes) : {}),
  };
  return Object.keys(respelled).length === 0 ? notice : { ...notice, ...respelled };
}

export function docNoticeInCurrentSpelling(notice: unknown): unknown {
  return inPublishedSpelling(notice, FROM_EARLIER_ANSWER);
}

export function docNoticeFromStoredSpelling(stored: unknown): unknown {
  return inPublishedSpelling(stored, FROM_STORAGE);
}

const DocNoticeKeptBlocksSchema = z.object({
  duplicated: z
    .number()
    .int()
    .nonnegative()
    .meta({ description: 'Blocks for which both versions were kept in the document.' }),
  restoredDeletedHere: z
    .number()
    .int()
    .nonnegative()
    .meta({ description: 'Blocks deleted here but restored from the outside version.' }),
  restoredDeletedOutside: z
    .number()
    .int()
    .nonnegative()
    .meta({ description: 'Blocks deleted outside OpenKnowledge but restored from this version.' }),
});

const recordDocNoticeIdentity = {
  id: z.string().min(1),
  documentPath: z.string().min(1),
  file: z.string().min(1),
};

const DocNoticePathSchema = z.string().min(1).meta({
  description:
    'Full document path such as `notes/plan.mdx` or `config.yaml`. For a managed skill or template, this is its editor key, such as `__extskill__/demo`. Pass this value unchanged when dismissing the notice.',
});

const listedDocNoticeIdentity = {
  id: z.string().min(1).meta({ description: 'Pass this ID with `path` to dismiss the notice.' }),
  path: DocNoticePathSchema,
  file: z.string().min(1).meta({ description: 'Path to display for the affected file.' }),
};

const docNoticeEvents = {
  lastAt: timestampSchema('When the latest event of the notice happened.'),
  events: z
    .number()
    .int()
    .positive()
    .meta({ description: 'Number of changes grouped into this notice.' }),
};

const recordDocNoticeCommon = {
  ...recordDocNoticeIdentity,
  firstAt: timestampSchema('When the first event of the notice happened.'),
  ...docNoticeEvents,
};

const listedDocNoticeCommon = {
  ...listedDocNoticeIdentity,
  createdAt: timestampSchema(
    'When the notice was created, which is when its first event happened. Later events of the same notice keep it.',
  ),
  ...docNoticeEvents,
};

function docNoticeSchema<
  Common extends typeof recordDocNoticeCommon | typeof listedDocNoticeCommon,
  Side extends z.ZodType<string>,
  Reason extends z.ZodType<string>,
  Cause extends z.ZodType<string>,
>(docNoticeCommon: Common, side: Side, reason: Reason, cause: Cause) {
  return z.discriminatedUnion('kind', [
    z
      .object({
        ...docNoticeCommon,
        kind: z.literal('both_kept').meta({
          description:
            'Conflicting edits were kept together, or an edited block was restored after deletion.',
        }),
        kept: DocNoticeKeptBlocksSchema.meta({
          description: 'Counts of blocks duplicated or restored in the document.',
        }),
      })
      .loose(),
    z
      .object({
        ...docNoticeCommon,
        kind: z
          .literal('moved_to_backup')
          .meta({ description: 'One version was saved separately.' }),
        side: side.meta({
          description:
            'The saved copy is the OpenKnowledge version (`ours`) or the outside version (`theirs`).',
        }),
        reason: reason.meta({ description: 'Why the two versions could not be combined.' }),
        backup: z.string().min(1).meta({ description: 'Path to display for the saved copy.' }),
      })
      .loose(),
    z
      .object({
        ...docNoticeCommon,
        kind: z
          .literal('save_held')
          .meta({ description: 'Changes have not been written to the file.' }),
        cause: cause.meta({
          description: 'What prevents OpenKnowledge from saving the document safely.',
        }),
      })
      .loose(),
  ]);
}

export const DocNoticeRecordSchema = docNoticeSchema(
  recordDocNoticeCommon,
  z.enum(DOC_NOTICE_SIDES),
  z.enum(DOC_NOTICE_BACKUP_REASONS),
  z.enum(DOC_NOTICE_HOLD_CAUSES),
);
export type DocNoticeRecord = z.infer<typeof DocNoticeRecordSchema>;

export const DocNoticeWireSchema = docNoticeSchema(
  listedDocNoticeCommon,
  z.enum(DOC_NOTICE_SIDES),
  z.enum(DOC_NOTICE_BACKUP_REASONS),
  z.enum(DOC_NOTICE_HOLD_CAUSES),
);
export type DocNoticeWire = z.infer<typeof DocNoticeWireSchema>;

export function docNoticeFromRecord({
  firstAt,
  documentPath,
  ...notice
}: DocNoticeRecord): DocNoticeWire {
  return { ...notice, path: documentPath, createdAt: firstAt };
}

const [listedBothKept, listedMovedToBackup, listedSaveHeld] = docNoticeSchema(
  listedDocNoticeCommon,
  responseEnum(DOC_NOTICE_SIDES),
  responseEnum(DOC_NOTICE_BACKUP_REASONS),
  responseEnum(DOC_NOTICE_HOLD_CAUSES),
).options;

const DocNoticeListedSchema = responseUnion(
  z.discriminatedUnion('kind', [
    listedBothKept.meta({
      id: 'LocalBothKeptDocNotice',
      description:
        'A notice that conflicting changes left duplicated or restored blocks in the document.',
    }),
    listedMovedToBackup.meta({
      id: 'LocalMovedToBackupDocNotice',
      description: 'A notice that one version of the document was moved to a backup file.',
    }),
    listedSaveHeld.meta({
      id: 'LocalSaveHeldDocNotice',
      description: "A notice that the document's save to its file is held.",
    }),
  ]),
  { id: 'LocalDocNotice' },
);
export type DocNoticeListed = z.infer<typeof DocNoticeListedSchema>;

export const DocNoticesSuccessSchema = z
  .object({
    items: z.array(DocNoticeListedSchema).meta({
      description: 'Notices on this page. Later events do not change the order.',
    }),
    nextCursor: NextCursorSchema,
    totalCount: ListTotalCountSchema,
  })
  .loose();

export const DismissDocNoticeRequestSchema = z
  .object({
    path: DocNoticePathSchema,
    id: z.string().min(1),
  })
  .loose();

export const DismissDocNoticeSuccessSchema = z
  .object({
    dismissed: z.boolean(),
  })
  .loose();

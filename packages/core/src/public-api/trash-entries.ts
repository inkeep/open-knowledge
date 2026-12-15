import * as z from 'zod';
import type { TrashEntry } from '../schemas/api/pages.ts';
import { ListTotalCountSchema } from './list-count.ts';
import { responseUnion, UNKNOWN_KIND } from './response-union.ts';
import { NextCursorSchema } from './schemas.ts';
import { epochMillisToIso, timestampSchema } from './timestamps.ts';

const TRASH_ENTRY_VARIANTS = {
  document: { id: 'DocumentTrashEntry', description: 'A deleted document.' },
  folder: { id: 'FolderTrashEntry', description: 'A deleted folder and its contents.' },
  asset: { id: 'AssetTrashEntry', description: 'A deleted asset.' },
} as const;

export type PublicTrashEntryKind = keyof typeof TRASH_ENTRY_VARIANTS;
export const TRASH_ENTRY_KINDS = Object.keys(TRASH_ENTRY_VARIANTS) as [
  PublicTrashEntryKind,
  ...PublicTrashEntryKind[],
];

const PUBLIC_KIND_OF_STORED: Readonly<Record<TrashEntry['kind'], PublicTrashEntryKind>> = {
  file: 'document',
  folder: 'folder',
  asset: 'asset',
};

const TrashEntryFieldsSchema = z.object({
  id: z.string().min(1).meta({ description: 'Trash entry ID.' }),
  path: z.string().min(1).meta({
    description: "Brain-relative path it was deleted from, with its ancestors' current names.",
  }),
  deletedAt: timestampSchema('When it was deleted.'),
  createdAt: timestampSchema('When the item moved to the trash. Matches `deletedAt`.'),
  expiresAt: timestampSchema('When the trash deletes it for good.'),
  bytes: z.number().int().nonnegative().nullable().meta({
    description:
      'Size in bytes, or `0` for an empty entry. Unknown document sizes make the entry’s size `null`, even for a folder. Once unknown, the size stays unknown in the trash. Asset sizes are always available.',
  }),
  fileCount: z.number().int().nonnegative().meta({
    description:
      'Number of documents and assets in this entry. A single file counts as one. Folders do not count.',
  }),
});

function trashEntryVariant<K extends PublicTrashEntryKind>(kind: K) {
  return TrashEntryFieldsSchema.extend({
    kind: z.literal(kind).meta({ description: `Always \`${kind}\`.` }),
  }).meta(TRASH_ENTRY_VARIANTS[kind]);
}

type TrashEntryVariant = {
  [K in PublicTrashEntryKind]: ReturnType<typeof trashEntryVariant<K>>;
}[PublicTrashEntryKind];

const KnownTrashEntrySchema = z.discriminatedUnion(
  'kind',
  TRASH_ENTRY_KINDS.map(trashEntryVariant) as unknown as [
    TrashEntryVariant,
    ...TrashEntryVariant[],
  ],
);

export const PublicTrashEntrySchema = responseUnion(KnownTrashEntrySchema, {
  id: 'TrashEntry',
  description:
    'A deleted document, folder or asset. You can restore or delete an entry using its `id` even if you don’t recognize its kind.',
});

export const ReadableTrashEntrySchema = z.union([
  KnownTrashEntrySchema,
  z
    .object({ kind: z.literal(UNKNOWN_KIND), raw: TrashEntryFieldsSchema })
    .transform(({ kind, raw }) => ({ ...raw, kind })),
]);

export const PublicTrashListSchema = z.object({
  items: z
    .array(PublicTrashEntrySchema)
    .meta({ description: 'Entries in the trash on this page, the most recently deleted first.' }),
  nextCursor: NextCursorSchema,
  totalCount: ListTotalCountSchema,
  retentionDays: z
    .number()
    .int()
    .positive()
    .meta({ description: 'Days the trash keeps an entry before deleting it for good.' }),
});

export const PublicTrashRestoreSchema = z.object({
  entry: PublicTrashEntrySchema.meta({ description: 'The entry that was restored.' }),
  restoredPath: z.string().min(1).meta({
    description:
      'Final path relative to the brain. It can differ from the original if a name was already taken or a parent folder changed.',
  }),
  filesMissing: z.boolean().meta({
    description: 'True when some of the entry’s files were no longer in the trash.',
  }),
});

export const PublicTrashDeleteSchema = z.object({
  entry: PublicTrashEntrySchema.meta({ description: 'The entry that was deleted for good.' }),
});

export type PublicTrashEntry = z.infer<typeof PublicTrashEntrySchema>;
export type PublicTrashDeleteSuccess = z.infer<typeof PublicTrashDeleteSchema>;
export type PublicTrashListSuccess = z.infer<typeof PublicTrashListSchema>;
export type PublicTrashRestoreSuccess = z.infer<typeof PublicTrashRestoreSchema>;

export type PublicTrashEntryAnswer = z.input<typeof PublicTrashEntrySchema>;
export type PublicTrashDeleteAnswer = z.input<typeof PublicTrashDeleteSchema>;
export type PublicTrashListAnswer = z.input<typeof PublicTrashListSchema>;
export type PublicTrashRestoreAnswer = z.input<typeof PublicTrashRestoreSchema>;

export function publicTrashEntry(
  entry: Pick<
    TrashEntry,
    'id' | 'kind' | 'path' | 'deletedAt' | 'expiresAt' | 'bytes' | 'fileCount'
  >,
): PublicTrashEntryAnswer {
  return {
    id: entry.id,
    kind: PUBLIC_KIND_OF_STORED[entry.kind],
    path: entry.path,
    deletedAt: epochMillisToIso(entry.deletedAt),
    createdAt: epochMillisToIso(entry.deletedAt),
    expiresAt: epochMillisToIso(entry.expiresAt),
    bytes: entry.bytes,
    fileCount: entry.fileCount,
  };
}

import * as z from 'zod';
import { parentBrainId } from '../schemas/api/file-item-fields.ts';
import { URL_PATH_SAFE_VERSION_RE } from '../schemas/api/version-id.ts';
import { StableDocumentIdSchema } from './file-entry.ts';
import { ListTotalCountSchema } from './list-count.ts';
import { WriterCreditSchema } from './schemas.ts';
import { timestampSchema } from './timestamps.ts';

const VersionRefSchema = z.string().regex(URL_PATH_SAFE_VERSION_RE).meta({
  description:
    'Opaque version ID. Compare IDs only for equality. A lookup returns `404` for an unknown version and `410` if its history is no longer readable, for example after compaction.',
});

const VersionRenameSchema = z
  .strictObject({
    from: z.string().min(1).meta({ description: 'The document’s name before the rename.' }),
    to: z.string().min(1).meta({ description: 'The document’s name after the rename.' }),
  })
  .meta({
    id: 'VersionRename',
    description: 'Previous and new document names. Renames appear separately from editing periods.',
  });

const VersionContributorsSchema = z.array(WriterCreditSchema).min(1).meta({
  description:
    'Contributors, newest first, grouped by person and chat, or person and software when the chat is unknown, so a person can appear more than once. Changes that recorded no writer share one contributor whose `createdBy` and `actor` are both `null`.',
});

export const DocumentVersionEntrySchema = z
  .strictObject({
    version: VersionRefSchema.meta({
      description:
        'Version at the end of this period. The latest version changes with each edit until the period closes.',
    }),
    brainId: parentBrainId('document'),
    documentId: StableDocumentIdSchema,
    previousVersion: VersionRefSchema.nullable().meta({
      description:
        'Version immediately before the first available edit in this period. Compare it with `version` to see what changed. It can refer to an unlisted version. `null` means there was no previous version.',
    }),
    startedAt: timestampSchema('Time of the first available edit in the period.'),
    endedAt: timestampSchema('When the last write in this period was made.'),
    rename: VersionRenameSchema.nullable().meta({
      description:
        'Previous and new document names if this entry records a rename, or `null` for content edits.',
    }),
    contributors: VersionContributorsSchema,
    summaries: z.array(z.string()).meta({
      description:
        'Change summaries grouped by contributor, most recent contributor first. Each group preserves submission order. Empty if no one provided a summary.',
    }),
  })
  .meta({ id: 'DocumentVersionEntry', description: 'One editing period in a document’s history.' });

export const VersionPageSchema = z
  .strictObject({
    items: z.array(DocumentVersionEntrySchema).meta({
      description:
        'Editing periods, newest first; a minute without edits ends one, and content-changing restores, Git branch switches, conversions and local renames start their own. Service-only periods with unchanged content may be omitted, so `previousVersion` can name an unlisted version.',
    }),
    nextCursor: z.string().nullable().meta({
      description: 'Pass this value as `cursor` for the next page. The last page returns `null`.',
    }),
    totalCount: ListTotalCountSchema,
  })
  .meta({ id: 'VersionPage', description: 'A page of version history.' });

export const DocumentVersionSchema = DocumentVersionEntrySchema.extend({
  content: z.string().meta({ description: 'Full document source at this version.' }),
}).meta({
  id: 'DocumentVersion',
  description:
    'Document source and edits through the requested version, without later edits in its period. Without earlier history, only this version’s edit appears, `startedAt` equals `endedAt`, and `previousVersion` names the one before. An unavailable source returns an error.',
});

import * as z from 'zod';
import { CommentThreadAnswerSchema } from '../comments/v1-contract.ts';
import { DocumentSchema } from '../schemas/api/document-read.ts';
import { ChangedBeforeFailureSchema, FailedDocSchema } from './errors/causes/write-progress.ts';
import { ListTotalCountSchema } from './list-count.ts';
import { responseEnum } from './response-enum.ts';
import { NextCursorSchema } from './schemas.ts';
import { SEARCH_BUDGET_REASONS, SEARCH_UNAVAILABLE_REASONS } from './search-refused.ts';

export {
  type BrainAuthorizationRefusalReason,
  BrainAuthorizationRefusalSchema,
} from './brain-authorization-refusal.ts';

export const AssetLinkRewriteProgressSchema = z
  .object({
    rewrittenDocs: ChangedBeforeFailureSchema,
    failedDoc: FailedDocSchema.optional(),
  })
  .meta({
    id: 'AssetLinkRewriteProgress',
    description: 'The documents an asset-link rewrite changed before it failed.',
  });

export const AssetLinkRemovalProgressSchema = z
  .object({
    removedDocs: ChangedBeforeFailureSchema,
    failedDoc: FailedDocSchema.optional(),
  })
  .meta({
    id: 'AssetLinkRemovalProgress',
    description: 'The documents an asset-link removal changed before it failed.',
  });

export const CommentPageSchema = z
  .strictObject({
    items: z.array(CommentThreadAnswerSchema).meta({
      description:
        'Visible threads, newest first. The API skips threads on documents you can’t read. Keep paging until `nextCursor` is `null`, even if you receive fewer than `limit` results.',
    }),
    nextCursor: z.string().nullable().meta({
      description: 'Pass this value as `cursor` for the next page. The last page returns `null`.',
    }),
    totalCount: ListTotalCountSchema,
  })
  .meta({ id: 'CommentPage', description: 'A page of visible brain comment threads.' });

export const DOCUMENT_LIST_MAX_LIMIT = 5000;

export interface PaginationException {
  readonly limitMax?: number;
  readonly limitDefault?: number;
  readonly cursorMaxLength?: number;
  readonly reason: string;
}

export const PAGINATION_EXCEPTIONS: Readonly<Record<string, PaginationException>> = {
  brains_files_list: {
    limitMax: DOCUMENT_LIST_MAX_LIMIT,
    reason: 'folder sync, Cloud startup and the file tree read a whole brain in few requests',
  },
  me_notifications_list: {
    cursorMaxLength: 1024,
    reason:
      'the cursor carries a notification ID, which can be longer than the shared cursor limit',
  },
  me_sharedDocuments_list: {
    limitMax: 50,
    limitDefault: 20,
    reason: 'each listed file costs an authorization decision and a file lookup in its brain',
  },
};

export const DirectoryPathSchema = z
  .string()
  .max(4096)
  .refine(
    (path) =>
      path === '' ||
      (!path.includes('\\') &&
        !path.includes('\0') &&
        path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')),
    { error: 'Expected a brain-relative folder path without leading or trailing slashes.' },
  )
  .meta({
    description: 'Brain-relative folder path. The empty string is the brain root.',
  });

export const DocumentHeadingsSchema = z
  .strictObject({
    document: DocumentSchema,
    items: z
      .array(
        z.strictObject({
          level: z
            .number()
            .int()
            .min(1)
            .max(6)
            .meta({ description: 'Heading level, from `1` to `6`: the number of `#` characters.' }),
          text: z.string().meta({
            description:
              'Heading text as written after the `#` characters, trimmed, with inline Markdown kept.',
          }),
          slug: z.string().meta({ description: 'Anchor slug for the heading.' }),
        }),
      )
      .meta({ description: 'Headings on this page, in document order.' }),
    nextCursor: NextCursorSchema,
    totalCount: ListTotalCountSchema,
  })
  .meta({ id: 'DocumentHeadings', description: 'A page of the headings of one document.' });

export const SearchUnavailableSchema = z
  .object({
    reason: responseEnum(SEARCH_UNAVAILABLE_REASONS, {
      description:
        '`index_building` or `transient`: retry after `retryAfterSeconds`; a large index takes minutes. `index_paused`: updates stalled, and recovery can need an operator. `disabled`: ask an operator to enable search. Otherwise follow `retryable`.',
    }),
    retryable: z.boolean().meta({
      description:
        'Whether to retry the same search after the `Retry-After` delay. True for `index_building` and `transient`. False for `index_paused` and `disabled`.',
    }),
    retryAfterSeconds: z.number().int().positive().optional().meta({
      description:
        'Seconds to wait before retrying. Matches `Retry-After`. Present only for `index_building` or `transient`.',
    }),
  })
  .meta({ id: 'SearchUnavailable', description: 'Why brain search is unavailable.' });

export type SearchUnavailable = z.infer<typeof SearchUnavailableSchema>;

export const LinkIndexUnavailableSchema = z
  .object({
    reason: z.enum(['index_building']).meta({
      description:
        '`index_building` means links and tags are updating. Wait `retryAfterSeconds` seconds before retrying.',
    }),
    retryAfterSeconds: z.number().int().positive().meta({
      description:
        'Suggested wait in seconds before trying again. Matches `Retry-After`. The index may still be busy after this delay.',
    }),
  })
  .meta({
    id: 'LinkIndexUnavailable',
    description: 'Why the link index is unavailable.',
  });

export type LinkIndexUnavailable = z.infer<typeof LinkIndexUnavailableSchema>;

export const SearchRefusedSchema = z
  .object({
    reason: responseEnum(SEARCH_BUDGET_REASONS, {
      description:
        'Narrow the query before retrying, even for an unknown reason. For `work_cap`, use whole words and fewer fragments or exclusions. For `terms` or `length`, shorten the query. For `fuzzy`, use a more specific word. For `sql_size`, simplify the query.',
    }),
    retryable: z.boolean().meta({
      description: 'False for all known reasons. Change the query before retrying.',
    }),
  })
  .meta({
    id: 'SearchRefused',
    description: 'Which search limit the query exceeded.',
  });

export type SearchRefused = z.infer<typeof SearchRefusedSchema>;

export const VersionNotFoundSchema = z
  .object({
    resource: responseEnum(['brain', 'document', 'version'], {
      description:
        'Identifies the missing version, document or brain. The document lookup includes the trash.',
    }),
  })
  .meta({ id: 'VersionResource', description: 'Which resource was not found.' });

import * as z from 'zod';
import { isPublicApiAnswerObject } from '../../public-api/answer.ts';
import { idFormsDescription } from '../../public-api/resource-id-descriptions.ts';
import { responseUnion } from '../../public-api/response-union.ts';
import { ResourceIdSchemas } from '../../resource-ids.ts';

const SEARCH_INTENTS = ['autocomplete', 'full_text', 'omnibar'] as const;
const SEARCH_SCOPES = ['document', 'folder', 'content', 'asset'] as const;
const ITEMS_DESCRIPTION = 'Matches ranked from highest to lowest.';

export const SearchRequestSchema = z
  .object({
    query: z.string().optional().meta({ description: 'Text to search for.' }),
    intent: z.enum(SEARCH_INTENTS).optional().meta({
      description:
        'Sets the default search fields.\n\n- `full_text` searches documents, their contents and assets. It tolerates typos and is the default.\n- `omnibar` searches document, folder and asset names and paths.\n- `autocomplete` searches document names.',
    }),
    ranking: z.enum(['navigation', 'relevance']).optional().meta({
      description:
        'Use `relevance` to sort by score. This is the default for full-text search. Use `navigation` to prioritize names and paths and limit the number of folders and assets.',
    }),
    scopes: z.array(z.enum(SEARCH_SCOPES)).optional().meta({
      description:
        'Choose where to search. `document`, `folder` and `asset` search names and paths. `content` searches document text. Full-text search defaults to `document`, `content` and `asset`.',
    }),
    scope: z.string().optional(),
    limit: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .meta({ description: 'Maximum number of ranked matches to return.' }),
  })
  .loose();
export type SearchRequest = z.infer<typeof SearchRequestSchema>;
export type SearchScope = (typeof SEARCH_SCOPES)[number];

const searchItemFields = {
  path: z.string().min(1).meta({
    description:
      'Path relative to the brain root (files include their extension, such as `guides/getting-started.md`).',
  }),
  title: z.string().meta({ description: 'Display title of the match.' }),
  snippet: z.string().nullable().meta({
    description:
      'Document excerpt around the first query word, with `…` for omissions. Can show the body’s start for frontmatter or link-target matches. `null` for name or path matches alone, including folders and assets.',
  }),
};

function searchItemSchema<const Kind extends 'document' | 'folder' | 'asset'>(kind: Kind) {
  return z
    .object({
      id: ResourceIdSchemas[kind].min(1).meta({
        description: `ID of the matching ${kind}. Stays the same after a rename. ${idFormsDescription(kind)}`,
      }),
      ...searchItemFields,
      kind: z.literal(kind).meta({ description: `Always \`${kind}\`.` }),
    })
    .loose();
}

const SEARCH_ITEM_KINDS: readonly unknown[] = ['document', 'folder', 'asset'];

function searchItemFilledIn(item: unknown): unknown {
  return isPublicApiAnswerObject(item) &&
    SEARCH_ITEM_KINDS.includes(item.kind) &&
    !('snippet' in item)
    ? { ...item, snippet: null }
    : item;
}

export function searchAnswerFilledIn(answer: unknown): unknown {
  return isPublicApiAnswerObject(answer) && Array.isArray(answer.items)
    ? { ...answer, items: answer.items.map(searchItemFilledIn) }
    : answer;
}

export const SearchResultEntrySchema = z.discriminatedUnion('kind', [
  searchItemSchema('document').meta({
    id: 'DocumentSearchItem',
    description:
      'A matching document. `snippet` is `null` for matches on name or path alone. Content matches can include an excerpt.',
  }),
  searchItemSchema('folder').meta({ id: 'FolderSearchItem', description: 'A matching folder.' }),
  searchItemSchema('asset').meta({ id: 'AssetSearchItem', description: 'A matching asset.' }),
]);
export type SearchResultEntry = z.infer<typeof SearchResultEntrySchema>;

export const SearchSuccessSchema = z
  .object({
    items: z.array(SearchResultEntrySchema).meta({ description: ITEMS_DESCRIPTION }),
  })
  .loose();
export type SearchSuccess = z.infer<typeof SearchSuccessSchema>;

const SearchItemSchema = responseUnion(SearchResultEntrySchema, {
  id: 'SearchItem',
  description: 'A matching document, folder or asset.',
});

export const SearchResponseSchema = SearchSuccessSchema.extend({
  items: z.array(SearchItemSchema).meta({ description: ITEMS_DESCRIPTION }),
});

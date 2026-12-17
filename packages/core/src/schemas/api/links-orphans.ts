import * as z from 'zod';
import { ORPHAN_MODES } from '../../constants/graph.ts';
import { ListTotalCountSchema } from '../../public-api/list-count.ts';
import { responseUnion } from '../../public-api/response-union.ts';
import { NextCursorSchema } from '../../public-api/schemas.ts';
import {
  FolderLinkFields,
  LinkedDocumentFields,
  LinkTargetSchema,
  MissingDocumentLinkFields,
  ResolvedDocumentLinkFields,
} from './document-read.ts';

export const OrphanModeQuerySchema = z.enum(ORPHAN_MODES).default('both').meta({
  description:
    "`incoming` lists documents nothing links to, `outgoing` those linking no document or folder, and `both` (default) those with neither. External links and `Excalidraw` boards don't count as outgoing links.",
});

const HubCountSchema = z.number().int().nonnegative().meta({
  description: 'Number of documents linking to the target.',
});

const HubTargetSchema = z
  .string()
  .min(1)
  .meta({
    description: `For \`document\`, its full path. For \`folder\`, the link target. ${LinkTargetSchema.description}`,
  });

export const OrphanEntrySchema = z.object(LinkedDocumentFields).loose();
export type OrphanEntry = z.infer<typeof OrphanEntrySchema>;

export const OrphansSuccessSchema = z
  .object({
    items: z.array(OrphanEntrySchema).meta({
      description: 'Documents without links in the requested direction, ordered by path.',
    }),
    nextCursor: NextCursorSchema,
    totalCount: ListTotalCountSchema,
  })
  .loose();
export type OrphansSuccess = z.infer<typeof OrphansSuccessSchema>;

export const HubResolvedDocumentSchema = z
  .object({ ...ResolvedDocumentLinkFields, target: HubTargetSchema, count: HubCountSchema })
  .loose()
  .meta({
    id: 'DocumentHub',
    description: 'A document in the brain and the number of documents that link to it.',
  });
export type HubResolvedDocument = z.infer<typeof HubResolvedDocumentSchema>;

export const HubMissingDocumentSchema = z
  .object({ ...MissingDocumentLinkFields, target: HubTargetSchema, count: HubCountSchema })
  .loose()
  .meta({
    id: 'MissingDocumentHub',
    description: 'A missing document and the number of documents that link to it.',
  });
export type HubMissingDocument = z.infer<typeof HubMissingDocumentSchema>;

export const HubFolderSchema = z
  .object({ ...FolderLinkFields, target: HubTargetSchema, count: HubCountSchema })
  .loose()
  .meta({
    id: 'FolderHub',
    description: 'A folder and the number of documents that link to it.',
  });
export type HubFolder = z.infer<typeof HubFolderSchema>;

export const HubEntrySchema = responseUnion(
  z.discriminatedUnion('kind', [
    HubResolvedDocumentSchema,
    HubMissingDocumentSchema,
    HubFolderSchema,
  ]),
  {
    id: 'Hub',
    description:
      'A document, missing document or folder, and the number of documents that link to it. `kind` says which.',
  },
);
export type HubEntry = z.infer<typeof HubEntrySchema>;
export type KnownHubEntry = z.input<typeof HubEntrySchema>;

export const HubsSuccessSchema = z
  .object({
    items: z.array(HubEntrySchema).meta({
      description:
        'Targets ranked by the number of documents that link to each, highest first. Each target is a `document`, `missing_document` or `folder`. Future replies may include new kinds.',
    }),
    nextCursor: NextCursorSchema,
    totalCount: ListTotalCountSchema,
  })
  .loose();
export type HubsSuccess = z.infer<typeof HubsSuccessSchema>;
export type KnownHubsSuccess = z.input<typeof HubsSuccessSchema>;

export const DeadLinkSourceSchema = z.object(LinkedDocumentFields).loose();
export type DeadLinkSource = z.infer<typeof DeadLinkSourceSchema>;

export const DeadLinkEntrySchema = z
  .object({
    target: LinkTargetSchema,
    sources: z.array(DeadLinkSourceSchema).meta({
      description: 'Documents that link to the target, ordered by path.',
    }),
  })
  .loose();
export type DeadLinkEntry = z.infer<typeof DeadLinkEntrySchema>;

export const DeadLinksSuccessSchema = z
  .object({
    items: z.array(DeadLinkEntrySchema).meta({
      description:
        'Missing targets and the documents that link to each one. Targets with the most linking documents appear first.',
    }),
    nextCursor: NextCursorSchema,
    totalCount: ListTotalCountSchema,
  })
  .loose();
export type DeadLinksSuccess = z.infer<typeof DeadLinksSuccessSchema>;

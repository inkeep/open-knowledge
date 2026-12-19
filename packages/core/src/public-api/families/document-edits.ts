import * as z from 'zod';
import {
  FrontmatterKeySchema,
  FrontmatterListChangeSchema,
  type FrontmatterValue,
  frontmatterRecord,
} from '../../frontmatter/schema.ts';
import { IdempotencyKeySchema } from '../../resource-ids.ts';
import { agentContentField, checkWellFormedText } from '../../schemas/api/_shared.ts';
import {
  AgentWriteMdSuccessSchema,
  BrokenLinkSuppressionSchema,
  PublicBrokenLinksSchema,
  SummaryResponseFieldSchema,
} from '../../schemas/api/agent-write.ts';
import {
  PUBLIC_WRITE_NEXT_STEPS,
  PUBLIC_WRITE_OUTCOMES,
} from '../../schemas/api/agent-write-outcome.ts';
import { DocumentEtagSchema, DocumentSchema } from '../../schemas/api/document-read.ts';
import { StrongEtagSchema } from '../../schemas/api/etag.ts';
import { AGENT_EDIT_IDENTITY_HEADERS } from '../agent-headers.ts';
import { nullFilledIn } from '../answer.ts';
import { WriteAttributionShape } from '../brain-request-refusal.ts';
import { type PublicApiMeta, type PublicApiRoute, procedure } from '../define.ts';
import { documentAccessCauses } from '../errors/causes/brain-access.ts';
import { causes } from '../errors/causes/index.ts';
import { fileAction } from '../permission.ts';
import { bodyNamingAnyOf } from '../request-body.ts';
import { responseEnum } from '../response-enum.ts';
import { responseUnion } from '../response-union.ts';
import { timestampSchema } from '../timestamps.ts';
import { warningsField } from '../warnings.ts';
import {
  documentIdBase,
  documentIdRef,
  keyedChangeErrors,
  notFoundError,
  operationTooLarge,
  refuseOverlappingFrontmatterChanges,
} from './shared.ts';

export const writeSummaryFilledIn = nullFilledIn(
  'summary.hint',
  'summary.truncatedFrom',
  'brokenLinks[].localTarget.fallbackTarget',
);

export const DocumentCurrentEtagSchema = z
  .object({
    etag: DocumentEtagSchema.meta({
      description:
        'Current document `etag`. Reread the document and review the changes before retrying with this tag.',
    }),
  })
  .meta({
    id: 'DocumentCurrentEtag',
    description:
      'The document changed since you read it. Use the current `etag` to retry after reviewing the changes.',
  });

export const PropertyValueSchema: z.ZodType<FrontmatterValue, FrontmatterValue> = z
  .lazy(() =>
    z.union([
      z.string(),
      z.number(),
      z.boolean(),
      z.array(PropertyValueSchema),
      z.record(z.string(), PropertyValueSchema),
    ]),
  )
  .meta({
    id: 'PropertyValue',
    description:
      'A string, number, boolean, list or object. No value may be null, even inside a list or object. Numbers and booleans in lists are stored as text.',
  });

const ifMatchField = StrongEtagSchema.optional().meta({
  description:
    'Apply only if the document still matches this strong `etag` from a prior read or edit.',
});

const EditRequestShape = {
  ifMatch: ifMatchField,
  idempotencyKey: IdempotencyKeySchema.optional().meta({
    description:
      'UUID for safe retries within 10 minutes (or until a local server stops). Reuse with the same request and session; pair with `ifMatch` for longer safety.',
  }),
  summary: WriteAttributionShape.summary,
};

const write = AgentWriteMdSuccessSchema.shape;

export const WriteSummarySchema = SummaryResponseFieldSchema.extend({
  value: z.string().meta({
    description:
      'Saved summary. Line breaks become spaces. Long summaries end in an ellipsis and fit within 80 characters.',
  }),
  truncatedFrom: z.number().int().nonnegative().nullable().meta({
    description: 'Original length of a shortened summary, or `null` if it was not shortened.',
  }),
  hint: z.string().nullable().meta({
    description: 'Note about the saved summary, such as its shortening, or `null` if none.',
  }),
}).meta({ id: 'WriteSummary', description: 'The change summary as it was recorded.' });

const BrokenLinkSuppressionAnswerSchema = BrokenLinkSuppressionSchema.extend({
  reason: z.string().min(1).meta({
    description: 'Why the server omitted link warnings for this document.',
  }),
  count: z.number().int().positive().meta({
    description: 'Number of broken links omitted from `brokenLinks`.',
  }),
}).meta({
  id: 'BrokenLinkSuppression',
  description: 'Details about hidden link warnings.',
});

const documentLag =
  '`document.size` and `etag` reflect the edit immediately. `title` and `version` can lag about 20 seconds and `updatedAt` up to 10 seconds.';

export function publicWriteOutcomeShape(answer: { readonly carriesDetail: boolean }) {
  const detail = (withDetail: string, without: string) =>
    answer.carriesDetail ? withDetail : without;
  return {
    outcome: responseEnum(PUBLIC_WRITE_OUTCOMES, {
      description: `File save status, when known: \`applied\`; \`merged_first\` (an outside edit came first; reread); \`both_kept\` (review both versions); \`refused\` (see ${detail('`nextStep` and `detail`', '`nextStep`')}); \`projection_held\` (changed, file save pending; do not repeat).`,
    })
      .optional()
      .meta({ 'x-openknowledge-omitted-when': 'not_supported' }),
    saved: z.boolean().optional().meta({
      'x-openknowledge-omitted-when': 'not_supported',
      description:
        'Whether the server saved the edit to the file. If `false`, check `nextStep` before retrying. Omitted when the server doesn’t report save status.',
    }),
    nextStep: responseEnum(PUBLIC_WRITE_NEXT_STEPS, {
      description: `Recommended action, when available.\n\n- \`retry\` means send the edit again${detail(' after following `detail`', '')}.\n- \`re_read\` means reload the document before editing.\n- \`none\` means do not retry.${detail(' Share any instructions in `detail` with the user.', '')}`,
    })
      .optional()
      .meta({ 'x-openknowledge-omitted-when': 'not_supported' }),
  };
}

export const publicHeldSaveDetail = write.detail.meta({
  description:
    'Why a change shows in the document but not the file: tell the user the file and how to resume; do not repeat it. Set only for a known cause, with `projection_held`, or `refused` and `nextStep` `none`; else `null`.',
});

const ContentEditAnswerShape = {
  document: DocumentSchema,
  sessionId: z.string().min(1).meta({
    description:
      'Session of this edit: pass it to `brains_documents_undo` to undo its latest edit. Reusing `openknowledge-session-id` groups edits and `openknowledge-session-name` credits an agent; without either, each edit is its own session.',
  }),
  appliedAt: timestampSchema('When the change was applied.'),
  summary: WriteSummarySchema.nullable().meta({
    description: 'Saved change summary, or `null` if omitted.',
  }),
  warnings: warningsField,
  brokenLinks: PublicBrokenLinksSchema.meta({
    description:
      'Links to missing targets. An empty list means no broken links were found. Some links may have gone unchecked. Plain text documents always return an empty list.',
  }),
  brokenLinkSuppression: BrokenLinkSuppressionAnswerSchema.nullable().meta({
    description:
      'Number of omitted link warnings and the reason, or `null` if none were suppressed.',
  }),
  ...publicWriteOutcomeShape({ carriesDetail: true }),
  detail: publicHeldSaveDetail,
  etag: DocumentEtagSchema.meta({
    description:
      'ETag for the updated source, including frontmatter. Use it as `ifMatch` on the next edit.',
  }),
};

const missingById =
  'Missing or deleted documents return `404`. This operation never creates a document.';

const editPermission = fileAction(
  'edit',
  `${missingById} OpenKnowledge credits the change to you by default. Local requests need no credentials.`,
  { shareOnlyAnswer: 'file-capabilities' },
);

const editErrors = {
  NOT_FOUND: notFoundError,
  ...documentAccessCauses(editPermission),
  ...keyedChangeErrors,
  ...operationTooLarge,
  ...causes(
    'RESERVED_DOCUMENT_NAME',
    'PATH_ESCAPE',
    'DOCUMENT_IN_CONFLICT',
    'STORAGE_ERROR',
    'STORAGE_FULL',
    'TOO_MANY_AGENT_SESSIONS',
    'BRAIN_BUSY',
  ),
  PRECONDITION_FAILED: { data: DocumentCurrentEtagSchema },
};

const liveDocument = 'Open editors show the change immediately.';

const contentEdit = (
  route: Pick<PublicApiRoute, 'operationId' | 'summary' | 'description' | 'path'>,
  meta: Pick<PublicApiMeta, 'idempotent' | 'mcp'>,
) =>
  procedure(
    {
      method: 'POST',
      path: route.path,
      operationId: route.operationId,
      summary: route.summary,
      description: `${route.description} ${liveDocument}`,
    },
    {
      credentials: 'api-client',
      permission: editPermission,
      stability: 'stable',
      effect: 'action',
      earlierAnswer: writeSummaryFilledIn,
      ...meta,
      ifMatch: 'handler',
      headers: [
        ...AGENT_EDIT_IDENTITY_HEADERS,
        {
          name: 'If-Match',
          description:
            'Send the document’s current quoted `etag`, a list of acceptable tags or `*` for any existing document. If you also supply `ifMatch`, both conditions must pass.',
        },
      ],
    },
  );

const writeModeField = z.enum(['append', 'prepend', 'replace']).meta({
  description:
    'Use `append` to add content at the end, `prepend` to add it at the start of the body, or `replace` to overwrite the entire source, including frontmatter.',
});

const writeContentField = agentContentField.meta({
  description:
    'Markdown source or plain text, depending on the document type. An empty string clears the document in `replace` mode and has no effect otherwise.',
});

const writeBehavior =
  'In Markdown, appends and prepends preserve frontmatter and separate nonempty bodies with a blank line. Plain text joins exactly. Recent edits can block `replace` even with a matching `ifMatch`.';

const OrphanDocumentHintSchema = z
  .object({
    kind: z.literal('orphan').meta({
      description: 'No other document linked to this document at the time of the write.',
    }),
    message: z.string().meta({ description: 'Suggested action for the reader.' }),
    candidates: z.array(DocumentSchema).meta({
      description:
        'Up to three nearby documents that could link to this document. These can be `INDEX`, `README`, `REPORT`, `SPEC` or a document named after its folder, in the same folder or a parent.',
    }),
  })
  .meta({
    id: 'OrphanDocumentHint',
    description: 'Nearby documents that could link to the written document.',
  });

const DocumentEditHintSchema = responseUnion(
  z.discriminatedUnion('kind', [OrphanDocumentHintSchema]),
  { id: 'DocumentEditHint', description: 'A suggestion about the written document.' },
);

export const DocumentHintsSchema = z.array(DocumentEditHintSchema).meta({
  description:
    'Link suggestions from the original write. The list is empty if you only have access to specific documents, the document already had a backlink, no suitable document was nearby or the link index was unavailable.',
});

const WriteAnswerSchema = z.object({ ...ContentEditAnswerShape, hints: DocumentHintsSchema }).meta({
  id: 'DocumentContentWritten',
  description: `The result of writing a document's content. ${documentLag}`,
});

export const DocumentCreatedSchema = z
  .object({
    document: DocumentSchema,
    etag: DocumentEtagSchema.meta({
      description:
        'ETag for the initial source, including frontmatter. Use it as `ifMatch` on the first edit.',
    }),
    summary: ContentEditAnswerShape.summary,
    warnings: warningsField,
    brokenLinks: ContentEditAnswerShape.brokenLinks,
    brokenLinkSuppression: ContentEditAnswerShape.brokenLinkSuppression,
    hints: DocumentHintsSchema,
  })
  .meta({
    id: 'DocumentCreated',
    description:
      'The new document and any link suggestions. The `size` and `etag` reflect the initial source. The `title` and `version` can take about 20 seconds to update.',
  });

export const writeDocumentContent = contentEdit(
  {
    path: `${documentIdBase}/content/write`,
    operationId: 'brains_documents_content_write',
    summary: 'Write document source',
    description: `Appends, prepends or replaces source. ${writeBehavior}`,
  },
  {},
)
  .errors({
    ...editErrors,
    ...causes('FRONTMATTER_MALFORMED', 'CONCURRENT_OVERWRITE_REFUSED'),
  })
  .input(
    z.strictObject({
      ...documentIdRef,
      content: writeContentField,
      mode: writeModeField,
      ...EditRequestShape,
    }),
  )
  .output(WriteAnswerSchema);

export const findReplaceDocumentContent = contentEdit(
  {
    path: `${documentIdBase}/content/find-replace`,
    operationId: 'brains_documents_content_findReplace',
    summary: 'Replace an exact match in a document',
    description:
      'Replaces one exact, case-sensitive match (no regex) in a Markdown body or text file. Pass `occurrence` with `ifMatch` when multiple matches exist. Use `brains_documents_content_frontmatter_patch` for frontmatter.',
  },
  {
    mcp: {
      summary:
        'Replace an exact match in a document’s body. Use the properties tool to change Markdown frontmatter',
    },
  },
)
  .errors({
    ...editErrors,
    ...causes(
      'FRONTMATTER_MALFORMED',
      'TARGET_NOT_FOUND',
      'FRONTMATTER_EDIT_NOT_SUPPORTED',
      'SEVERAL_MATCHES',
    ),
  })
  .input(
    z
      .strictObject({
        ...documentIdRef,
        find: z.string().min(1).superRefine(checkWellFormedText).meta({
          description: 'Exact text to find, including case and whitespace.',
        }),
        replace: agentContentField.meta({
          description: 'Replacement text. Send `""` to delete the match.',
        }),
        occurrence: z.number().int().positive().optional().meta({
          description:
            'Match number, starting at 1. Matches count from left to right without overlap. Include `ifMatch` or the API returns `400`.',
        }),
        ...EditRequestShape,
      })
      .superRefine((input, context) => {
        if (input.occurrence !== undefined && input.ifMatch === undefined)
          context.addIssue({
            code: 'custom',
            path: ['occurrence'],
            message: 'occurrence needs ifMatch, the etag of the source the matches were counted in',
          });
      }),
  )
  .output(
    z.object(ContentEditAnswerShape).meta({
      id: 'DocumentFindReplaceResult',
      description: `The result of replacing an exact match in a document. ${documentLag}`,
    }),
  );

export const patchDocumentFrontmatter = contentEdit(
  {
    path: `${documentIdBase}/content/frontmatter/patch`,
    operationId: 'brains_documents_content_frontmatter_patch',
    summary: 'Update Markdown document frontmatter',
    description:
      'Updates Markdown frontmatter with at least one of `set`, `remove` or `listChanges`. Name each property once across them. Other properties and the body stay unchanged. Text files are rejected.',
  },
  { idempotent: true },
)
  .meta(bodyNamingAnyOf(['set', 'remove', 'listChanges']))
  .errors({ ...editErrors, ...causes('FRONTMATTER_EDIT_NOT_SUPPORTED') })
  .input(
    z
      .strictObject({
        ...documentIdRef,
        set: frontmatterRecord(PropertyValueSchema).optional().meta({
          description:
            'Adds new properties and replaces the entire value of each existing property you specify.',
        }),
        remove: z
          .array(FrontmatterKeySchema)
          .min(1, 'Name at least one property in remove')
          .optional()
          .meta({
            uniqueItems: true,
            description:
              'One or more unique property names to delete. Missing properties are ignored.',
          }),
        listChanges: frontmatterRecord(FrontmatterListChangeSchema).optional().meta({
          minProperties: 1,
          description:
            'Values to add to or remove from list properties such as `tags`: `remove` deletes every exact match, `add` appends missing values. On a missing property, `add` creates a list and `remove` does nothing. Top-level `remove` deletes a property.',
        }),
        ...EditRequestShape,
      })
      .superRefine((input, context) => refuseOverlappingFrontmatterChanges(input, context)),
  )
  .output(
    z
      .object({
        ...ContentEditAnswerShape,
        changedKeys: z.array(z.string()).meta({
          description:
            'Each changed property appears once, in no particular order. Empty if nothing changed.',
        }),
        properties: z.record(z.string(), PropertyValueSchema).meta({
          description:
            'Updated frontmatter. Numbers and booleans in lists become text. Nested object values of `null` become `""`. Lists omit `null` items.',
        }),
      })
      .meta({
        id: 'DocumentFrontmatterPatched',
        description: `The result of changing a Markdown document’s frontmatter. ${documentLag}`,
      }),
  );

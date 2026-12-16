import * as z from 'zod';
import { BRAIN_SPACE_STATES } from '../../public-api-values.ts';
import { ResourceIdSchemas } from '../../resource-ids.ts';
import { nullFilledIn } from '../answer.ts';
import { procedure } from '../define.ts';
import { StableDocumentIdSchema } from '../file-entry.ts';
import { IncludeTotalCountSchema, ListTotalCountSchema } from '../list-count.ts';
import { brainMembership } from '../permission.ts';
import { idFormsDescription } from '../resource-id-descriptions.ts';
import { responseEnum } from '../response-enum.ts';
import {
  booleanQuery,
  CursorSchema,
  LimitSchema,
  NextCursorSchema,
  PAGE_PAGINATION,
} from '../schemas.ts';
import { timestampSchema } from '../timestamps.ts';
import { ByteCountSchema, UsedBytesSchema } from './capacity.ts';
import {
  BrainApiIdSchema,
  brainBase,
  brainReadPermission,
  memberReadPermission,
  PUBLIC_API_HOST_COVERAGE,
  readErrors,
} from './shared.ts';

const StoredBytesSchema = z.int().nonnegative();

const BrainSpaceBreakdownSchema = z
  .strictObject({
    textBytes: StoredBytesSchema.meta({
      description:
        'Current text of all documents outside the trash, in bytes. Includes documents omitted from `brains_space_documents_list`.',
    }),
    historyBytes: StoredBytesSchema.meta({
      description:
        'Edit history for documents outside the trash, in bytes. OpenKnowledge uses this history to restore earlier versions.',
    }),
    trashBytes: StoredBytesSchema.meta({
      description:
        'Current text and edit history of documents in the trash, in bytes. Emptying the trash frees this space.',
    }),
    otherBytes: StoredBytesSchema.meta({
      description:
        'Remaining bytes after subtracting text, history and trash from `usedBytes`. Returns `0` if the total exceeds `usedBytes`.',
    }),
  })
  .meta({
    id: 'BrainSpaceBreakdown',
    description: 'Storage usage by category.',
  });

const BrainSpaceSchema = z.strictObject({
  state: responseEnum(BRAIN_SPACE_STATES, {
    description:
      'Use this status to decide whether storage is available. A brain can remain `near_full` or `full` until `usedBytes` falls below `resumeBelowBytes`. Writes may fail while `full`. Treat unknown states as warnings. Unlimited storage always returns `ok`.',
  }),
  usedBytes: UsedBytesSchema,
  sampledAt: z.iso.datetime().meta({ description: 'When `usedBytes` was measured.' }),
  stopBytes: ByteCountSchema.nullable().meta({
    description:
      'Storage limit in bytes. Reaching it sets `state` to `full`. Returns `null` for unlimited storage.',
  }),
  warnAtBytes: ByteCountSchema.nullable().meta({
    description: 'Usage in bytes that triggers `near_full`. Returns `null` for unlimited storage.',
  }),
  resumeBelowBytes: ByteCountSchema.nullable().meta({
    description:
      'Usage must fall below this threshold to leave `near_full` or `full`. When a full brain transitions to `near_full`, the threshold drops. Passing both thresholds at once returns the brain to `ok`. Returns `null` when `state` is `ok`.',
  }),
  breakdown: BrainSpaceBreakdownSchema.optional().meta({
    description: 'Storage usage by category. Returned only with `includeBreakdown=true`.',
  }),
});

const SKILL_FILE_LEFT_OUT = 'skill `SKILL` files such as `.claude/skills/helper/SKILL.md`';

const BrainSpaceDocumentSchema = z
  .strictObject({
    id: StableDocumentIdSchema,
    path: z.string().min(1).meta({
      description:
        'Current document path relative to the brain, including the extension. Save `id` to track the document across moves and renames.',
    }),
    bytes: StoredBytesSchema.meta({
      description:
        'Size of the current document text in bytes. Counts toward `usedBytes` in `brains_space_get`.',
    }),
    historyBytes: StoredBytesSchema.meta({
      description:
        'Size of the document’s edit history in bytes. Counts toward `usedBytes` in `brains_space_get`.',
    }),
    createdAt: timestampSchema(
      'When the brain first added the document, including an import or conversion from an asset. Renames, moves, edits, copies of the brain and moves to the cloud preserve this timestamp.',
    ),
  })
  .meta({
    id: 'BrainSpaceDocument',
    description: 'Storage usage for one document.',
  });

const BrainSpaceAssetSchema = z
  .strictObject({
    id: ResourceIdSchemas.asset.meta({
      description: `ID of the asset, preserved on rename. ${idFormsDescription('asset')}`,
    }),
    path: z.string().min(1).meta({
      description:
        'Current asset path relative to the brain, including the extension. Save `id` to track the asset across moves and renames.',
    }),
    bytes: StoredBytesSchema.meta({
      description:
        'Current asset size in bytes, outside `usedBytes` in `brains_space_get`. On Cloud, `brains_uploads_usage_get` counts shared bytes once, trash included; deleting for good frees bytes nothing else uses.',
    }),
    historyBytes: StoredBytesSchema.meta({
      description:
        'Size of earlier asset versions in bytes. `brains_space_get` excludes these bytes from `usedBytes`. In the cloud, `brains_uploads_usage_get` includes them.',
    }),
    createdAt: timestampSchema(
      'When the brain added the asset, by import or conversion included; renames, moves, versions and brain copies keep it, and **Move to cloud** sets the import time.',
    ),
  })
  .meta({
    id: 'BrainSpaceAsset',
    description: 'Storage usage for one asset.',
  });

const spaceItemMeta = {
  credentials: 'api-client',
  permission: {
    requires: brainMembership,
    text: memberReadPermission,
  },
  stability: 'beta',
  effect: 'read',
} as const;

const spaceItemGetMeta = { ...spaceItemMeta, stability: 'alpha' } as const;

const spaceListPaging = (listed: string) =>
  `${listed} whose size changes between pages can repeat or be skipped.`;

const spaceListInput = z.strictObject({
  brainId: BrainApiIdSchema,
  cursor: CursorSchema,
  limit: LimitSchema,
  includeTotalCount: IncludeTotalCountSchema,
});

const spaceListMeta = {
  defaultOrder: {
    kind: 'natural',
    name: 'largest_first',
    reason: 'the largest sum of `bytes` and `historyBytes` first, then by `id` ascending',
  },
  ...spaceItemMeta,
  pagination: PAGE_PAGINATION,
} as const;

export const getBrainSpace = procedure(
  {
    method: 'GET',
    path: `${brainBase}/space`,
    operationId: 'brains_space_get',
    summary: 'Get brain document storage',
    description: `Returns document storage (current text, edit history, trash and other usage), its status and any limits. \`usedBytes\` can exceed \`usage.documentStorage.used\` from \`brains_get\`, which counts current text only. A \`full\` brain stays \`full\` below \`stopBytes\` until usage drops below \`resumeBelowBytes\`, so read \`state\`. Local servers have no limit and return \`ok\`. For cloud asset storage, see \`brains_uploads_usage_get\`.\n\nUse \`brains_space_documents_list\` and \`brains_space_assets_list\` to find the largest items.\n\n${PUBLIC_API_HOST_COVERAGE['all-hosts']}`,
  },
  {
    credentials: 'api-client',
    permission: brainReadPermission,
    stability: 'beta',
    effect: 'read',
    earlierAnswer: nullFilledIn('resumeBelowBytes'),
    mcp: {
      summary:
        'Get document storage: text, edit history, trash and other usage, excluding assets. Set includeBreakdown for each part.',
    },
  },
)
  .errors({ NOT_FOUND: {} })
  .input(
    z.strictObject({
      brainId: BrainApiIdSchema,
      includeBreakdown: booleanQuery.optional().meta({
        description: 'Include a storage breakdown alongside the totals.',
      }),
    }),
  )
  .output(BrainSpaceSchema);

export const listBrainSpaceDocuments = procedure(
  {
    method: 'GET',
    path: `${brainBase}/space/documents`,
    operationId: 'brains_space_documents_list',
    summary: 'List documents by storage usage',
    description: `Lists documents and the bytes used by their current content and history. Excludes trash and ${SKILL_FILE_LEFT_OUT}. ${spaceListPaging('A document')}\n\n${PUBLIC_API_HOST_COVERAGE['all-hosts']}`,
  },
  spaceListMeta,
)
  .errors({ NOT_FOUND: {} })
  .input(spaceListInput)
  .output(
    z.strictObject({
      items: z.array(BrainSpaceDocumentSchema).meta({
        description: 'This page of documents, largest first.',
      }),
      nextCursor: NextCursorSchema,
      totalCount: ListTotalCountSchema,
    }),
  );

export const getBrainSpaceDocument = procedure(
  {
    method: 'GET',
    path: `${brainBase}/space/documents/{documentId}`,
    operationId: 'brains_space_documents_get',
    summary: 'Get document storage usage',
    description: `Returns storage usage for one document. Trashed documents and ${SKILL_FILE_LEFT_OUT} return \`404\`.\n\n${PUBLIC_API_HOST_COVERAGE['all-hosts']}`,
  },
  spaceItemGetMeta,
)
  .errors({ NOT_FOUND: readErrors.NOT_FOUND })
  .input(
    z.strictObject({
      brainId: BrainApiIdSchema,
      documentId: ResourceIdSchemas.document.meta({
        description: `Document ID from \`brains_space_documents_list\` or \`brains_documents_lookup\`. ${idFormsDescription('document')}`,
      }),
    }),
  )
  .output(BrainSpaceDocumentSchema);

export const listBrainSpaceAssets = procedure(
  {
    method: 'GET',
    path: `${brainBase}/space/assets`,
    operationId: 'brains_space_assets_list',
    summary: 'List assets by storage usage',
    description: `Lists assets outside the trash and the bytes used by their current content and history. For total cloud asset usage, see \`brains_uploads_usage_get\`. ${spaceListPaging('An asset')}\n\n${PUBLIC_API_HOST_COVERAGE['all-hosts']}`,
  },
  spaceListMeta,
)
  .errors({ NOT_FOUND: {} })
  .input(spaceListInput)
  .output(
    z.strictObject({
      items: z.array(BrainSpaceAssetSchema).meta({
        description: 'This page of assets, largest first.',
      }),
      nextCursor: NextCursorSchema,
      totalCount: ListTotalCountSchema,
    }),
  );

export const getBrainSpaceAsset = procedure(
  {
    method: 'GET',
    path: `${brainBase}/space/assets/{assetId}`,
    operationId: 'brains_space_assets_get',
    summary: 'Get asset storage usage',
    description: `Returns storage usage for one asset. Trashed assets return \`404\`.\n\n${PUBLIC_API_HOST_COVERAGE['all-hosts']}`,
  },
  spaceItemGetMeta,
)
  .errors({ NOT_FOUND: readErrors.NOT_FOUND })
  .input(
    z.strictObject({
      brainId: BrainApiIdSchema,
      assetId: ResourceIdSchemas.asset.meta({
        description: `Asset ID from \`brains_space_assets_list\`, \`brains_files_list\` or \`brains_assets_lookup\`. ${idFormsDescription('asset')}`,
      }),
    }),
  )
  .output(BrainSpaceAssetSchema);

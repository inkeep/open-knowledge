import { z } from 'zod';
import { booleanQuery } from '../public-api/boolean-query.ts';
import { procedure } from '../public-api/define.ts';
import { causes } from '../public-api/errors/causes/index.ts';
import { errorWithProblemTypeOnly } from '../public-api/errors/type-field.ts';
import { BadRequestDetailsSchema } from '../public-api/input-validation-issues.ts';
import { IncludeTotalCountSchema, ListTotalCountSchema } from '../public-api/list-count.ts';
import { responseEnum } from '../public-api/response-enum.ts';
import { responseUnion } from '../public-api/response-union.ts';
import {
  CursorSchema,
  detailedInputHeaders,
  LimitSchema,
  NextCursorSchema,
  NotFoundResourceSchema,
  PAGE_PAGINATION,
} from '../public-api/schemas.ts';
import { timestampSchema } from '../public-api/timestamps.ts';
import { BRAIN_DELETE_FOLDER_OUTCOMES } from '../shell-bridge/local-brains.ts';
import { localEndpoint } from './admission.ts';

export const LOCAL_BRAINS_PATH = '/v1/local/brains';

export const LOCAL_BRAIN_PATH = `${LOCAL_BRAINS_PATH}/{brainId}`;

export const LOCAL_BRAIN_UNAVAILABLE_REASONS = [
  'folder-missing',
  'newer-version',
  'damaged',
] as const;

export type LocalBrainUnavailableReason = (typeof LOCAL_BRAIN_UNAVAILABLE_REASONS)[number];

export const LocalBrainAvailabilitySchema = responseUnion(
  z.discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('available').meta({ description: 'You can open this brain now.' }),
      })
      .meta({
        id: 'LocalAvailableBrainAvailability',
        description: 'The brain can be opened.',
      }),
    z
      .object({
        kind: z
          .literal('setting_up')
          .meta({ description: 'You can open the brain while its files import.' }),
      })
      .meta({
        id: 'LocalSettingUpBrainAvailability',
        description: 'The initial import is reading or checking files. You can open the brain now.',
      }),
    z
      .object({
        kind: z
          .literal('setup_incomplete')
          .meta({ description: 'You can open the brain despite an incomplete import.' }),
      })
      .meta({
        id: 'LocalSetupIncompleteBrainAvailability',
        description:
          'The initial import stopped early or failed its file check. You can still open the brain.',
      }),
    z
      .object({
        kind: z
          .literal('unavailable')
          .meta({ description: 'See `reason` for why the brain cannot open.' }),
        reason: z
          .string()
          .min(1)
          .meta({
            description:
              'Why the brain won’t open. `folder-missing` means the original folder is missing or was replaced. `newer-version` means a newer app changed the brain or its folder. `damaged` means the local record is unreadable. Show a general error for unknown reasons.',
            examples: [...LOCAL_BRAIN_UNAVAILABLE_REASONS],
          }),
      })
      .meta({
        id: 'LocalUnavailableBrainAvailability',
        description: 'The brain cannot be opened.',
      }),
    z
      .object({
        kind: z
          .literal('unchecked')
          .meta({ description: 'The app could not confirm whether the brain can open.' }),
      })
      .meta({
        id: 'LocalUncheckedBrainAvailability',
        description:
          'The app could not check the folder or read its local record in time. Availability is unknown.',
      }),
  ]),
  {
    id: 'LocalBrainAvailability',
    description: 'Whether the brain can be opened from this computer.',
  },
);

export type LocalBrainAvailability = z.infer<typeof LocalBrainAvailabilitySchema>;

const LocalBrainIdSchema = z.string().min(1);

export const LocalListedBrainSchema = z
  .object({
    id: LocalBrainIdSchema.meta({
      description:
        'Permanent ID for opening this local brain. It stays the same if the folder moves or changes names.',
    }),
    name: z.string().meta({ description: 'Brain display name.' }),
    description: z.string().default('').meta({
      description:
        'One-line summary of the brain’s contents. Empty if unset or if the app cannot read the local record.',
    }),
    lastOpenedAt: timestampSchema('When you last opened the brain.').nullable().meta({
      description:
        'Last time you opened the brain, in ISO 8601 UTC. Returns `null` if unknown or the local record is unreadable.',
    }),
    createdAt: timestampSchema('When the brain was created on this computer.').nullable().meta({
      description:
        'Creation time of the local record, in ISO 8601 UTC. Returns `null` if the record is unreadable.',
    }),
    folder: z.string().nullable().meta({
      description:
        'Last known folder path for display, or `null` if the local record is unreadable.',
    }),
    availability: LocalBrainAvailabilitySchema,
  })
  .meta({ id: 'LocalListedBrain', description: 'A brain stored in a folder on this computer.' });

export type LocalListedBrain = z.infer<typeof LocalListedBrainSchema>;

export const LocalBrainsSchema = z.object({
  items: z.array(LocalListedBrainSchema).meta({
    description: 'Local folder brains sorted by `id`. Excludes brains moved to the cloud.',
  }),
  nextCursor: NextCursorSchema,
  totalCount: ListTotalCountSchema,
});

export type LocalBrains = z.infer<typeof LocalBrainsSchema>;

export const LocalBrainsQuerySchema = z.strictObject({
  cursor: CursorSchema,
  limit: LimitSchema,
  includeTotalCount: IncludeTotalCountSchema,
});

export const listLocalBrains = procedure(
  {
    method: 'GET',
    path: LOCAL_BRAINS_PATH,
    operationId: 'local_brains_list',
    summary: 'List local brains',
    description:
      'Lists local brains, including imports in progress, without sign-in. Excludes brains moved to Cloud.\n\nThe first page refreshes the list. Later pages may be 30 seconds old. The `brains` event signals arrivals, removals and server starts or stops. An incomplete folder check sets `availability.kind` to `unchecked`. A listing failure returns `500`.',
    tags: ['Brains'],
  },
  {
    defaultOrder: { kind: 'fields', keys: [{ field: 'id', direction: 'asc' }] },
    permission: localEndpoint(),
    stability: 'stable',
    effect: 'read',
    pagination: PAGE_PAGINATION,
  },
)
  .errors({ INTERNAL_SERVER_ERROR: {} })
  .input(LocalBrainsQuerySchema)
  .output(LocalBrainsSchema);

const LocalBrainPathSchema = z.strictObject({
  brainId: LocalBrainIdSchema.meta({
    description: 'The `id` of a brain on this computer. Accepts an ID only (not an alias).',
  }),
});

export const getLocalBrain = procedure(
  {
    method: 'GET',
    path: LOCAL_BRAIN_PATH,
    operationId: 'local_brains_get',
    summary: 'Get a local brain',
    description:
      'Returns one brain stored in a folder on this computer, as the list shows it. A brain not on this computer, or moved to the cloud, returns `404`.',
    tags: ['Brains'],
  },
  { permission: localEndpoint(), stability: 'stable', effect: 'read' },
)
  .errors({
    NOT_FOUND: errorWithProblemTypeOnly(NotFoundResourceSchema),
    INTERNAL_SERVER_ERROR: {},
  })
  .input(LocalBrainPathSchema)
  .output(LocalListedBrainSchema);

export const LocalBrainDeleteQuerySchema = z.strictObject({
  moveFolderToTrash: booleanQuery.default(false).meta({
    description: 'Move the brain’s folder to the system Trash. Leave unset to keep the folder.',
  }),
});

export const LocalBrainDeleteInputSchema = z.strictObject({
  params: LocalBrainPathSchema,
  query: LocalBrainDeleteQuerySchema.optional(),
  headers: detailedInputHeaders,
  body: z.undefined().optional(),
});

export const LocalDeletedBrainFolderSchema = z
  .object({
    path: z.string().min(1).meta({ description: 'Absolute path of the folder.' }),
    outcome: responseEnum(BRAIN_DELETE_FOLDER_OUTCOMES, {
      description:
        '`kept` leaves the folder in place. `moved_to_trash` confirms a move to the system Trash. `already_gone` means the recorded path was missing. `unconfirmed` means the folder’s identity or location could not be verified.',
    }),
  })
  .meta({
    id: 'LocalDeletedBrainFolder',
    description: 'The brain’s folder and what was done with it.',
  });

export const LocalBrainDeletedSchema = z
  .object({
    brainId: LocalBrainIdSchema.meta({ description: 'ID of the deleted brain.' }),
    folder: LocalDeletedBrainFolderSchema.nullable().meta({
      description: 'The brain’s folder, or `null` when this computer knows of none.',
    }),
  })
  .meta({ id: 'LocalBrainDeleted', description: 'The deleted brain.' });

export type LocalBrainDeleted = z.infer<typeof LocalBrainDeletedSchema>;

export const LOCAL_BRAIN_DELETE_CONFLICT_CODES = [
  'CONCURRENT_OPERATION',
  'CLOUD_MOVE_INCOMPLETE',
  'CLOUD_MOVE_STATUS_UNKNOWN',
  'FOLDER_NOT_CONFIRMED',
  'BRAIN_NOT_STOPPED',
  'TRASH_REFUSED',
  'TRASH_UNAVAILABLE',
] as const;

export type LocalBrainDeleteConflictCode = (typeof LOCAL_BRAIN_DELETE_CONFLICT_CODES)[number];

export const deleteLocalBrain = procedure(
  {
    method: 'DELETE',
    inputStructure: 'detailed',
    path: LOCAL_BRAIN_PATH,
    operationId: 'local_brains_delete',
    summary: 'Delete a local brain',
    description:
      'Removes the brain from this computer and tries to delete its local store and settings. Backups, logs and files that could not be removed may remain. Keeps the folder unless you pass `moveFolderToTrash=true` in the query. Omit the request body. `BRAIN_NOT_DELETED` tells you whether the folder moved. For `WRITE_OUTCOME_UNKNOWN`, check the brain list before retrying. If you requested a move, also check the folder and the Trash.',
    tags: ['Brains'],
  },
  { permission: localEndpoint(), stability: 'stable', effect: 'delete' },
)
  .errors({
    BAD_REQUEST: { data: BadRequestDetailsSchema.optional() },
    NOT_FOUND: errorWithProblemTypeOnly(NotFoundResourceSchema),
    ...causes(...LOCAL_BRAIN_DELETE_CONFLICT_CODES, 'BRAIN_NOT_DELETED', 'WRITE_OUTCOME_UNKNOWN'),
  })
  .input(LocalBrainDeleteInputSchema)
  .output(LocalBrainDeletedSchema);

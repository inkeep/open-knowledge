import { z } from 'zod';
import { procedure } from '../public-api/define.ts';
import { IncludeTotalCountSchema, ListTotalCountSchema } from '../public-api/list-count.ts';
import { closedResponseUnion } from '../public-api/response-union.ts';
import {
  CursorSchema,
  LimitSchema,
  NextCursorSchema,
  PAGE_PAGINATION,
} from '../public-api/schemas.ts';
import { timestampSchema } from '../public-api/timestamps.ts';
import { localEndpoint } from './admission.ts';

export const LOCAL_BRAINS_PATH = '/v1/local/brains';

export const LOCAL_BRAIN_UNAVAILABLE_REASONS = [
  'folder-missing',
  'newer-version',
  'damaged',
] as const;

export type LocalBrainUnavailableReason = (typeof LOCAL_BRAIN_UNAVAILABLE_REASONS)[number];

export const LocalBrainAvailabilitySchema = closedResponseUnion(
  z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('available') }).meta({
      id: 'LocalAvailableBrainAvailability',
      description: 'The brain can be opened.',
    }),
    z.object({ kind: z.literal('setting_up') }).meta({
      id: 'LocalSettingUpBrainAvailability',
      description: 'The initial import is reading or checking files. You can open the brain now.',
    }),
    z.object({ kind: z.literal('setup_incomplete') }).meta({
      id: 'LocalSetupIncompleteBrainAvailability',
      description:
        'The initial import stopped early or failed its file check. You can still open the brain.',
    }),
    z
      .object({
        kind: z.literal('unavailable'),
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
    z.object({ kind: z.literal('unknown') }).meta({
      id: 'LocalUnknownBrainAvailability',
      description:
        'The app could not check the folder or read its local record in time. Availability is unknown.',
    }),
  ]),
  { description: 'Whether the brain can be opened from this computer.' },
);

export type LocalBrainAvailability = z.infer<typeof LocalBrainAvailabilitySchema>;

const LocalBrainIdSchema = z.string().min(1);

export const LocalListedBrainSchema = z.object({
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
    description: 'Last known folder path for display, or `null` if the local record is unreadable.',
  }),
  availability: LocalBrainAvailabilitySchema,
});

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
      'Lists brains stored in folders on this computer, including those still importing. Excludes brains moved to the cloud. No sign-in is required.\n\nThe first page refreshes the list. Later pages can use results up to 30 seconds old. Restart from the first page to see changes. The event stream sends `brains` when a brain appears or disappears or its server starts or stops. An incomplete check returns `500`.',
    tags: ['Brains'],
  },
  {
    defaultOrder: { kind: 'fields', keys: [{ field: 'id', direction: 'asc' }] },
    permission: localEndpoint(),
    stability: 'beta',
    effect: 'read',
    pagination: PAGE_PAGINATION,
  },
)
  .input(LocalBrainsQuerySchema)
  .output(LocalBrainsSchema);

import * as z from 'zod';
import { type OpenEnum, responseEnum } from '../response-enum.ts';

export const ByteCountSchema = z.int().positive();

export const UsedBytesSchema = z.int().nonnegative().meta({
  description: 'Storage used by the brain in bytes, excluding assets.',
});

const CAPACITY_NOTICE_STATES = ['near_full', 'full'] as const;

export type KnownCapacityNoticeState = (typeof CAPACITY_NOTICE_STATES)[number];

export type CapacityNoticeState = OpenEnum<KnownCapacityNoticeState>;

const CapacityNoticeStateSchema: z.ZodType<CapacityNoticeState, KnownCapacityNoticeState> =
  responseEnum(CAPACITY_NOTICE_STATES, {
    description:
      'Storage status of the brain’s database. A `full` brain may reject writes. Treat an unknown status as a warning and follow `message`.',
  });

export const CapacityNoticeSchema = z
  .object({
    state: CapacityNoticeStateSchema,
    usedBytes: UsedBytesSchema,
    stopBytes: ByteCountSchema.meta({
      description:
        'The size at which the brain becomes `full`. A `full` brain leaves `full` only once `usedBytes` drops below `resumeBelowBytes`, so it can be `full` below this size.',
    }),
    resumeBelowBytes: ByteCountSchema.meta({
      description:
        'Usage must fall below this size to leave the current state. A full brain can return to `near_full` or directly to `ok` if usage falls below both thresholds.',
    }),
    message: z.string().meta({
      description: 'Storage warning and recommended action for the user.',
    }),
  })
  .meta({
    id: 'CapacityNotice',
    description:
      'Storage warning for a brain that is `near_full` or `full`. For a Cloud brain’s storage at any time, read `usage.databaseStorage` from `brains_get` with `includeUsage`, which can lag the brain by up to an hour.',
  });

export type CapacityNotice = z.infer<typeof CapacityNoticeSchema>;

export type CapacityNoticeAnswer = z.input<typeof CapacityNoticeSchema>;

function isKnownCapacityState(state: string): state is KnownCapacityNoticeState {
  return CAPACITY_NOTICE_STATES.some((known) => known === state);
}

export function knownCapacityNotice(notice: CapacityNotice): CapacityNoticeAnswer | undefined {
  const { state } = notice;
  return isKnownCapacityState(state) ? { ...notice, state } : undefined;
}

export const CAPACITY_NOTICE_DESCRIPTION =
  'Storage warning and recommended action. Omitted when storage is `ok` or you can access only shared documents.';

const STORAGE_FULL_CAPACITY_DESCRIPTION =
  'Storage details and recommended action for `storage_full`. If you can access only shared documents, the error still includes `retryable: false` but omits these details.';

export const StorageFullCapacitySchema = CapacityNoticeSchema.optional().meta({
  description: STORAGE_FULL_CAPACITY_DESCRIPTION,
});

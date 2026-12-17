import * as z from 'zod';
import { agentIdentityFields, summaryField } from '../schemas/api/_shared.ts';
import { ERROR_PAGES_URL } from './errors/names.ts';
import { problemTypeField } from './errors/problem-type-field.ts';
import { StorageFullCapacitySchema } from './families/capacity.ts';

export const WriteOutcomeUnknownSchema = z
  .object({
    reason: z.literal('write_outcome_unknown').meta({
      description: 'The server could not confirm whether the change took effect.',
    }),
  })
  .extend(problemTypeField)
  .meta({
    id: 'WriteOutcomeUnknown',
    description: 'The write may have succeeded. Check the current state before retrying.',
  });

const BRAIN_REFUSAL_REASONS = [
  'invalid_request',
  'reserved_name',
  'invalid_frontmatter',
  'not_found',
  'already_exists',
  'in_conflict',
  'conflict',
  'stale_write',
  'document_removed',
  'config_not_writable',
  'out_of_scope',
  'url_not_allowed',
  'history_unavailable',
  'storage_error',
  'storage_full',
  'too_many_sessions',
  'unavailable',
] as const;

export type BrainRefusalReason = (typeof BRAIN_REFUSAL_REASONS)[number];

export { RefusalProblemTypeSchema } from './errors/problem-type-field.ts';

import { RefusalProblemTypeSchema, withErrorList } from './errors/problem-type-field.ts';

export const RetryableSchema = z.boolean().meta({
  description: 'Whether the same request can succeed on retry. Follow `Retry-After` if present.',
});

const BRAIN_REFUSAL_REASON_DESCRIPTION = `Why the request was refused; the [error list](${ERROR_PAGES_URL}) explains its \`type\`. Do not repeat \`stale_write\` (read again, apply what remains) or \`document_removed\` (\`detail\` says where the content went).`;

export const OPERATION_REFUSAL_REASON_DESCRIPTION = `Why the operation was refused; the [error list](${ERROR_PAGES_URL}) explains its \`type\`. Follow \`committed\` and \`retryable\`. \`git_operation\` without \`Retry-After\` waits for a person to do what the message says, such as finishing a Git operation.`;

export const REFUSAL_PROBLEM_TYPE = withErrorList(
  "The refusal's problem type, a URN naming its cause more precisely than `reason`. When it is absent or unknown, use `reason`.",
);

export const BrainRequestRefusalSchema = z
  .object({
    reason: z.enum(BRAIN_REFUSAL_REASONS).meta({ description: BRAIN_REFUSAL_REASON_DESCRIPTION }),
    type: RefusalProblemTypeSchema.optional().meta({ description: REFUSAL_PROBLEM_TYPE }),
    detail: z.string().optional().meta({ description: 'How to resolve the error.' }),
    committed: z.boolean().optional().meta({
      description:
        'If `true`, the server saved some or all of the changes before the error. Do not repeat the request. If `false`, no changes were applied.',
    }),
    file: z.string().optional().meta({
      description: 'Path of the affected file relative to the brain.',
    }),
    retryAfterSeconds: z.number().int().nonnegative().optional().meta({
      description: 'Seconds to wait before retrying.',
    }),
    retryable: RetryableSchema.optional(),
    capacity: StorageFullCapacitySchema,
  })
  .meta({
    id: 'BrainRequestRefusal',
    description: 'Details about a failed request and how to recover.',
  });
export type BrainRequestRefusalAnswer = z.input<typeof BrainRequestRefusalSchema>;

type BodyAttributionField = Exclude<keyof typeof agentIdentityFields, 'agentId' | 'agentName'>;

const IDENTITY_SHORTENED = 'Longer values are shortened to 128 characters.';

export const WriteAttributionShape = {
  summary: summaryField.meta({
    description:
      'Brief summary of the change shown in the brain’s history. Longer summaries are shortened to 80 characters.',
  }),
  colorSeed: agentIdentityFields.colorSeed.meta({
    description: `Seed for the color that marks the agent in the editor. ${IDENTITY_SHORTENED}`,
  }),
  clientName: agentIdentityFields.clientName.meta({
    description: `Name of the agent client. ${IDENTITY_SHORTENED}`,
  }),
  clientVersion: agentIdentityFields.clientVersion.meta({
    description: `Version of the agent client. ${IDENTITY_SHORTENED}`,
  }),
  label: agentIdentityFields.label.meta({
    description: `Label for the agent session. ${IDENTITY_SHORTENED}`,
  }),
} satisfies Record<'summary' | BodyAttributionField, z.ZodType>;

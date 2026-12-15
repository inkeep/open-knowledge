import * as z from 'zod';
import { CLOUD_EMAIL_CODE_LENGTH } from './constants/cloud.ts';
import { BrainRoleSchema } from './public-api/brain-permissions.ts';
import {
  BILLING_NOT_CONFIGURED_REASON,
  BRAIN_ACCESS_BLOCKED_REASON,
  WORKSPACE_DELETION_LIMIT_REASON,
  WORKSPACE_ROLES,
} from './public-api-values.ts';

export const ACCOUNT_DELETION_ROUTES = {
  preview: { method: 'GET', path: '/v1/me/deletion/preview' },
  sendCode: { method: 'POST', path: '/v1/me/deletion/code' },
  request: { method: 'POST', path: '/v1/me/deletion' },
} as const;

const ACCOUNT_DELETION_REFUSAL_CODES = [
  'forbidden',
  'account_deletion_blocked',
  'rate_limited',
  'email_unavailable',
  'invalid_code',
  'too_many_attempts',
  'code_expired',
  'preview_changed',
  'busy',
] as const;

export type AccountDeletionRefusalCode = (typeof ACCOUNT_DELETION_REFUSAL_CODES)[number];

export function isAccountDeletionRefusalCode(value: unknown): value is AccountDeletionRefusalCode {
  return ACCOUNT_DELETION_REFUSAL_CODES.some((code) => code === value);
}

const WorkspaceReferenceSchema = z.object({ workspaceId: z.string(), name: z.string() });

export type AccountDeletionWorkspaceReference = z.infer<typeof WorkspaceReferenceSchema>;

const AccountDeletionBlockerSchema = z.union([
  z.object({
    reason: z.literal(WORKSPACE_DELETION_LIMIT_REASON),
    maximum: z.number(),
    scope: z.literal('personal_workspace'),
    workspace: WorkspaceReferenceSchema,
  }),
  z.object({ reason: z.literal('busy') }),
  z.object({ reason: z.literal('billing_unreadable'), workspace: WorkspaceReferenceSchema }),
  z.object({
    reason: z.literal(BILLING_NOT_CONFIGURED_REASON),
    workspace: WorkspaceReferenceSchema,
  }),
]);

export type AccountDeletionBlockerBody = z.infer<typeof AccountDeletionBlockerSchema>;

const UnrecognizedBlockerSchema = z
  .object({ reason: z.string() })
  .transform(({ reason }) => ({ reason: 'unrecognized' as const, receivedReason: reason }));

const ACCOUNT_DELETION_LEAVING_ROLES = ['owner', 'admin', 'member', 'guest'] as const;

const WorkspaceDeletionBlockerSchema = z.union([
  z.object({ reason: z.literal(WORKSPACE_DELETION_LIMIT_REASON), maximum: z.number() }),
  z.object({ reason: z.literal(BRAIN_ACCESS_BLOCKED_REASON) }),
  z.object({ reason: z.literal('changes_pending') }),
  z.object({ reason: z.literal('setup_unfinished') }),
  z.object({ reason: z.literal('billing_unreadable') }),
  z.object({ reason: z.literal(BILLING_NOT_CONFIGURED_REASON) }),
]);

export type AccountDeletionWorkspaceDeletionBlockerBody = z.infer<
  typeof WorkspaceDeletionBlockerSchema
>;

const SubscriptionSchema = z
  .object({
    planId: z.string().nullable(),
    planName: z.string().nullable(),
    status: z.string(),
  })
  .nullable();

function previewSchema<Blocker extends z.ZodType, DeletionBlocker extends z.ZodType>(
  blocker: Blocker,
  deletionBlocker: DeletionBlocker,
) {
  return z.object({
    digest: z.string(),
    email: z.string(),
    deleteAfter: z.string(),
    blockers: z.array(blocker),
    personalWorkspaces: z.array(
      z.object({
        workspaceId: z.string(),
        name: z.string(),
        brains: z.array(z.object({ brainId: z.string(), name: z.string() })),
        subscription: SubscriptionSchema,
      }),
    ),
    soleOwnedWorkspaces: z.array(
      WorkspaceReferenceSchema.extend({
        subscription: SubscriptionSchema,
        brainCount: z.number().int().nonnegative().default(0),
        deletionBlocker: deletionBlocker.nullable(),
      }),
    ),
    workspaceMembers: z.array(
      z.object({
        workspaceId: z.string(),
        members: z.array(
          z.object({
            userId: z.string(),
            name: z.string(),
            email: z.string(),
            image: z.string().nullable().default(null),
            role: z.enum(WORKSPACE_ROLES),
          }),
        ),
      }),
    ),
    deletedBrains: z.array(
      z.object({
        brainId: z.string(),
        name: z.string(),
        workspaceId: z.string(),
        workspaceName: z.string(),
        people: z.array(z.object({ userId: z.string(), role: BrainRoleSchema })),
      }),
    ),
    leavingWorkspaces: z.array(
      WorkspaceReferenceSchema.extend({ role: z.enum(ACCOUNT_DELETION_LEAVING_ROLES) }),
    ),
    billingContactWorkspaces: z.array(WorkspaceReferenceSchema),
  });
}

const AccountDeletionPreviewBodySchema = previewSchema(
  AccountDeletionBlockerSchema,
  WorkspaceDeletionBlockerSchema,
);

export type AccountDeletionPreviewBody = z.input<typeof AccountDeletionPreviewBodySchema>;

export const AccountDeletionPreviewSchema = previewSchema(
  z.union([AccountDeletionBlockerSchema, UnrecognizedBlockerSchema]),
  z.union([WorkspaceDeletionBlockerSchema, UnrecognizedBlockerSchema]),
);

export type AccountDeletionPreview = z.output<typeof AccountDeletionPreviewSchema>;

export type AccountDeletionBlocker = AccountDeletionPreview['blockers'][number];

export type AccountDeletionWorkspaceDeletionBlocker = NonNullable<
  AccountDeletionPreview['soleOwnedWorkspaces'][number]['deletionBlocker']
>;

export const AccountDeletionCodeSentSchema = z.object({ expiresAt: z.string() });

export type AccountDeletionCodeSentBody = z.input<typeof AccountDeletionCodeSentSchema>;

const ChoiceIdSchema = z.string().min(1).max(128);

const MAXIMUM_CHOICES = 256;

const AccountDeletionWorkspaceChoiceSchema = z.discriminatedUnion('action', [
  z.strictObject({
    workspaceId: ChoiceIdSchema,
    action: z.literal('hand_over'),
    newOwnerId: ChoiceIdSchema,
  }),
  z.strictObject({ workspaceId: ChoiceIdSchema, action: z.literal('delete') }),
]);

export type AccountDeletionWorkspaceChoice = z.infer<typeof AccountDeletionWorkspaceChoiceSchema>;

const AccountDeletionBrainHandoverSchema = z.strictObject({
  brainId: ChoiceIdSchema,
  newOwnerId: ChoiceIdSchema,
});

export type AccountDeletionBrainHandover = z.infer<typeof AccountDeletionBrainHandoverSchema>;

export const AccountDeletionRequestSchema = z.strictObject({
  code: z.string().length(CLOUD_EMAIL_CODE_LENGTH).regex(/^\d+$/),
  digest: z.string().min(1).max(128),
  workspaces: z.array(AccountDeletionWorkspaceChoiceSchema).max(MAXIMUM_CHOICES).default([]),
  brains: z.array(AccountDeletionBrainHandoverSchema).max(MAXIMUM_CHOICES).default([]),
});

export type AccountDeletionRequestBody = z.input<typeof AccountDeletionRequestSchema>;

const AccountDeletionAcceptedSchema = z.object({
  deletionId: z.string(),
  requestedAt: z.string(),
  deleteAfter: z.string(),
});

export type AccountDeletionAcceptedBody = z.input<typeof AccountDeletionAcceptedSchema>;

export const AccountDeletionRefusalSchema = z.object({
  code: z.string(),
  preview: z.unknown().optional(),
  retryAt: z.string().optional(),
});

type AccountDeletionRefusalInput = z.input<typeof AccountDeletionRefusalSchema>;

export type AccountDeletionRefusalBody = {
  readonly [Field in keyof AccountDeletionRefusalInput]: Field extends 'code'
    ? AccountDeletionRefusalCode
    : Field extends 'preview'
      ? AccountDeletionPreviewBody
      : AccountDeletionRefusalInput[Field];
};

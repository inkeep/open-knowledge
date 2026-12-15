import * as z from 'zod';
import { BrainAccessLimitSchema, BrainRevisionSchema } from './brain-permissions.ts';
import { StableDocumentIdSchema } from './file-entry.ts';

export const DocumentPermissionSchema = z.enum([
  'can_view',
  'can_edit',
  'can_comment',
  'can_share',
]);
export type DocumentPermission = z.infer<typeof DocumentPermissionSchema>;

export const DocumentAuthorizationDecisionSchema = z.discriminatedUnion('allowed', [
  z.strictObject({
    scope: z.literal('documents'),
    projectId: z.string().min(1),
    documentId: StableDocumentIdSchema,
    allowed: z.literal(false),
  }),
  z.strictObject({
    scope: z.literal('documents'),
    projectId: z.string().min(1),
    documentId: StableDocumentIdSchema,
    allowed: z.literal(true),
    authorizationRevision: BrainRevisionSchema,
    capabilities: z
      .object({
        canView: z.literal(true).meta({ description: 'Can read this file.' }),
        canEdit: z.boolean().default(false).meta({ description: 'Can edit this file’s content.' }),
        canComment: z
          .boolean()
          .default(false)
          .meta({ description: 'Can read and write comments on this file.' }),
        canShare: z
          .boolean()
          .default(false)
          .meta({ description: 'Can manage sharing for this file.' }),
      })
      .meta({
        description: 'Ignore unknown permissions and treat missing ones as denied.',
      }),
    accessLimit: BrainAccessLimitSchema.optional(),
  }),
]);
export type DocumentAuthorizationDecision = z.infer<typeof DocumentAuthorizationDecisionSchema>;

import * as z from 'zod';
import { AccessCurrentEtagSchema, accessEtagSchema } from './access-etag.ts';
import { BRAIN_AUDIENCES, BrainAudienceSchema } from './brain-permissions.ts';
import { BrainPathIdSchema } from './contract-shared.ts';
import { procedure } from './define.ts';
import { BRAIN_ACCESS_CAUSES } from './errors/causes/brain-access.ts';
import { causes } from './errors/causes/index.ts';
import { brainRelationAction } from './permission.ts';
import { VERSION_IF_MATCH_HEADER } from './request-headers.ts';
import { responseEnum } from './response-enum.ts';
import {
  BrainIdSchema,
  BrainMemberRoleSchema,
  brainAssignments,
  UserIdSchema,
  WorkspaceIdSchema,
} from './schemas.ts';

const audienceIfMatch = accessEtagSchema(
  'The `etag` from `brains_audience_get`, or from the last `brains_audience_update` reply, including the double quotes. If access changed, review the audience again before trying again.',
);

const inheritedMembers = z.array(z.object({ userId: UserIdSchema })).max(1000);

export const BrainAudienceAccessSchema = z
  .object({
    brainId: BrainIdSchema,
    audience: responseEnum(BRAIN_AUDIENCES, {
      description:
        'Team gives active workspace members Editor access. Restricted uses assigned roles.',
    }),
    workspaceId: WorkspaceIdSchema.meta({
      description:
        'The workspace this audience applies to. Check it before changing who can open the brain.',
    }),
    etag: accessEtagSchema(
      'Identifies the reviewed audience, including the workspace and the members who inherit access. Send it as `ifMatch` to change the audience.',
    ),
    inheritedMembers: inheritedMembers.meta({
      description:
        'Active workspace members who inherit access without an assigned brain role. Reflects the saved audience, even while access changes take effect. Empty for Restricted.',
    }),
  })
  .meta({
    id: 'BrainAudienceAccess',
    description:
      'The saved audience of a brain and the workspace members who inherit access under it.',
  });

export const getBrainAudience = procedure(
  {
    method: 'GET',
    path: '/v1/brains/{brainId}/audience',
    operationId: 'brains_audience_get',
    summary: 'Get brain audience',
    description:
      'Returns the saved audience and the workspace members who inherit access under that setting. Access changes can take a moment to apply. If the server returns `503`, follow `Retry-After`.',
  },
  {
    credentials: 'api-client',
    permission: {
      requires: brainRelationAction('can_view'),
      text: 'Requires `can_view` on the brain and `can_discover` on the workspace. Workspace Admins without brain access receive `404`.',
    },
    stability: 'stable',
    effect: 'read',
  },
)
  .errors({ NOT_FOUND: {}, ...causes('CONCURRENT_OPERATION') })
  .input(z.strictObject({ brainId: BrainPathIdSchema }))
  .output(BrainAudienceAccessSchema);

export const updateBrainAudience = procedure(
  {
    method: 'PUT',
    path: '/v1/brains/{brainId}/audience',
    operationId: 'brains_audience_update',
    summary: 'Change brain audience',
    description:
      'Switches between Team and Restricted, keeping existing roles; to Restricted, `keep` gives roles to members who would lose inherited access. Send the `etag` from `brains_audience_get` or the last update as `ifMatch`; if access changed, `412` gives the current `etag` in `data`, so review the audience before retrying. Returns the audience as `brains_audience_get` does. A `409` gives `TEAM_WORKSPACE_REQUIRED`, `MEMBERS_INELIGIBLE`, `BRAIN_ACCESS_BLOCKED` or, while a change is pending, `CONCURRENT_OPERATION`; on `503`, follow `Retry-After`.',
  },
  {
    credentials: 'api-client',
    permission: {
      requires: brainRelationAction('can_manage_owners'),
      text: 'Requires `can_manage_owners` on the brain and `can_discover` on the workspace. Only brain Owners with active workspace membership qualify, even in a read-only workspace. Without `can_view`, the API returns `404`.',
    },
    stability: 'stable',
    ifMatch: 'handler',
    headers: [VERSION_IF_MATCH_HEADER],
    effect: 'update',
    idempotent: false,
  },
)
  .errors({
    ...BRAIN_ACCESS_CAUSES,
    NOT_FOUND: {},
    PRECONDITION_FAILED: { data: AccessCurrentEtagSchema },
    ...causes(
      'TEAM_WORKSPACE_REQUIRED',
      'MEMBERS_INELIGIBLE',
      'BRAIN_ACCESS_BLOCKED',
      'MEMBER_LIMIT',
      'CONCURRENT_OPERATION',
    ),
  })
  .input(
    z.strictObject({
      brainId: BrainPathIdSchema,
      audience: BrainAudienceSchema.meta({
        description:
          'Team gives active workspace members Editor access. Restricted uses assigned roles.',
      }),
      ifMatch: audienceIfMatch,
      keep: brainAssignments(BrainMemberRoleSchema).meta({
        description:
          'Members to keep when switching to Restricted, each once with a `role`, assigned without notifications; empty removes all inherited access. Leave it empty for other changes.',
      }),
    }),
  )
  .output(BrainAudienceAccessSchema);

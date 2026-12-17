import { BRAIN_ID_ONLY_DESCRIPTION, BrainIdSchema, WorkspaceRefSchema } from './schemas.ts';

export { WorkspaceRefSchema };

export const BrainPathIdSchema = BrainIdSchema.meta({
  description: `${BRAIN_ID_ONLY_DESCRIPTION} To use aliases, use the workspace path \`/v1/workspaces/{workspaceId}/brains/{brainId}\`. Both parameters accept IDs or aliases there.`,
});

export const COMPANY_DOMAIN_MANAGERS =
  'Requires `can_update` on the workspace (Owners and Admins).';

export const RETIRED_OPERATION_ID = ['operationId'] as const;

export const ACCESS_APPLIES =
  'A successful response confirms the change. Permissions may take a moment to update.';

export const LOST_LEAVE_RESPONSE =
  'If you lose the response to `brains_leave`, check every page of `brains_members_list` with `accessFrom=brain` for your direct role. Inherited access can remain. A `404` on that check is inconclusive. Retrying can remove a newly granted role.';

export const BrainIdOrAliasSchema = BrainIdSchema.meta({
  description:
    'Brain ID or alias within the workspace, such as `handbook` in `/acme/handbook`. An exact ID takes precedence. A former alias works until another brain claims it or the brain moves to another workspace.',
});

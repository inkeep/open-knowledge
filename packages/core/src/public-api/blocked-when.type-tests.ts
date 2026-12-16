import { expectTypeOf } from 'vitest';
import { AUTHZ_PERMISSIONS as AUTHZ } from './authz-permissions.generated.ts';
import type { renameBrain, uploadFiles } from './brain/actions.ts';
import { brain } from './brain/define.ts';
import { BRAIN_RULE } from './brain/rules.ts';
import type { REASON } from './reasons.ts';
import type { createBrains, deleteWorkspace, inviteMembers } from './workspace/actions.ts';
import { workspace } from './workspace/define.ts';
import { WORKSPACE_RULE } from './workspace/rules.ts';

expectTypeOf<(typeof createBrains)['blockedWhen'][number]['reason']>().toEqualTypeOf<
  typeof REASON.workspace_read_only
>();
expectTypeOf<(typeof inviteMembers)['blockedWhen'][number]['reason']>().toEqualTypeOf<
  typeof REASON.team_workspace_required | typeof REASON.company_domain_required
>();
expectTypeOf<(typeof deleteWorkspace)['blockedWhen'][number]>().toBeNever();
expectTypeOf<(typeof uploadFiles)['blockedWhen'][number]['reason']>().toEqualTypeOf<
  typeof REASON.workspace_read_only
>();
expectTypeOf<(typeof renameBrain)['blockedWhen'][number]>().toBeNever();

workspace.action({
  permission: AUTHZ.workspace.manageBrains,
  // @ts-expect-error a brain rule cannot block a workspace action
  blockedWhen: [BRAIN_RULE.isWorkspaceUnpaid],
  limitedBy: [],
  description: 'a workspace action blocked by a brain rule',
});

workspace.action({
  permission: AUTHZ.workspace.manageBrains,
  // @ts-expect-error a rule is imported, never named by a string
  blockedWhen: ['isWorkspaceUnpaid'],
  limitedBy: [],
  description: 'a workspace action blocked by a rule name',
});

// @ts-expect-error every workspace action says which rules block it, an empty list included
workspace.action({
  permission: AUTHZ.workspace.manageBrains,
  limitedBy: [],
  description: 'a workspace action that leaves blockedWhen out',
});

brain.action({
  permission: AUTHZ.brain.rename,
  // @ts-expect-error a workspace rule cannot block a brain action
  blockedWhen: [WORKSPACE_RULE.isWorkspaceUnpaid],
  limitedBy: [],
  description: 'a brain action blocked by a workspace rule',
});

brain.action({
  permission: AUTHZ.brain.rename,
  // @ts-expect-error a rule is imported, never named by a string
  blockedWhen: ['isWorkspaceUnpaid'],
  limitedBy: [],
  description: 'a brain action blocked by a rule name',
});

// @ts-expect-error every brain action says which rules block it, an empty list included
brain.action({
  permission: AUTHZ.brain.rename,
  limitedBy: [],
  description: 'a brain action that leaves blockedWhen out',
});

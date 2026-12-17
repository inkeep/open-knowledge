import { expectTypeOf } from 'vitest';
import type { AUTHZ_PERMISSION_ROLES } from './authz-permissions.generated.ts';
import type { AuthzPermissionAction, AuthzPermissionRelation } from './authz-permissions.ts';
import type {
  BRAIN_PERMISSION_ALIASES,
  BrainActionPermission,
  BrainCapabilities,
  brainCapabilityPermissions,
} from './brain-permissions.ts';
import type {
  BrainCapabilityAction,
  BrainLimitedAction,
  UnreportedBrainPermission,
} from './capabilities.ts';
import type { READ_ONLY_CAPABILITIES } from './workspace-entitlement-state.ts';

type ModelBrainAction = Exclude<
  AuthzPermissionAction<'brain'>,
  keyof typeof BRAIN_PERMISSION_ALIASES
>;

expectTypeOf<keyof typeof BRAIN_PERMISSION_ALIASES>().toEqualTypeOf<
  'createDocuments' | 'upload' | 'import' | 'manageExistingAccess'
>();
expectTypeOf<keyof (typeof AUTHZ_PERMISSION_ROLES)['brain']>().toEqualTypeOf<
  AuthzPermissionRelation<'brain'>
>();
expectTypeOf<BrainActionPermission>().toEqualTypeOf<
  Exclude<
    AuthzPermissionRelation<'brain'>,
    'can_create_page' | 'can_upload' | 'can_import' | 'can_manage_existing_access'
  >
>();
expectTypeOf<keyof BrainCapabilities>().toEqualTypeOf<`can${Capitalize<ModelBrainAction>}`>();
expectTypeOf<keyof typeof brainCapabilityPermissions>().toEqualTypeOf<keyof BrainCapabilities>();
expectTypeOf<
  (typeof brainCapabilityPermissions)['canManageOwners']
>().toEqualTypeOf<'can_manage_owners'>();
expectTypeOf<(typeof READ_ONLY_CAPABILITIES)['canEdit']>().toEqualTypeOf<'off'>();
expectTypeOf<(typeof READ_ONLY_CAPABILITIES)['canRename']>().toEqualTypeOf<'keep'>();

type ReportedPermission = Exclude<ModelBrainAction, UnreportedBrainPermission>;

expectTypeOf<UnreportedBrainPermission>().toEqualTypeOf<'view'>();
expectTypeOf<ReportedPermission>().toExtend<BrainCapabilityAction>();
expectTypeOf<BrainCapabilityAction>().toEqualTypeOf<
  ReportedPermission | 'createDocuments' | 'upload'
>();
expectTypeOf<BrainLimitedAction>().toEqualTypeOf<'createDocuments' | 'upload' | 'import'>();

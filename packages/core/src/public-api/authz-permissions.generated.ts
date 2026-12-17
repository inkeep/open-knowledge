export const AUTHZ_PERMISSIONS = {
  brain: {
    comment: 'can_comment',
    createDocuments: 'can_create_page',
    delete: 'can_delete',
    edit: 'can_edit',
    import: 'can_import',
    manageExistingAccess: 'can_manage_existing_access',
    manageOwners: 'can_manage_owners',
    rename: 'can_rename',
    share: 'can_share',
    upload: 'can_upload',
    view: 'can_view',
  },
  workspace: {
    createBrains: 'can_create_brains',
    delete: 'can_delete',
    discover: 'can_discover',
    inviteMembers: 'can_invite_members',
    manageBilling: 'can_manage_billing',
    manageBrains: 'can_manage_brains',
    manageCompanyDomains: 'can_manage_company_domains',
    manageMembers: 'can_manage_members',
    removeOwners: 'can_remove_owners',
    update: 'can_update',
    viewAdmin: 'can_view_admin',
  },
  document: {
    comment: 'can_comment',
    delete: 'can_delete',
    edit: 'can_edit',
    share: 'can_share',
    view: 'can_view',
  },
} as const;

export const AUTHZ_PERMISSION_RELATIONS = {
  brain: [
    'can_comment',
    'can_create_page',
    'can_delete',
    'can_edit',
    'can_import',
    'can_manage_existing_access',
    'can_manage_owners',
    'can_rename',
    'can_share',
    'can_upload',
    'can_view',
  ],
  workspace: [
    'can_create_brains',
    'can_delete',
    'can_discover',
    'can_invite_members',
    'can_manage_billing',
    'can_manage_brains',
    'can_manage_company_domains',
    'can_manage_members',
    'can_remove_owners',
    'can_update',
    'can_view_admin',
  ],
  document: ['can_comment', 'can_delete', 'can_edit', 'can_share', 'can_view'],
} as const;

export const AUTHZ_PERMISSION_HOLDERS = {
  workspace: {
    can_create_brains: ['owner', 'admin', 'member'],
    can_delete: ['owner'],
    can_discover: ['owner', 'admin', 'member'],
    can_invite_members: ['owner', 'admin', 'member'],
    can_manage_billing: ['owner'],
    can_manage_brains: ['owner', 'admin'],
    can_manage_company_domains: ['owner', 'admin'],
    can_manage_members: ['owner', 'admin'],
    can_remove_owners: ['owner'],
    can_update: ['owner', 'admin'],
    can_view_admin: ['owner', 'admin'],
  },
} as const;

export const AUTHZ_PERMISSION_CONDITIONAL_HOLDERS = {
  workspace: {},
} as const;

export const AUTHZ_PERMISSION_ROLES = {
  brain: {
    can_comment: ['owner', 'editor'],
    can_create_page: ['owner', 'editor'],
    can_delete: ['owner'],
    can_edit: ['owner', 'editor'],
    can_import: ['owner', 'editor'],
    can_manage_existing_access: ['owner', 'editor'],
    can_manage_owners: ['owner'],
    can_rename: ['owner', 'editor'],
    can_share: ['owner', 'editor'],
    can_upload: ['owner', 'editor'],
    can_view: ['owner', 'editor', 'viewer'],
  },
} as const;

export type AuthzObjectType = keyof typeof AUTHZ_PERMISSIONS;

export type AuthzPermissionAction<Type extends AuthzObjectType> =
  keyof (typeof AUTHZ_PERMISSIONS)[Type];

export type AuthzPermissionRelation<Type extends AuthzObjectType> =
  (typeof AUTHZ_PERMISSIONS)[Type][AuthzPermissionAction<Type>];

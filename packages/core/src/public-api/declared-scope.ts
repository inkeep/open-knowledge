import { AUTHZ_PERMISSIONS } from './authz-permissions.generated.ts';
import type { BrainActionPermission } from './brain-permissions.ts';
import type {
  BrainActionChoice,
  DocumentCapabilityAction,
  MemberCapabilityAction,
} from './capabilities.ts';
import type { DocumentPermission } from './document-permissions.ts';
import type { PublicApiPermission, PublicApiPermissionRequirement } from './permission.ts';
import type { WorkspaceCapabilityAction, WorkspacePermission } from './workspace-capabilities.ts';

export type ScopeResource = 'workspace' | 'invitation';

export type WorkspaceActionChoice =
  | Extract<
      PublicApiPermissionRequirement,
      { readonly kind: 'action'; readonly resource: 'workspace' }
    >
  | Extract<
      PublicApiPermissionRequirement,
      { readonly kind: 'action-by-input' | 'invitation-kinds' }
    >;

export type WorkspaceScopeCheck =
  | { readonly kind: 'membership' }
  | { readonly kind: 'relation'; readonly action: WorkspaceCapabilityAction }
  | { readonly kind: 'action'; readonly requirement: WorkspaceActionChoice }
  | { readonly kind: 'member-action'; readonly action: MemberCapabilityAction };

type BrainVisibilityCheck =
  | { readonly kind: 'membership' }
  | { readonly kind: 'relation'; readonly relation: BrainActionPermission };

export type BrainScopeCheck =
  | BrainVisibilityCheck
  | { readonly kind: 'action'; readonly anyOf: BrainActionChoice }
  | { readonly kind: 'member-action'; readonly action: MemberCapabilityAction }
  | {
      readonly kind: 'owner';
      readonly identity: 'upload.uploadedBy' | 'bootstrap.initialMembership.active-owner-subject';
      readonly visibleFirst: BrainVisibilityCheck;
    };

export type DocumentScopeCheck =
  | { readonly kind: 'relation'; readonly relation: DocumentPermission }
  | { readonly kind: 'action'; readonly action: DocumentCapabilityAction }
  | { readonly kind: 'access-removal' };

export const AUDIENCES = {
  'signed-out':
    'An operation exempt from sign-in answers anyone, for the reason its exemption gives. Today that is only the invitation link preview, whose ID the invitation email carries as the secret; a made-up ID answers 404.',
  'workspace-join-list':
    'A workspace that approved your company email domain shows itself to you and lets you join before you are a member.',
  'local-only':
    'Only a server on this computer serves the route, to its own clients; no Cloud account, workspace or brain owns what it names.',
} as const;

export type Audience = keyof typeof AUDIENCES;

export type DeclaredScope =
  | {
      readonly kind: 'workspace';
      readonly from: 'workspaceId';
      readonly admitsGuests: boolean;
      readonly check: WorkspaceScopeCheck;
    }
  | {
      readonly kind: 'invitation';
      readonly from: 'invitationId';
      readonly check: WorkspaceScopeCheck;
    }
  | {
      readonly kind: 'transfer-target';
      readonly from: 'targetWorkspaceId';
      readonly check: Extract<WorkspaceScopeCheck, { readonly kind: 'relation' }>;
    }
  | { readonly kind: 'brain'; readonly from: 'brainId'; readonly check: BrainScopeCheck }
  | {
      readonly kind: 'document';
      readonly named: 'always' | 'when-documentId-given';
      readonly check: DocumentScopeCheck;
    }
  | { readonly kind: 'account' }
  | { readonly kind: 'invitation-recipient'; readonly from: 'invitationId' }
  | { readonly kind: 'audience'; readonly audience: Audience };

export type WorkspaceScope = Extract<
  DeclaredScope,
  { readonly kind: 'workspace' | 'invitation' | 'transfer-target' }
>;

export function isWorkspaceScope(scope: DeclaredScope): scope is WorkspaceScope {
  return (
    scope.kind === 'workspace' || scope.kind === 'invitation' || scope.kind === 'transfer-target'
  );
}

const ACCOUNT = { kind: 'account' } as const satisfies DeclaredScope;

const ACTION_BY_PERMISSION = Object.fromEntries(
  Object.entries(AUTHZ_PERMISSIONS.workspace).map(([action, permission]) => [permission, action]),
) as Readonly<
  Record<
    WorkspacePermission,
    WorkspaceCapabilityAction | 'discover' | 'manageBrains' | 'removeOwners'
  >
>;

export function relationCheck(relation: WorkspacePermission): WorkspaceScopeCheck {
  const action = ACTION_BY_PERMISSION[relation];
  switch (action) {
    case 'discover':
      return { kind: 'membership' };
    case 'manageBrains':
    case 'removeOwners':
      throw new Error(`No route reads the workspace relation ${relation} on its own`);
    default:
      return { kind: 'relation', action };
  }
}

function workspace(check: WorkspaceScopeCheck, admitsGuests = false): DeclaredScope {
  return { kind: 'workspace', from: 'workspaceId', admitsGuests, check };
}

function brain(check: BrainScopeCheck): DeclaredScope {
  return { kind: 'brain', from: 'brainId', check };
}

function audience(name: Audience): DeclaredScope {
  return { kind: 'audience', audience: name };
}

function visibility(
  membership: Extract<
    PublicApiPermissionRequirement,
    { readonly kind: 'brain-membership' | 'brain-relation' }
  >,
): BrainVisibilityCheck {
  return membership.kind === 'brain-membership'
    ? { kind: 'membership' }
    : { kind: 'relation', relation: membership.brain.relation };
}

function fromStoredInvitation(requirement: PublicApiPermissionRequirement): boolean {
  switch (requirement.kind) {
    case 'action':
      return (
        requirement.resource === 'workspace' &&
        requirement.workspaceFrom === 'invitation.workspaceId'
      );
    case 'invitation-kinds':
      return fromStoredInvitation(requirement.workspace);
    default:
      return false;
  }
}

export function declaredScope(permission: PublicApiPermission): DeclaredScope {
  const requires = permission.requires;
  if (requires === undefined) return audience('signed-out');
  switch (requires.kind) {
    case 'workspace-relation':
      return workspace(relationCheck(requires.requirement.relation));
    case 'workspace-brain-list':
      return workspace({ kind: 'membership' });
    case 'workspace-departure':
      return workspace({ kind: 'membership' }, true);
    case 'member-action':
      return requires.resource === 'workspace'
        ? workspace({ kind: 'member-action', action: requires.action })
        : brain({ kind: 'member-action', action: requires.action });
    case 'action':
      switch (requires.resource) {
        case 'brain':
          return brain({
            kind: 'action',
            anyOf: requires.storageLimit === 'guard' ? [requires.action] : requires.anyOf,
          });
        case 'document':
          return {
            kind: 'document',
            named: 'always',
            check: { kind: 'action', action: requires.action },
          };
        case 'workspace':
          return fromStoredInvitation(requires)
            ? {
                kind: 'invitation',
                from: 'invitationId',
                check: { kind: 'action', requirement: requires },
              }
            : workspace({ kind: 'action', requirement: requires });
        default:
          return requires satisfies never;
      }
    case 'action-by-input':
      return workspace({ kind: 'action', requirement: requires });
    case 'invitation-kinds':
      return fromStoredInvitation(requires)
        ? {
            kind: 'invitation',
            from: 'invitationId',
            check: { kind: 'action', requirement: requires },
          }
        : workspace({ kind: 'action', requirement: requires });
    case 'brain-transfer':
      return {
        kind: 'transfer-target',
        from: 'targetWorkspaceId',
        check: {
          kind: 'relation',
          action: ACTION_BY_PERMISSION[requires.target.relation] as 'createBrains',
        },
      };
    case 'brain-relation':
    case 'brain-membership':
      return brain(visibility(requires));
    case 'brain-reader':
      return brain({ kind: 'membership' });
    case 'upload-uploader':
    case 'brain-import-creator':
      return brain({
        kind: 'owner',
        identity: requires.identity,
        visibleFirst: visibility(requires.membership),
      });
    case 'document-relation':
      return {
        kind: 'document',
        named: 'always',
        check: { kind: 'relation', relation: requires.document.relation },
      };
    case 'document-comment-list':
      return {
        kind: 'document',
        named: 'always',
        check: { kind: 'relation', relation: requires.targetedDocument.relation },
      };
    case 'document-access-removal':
      return { kind: 'document', named: 'always', check: { kind: 'access-removal' } };
    case 'embedded-media-read':
      return {
        kind: 'document',
        named: 'when-documentId-given',
        check: { kind: 'relation', relation: requires.sharedDocument.relation },
      };
    case 'authenticated-account':
      return ACCOUNT;
    case 'invitation-recipient':
    case 'invitation-acceptance':
      return { kind: 'invitation-recipient', from: 'invitationId' };
    case 'company-email-domain':
      return audience('workspace-join-list');
    case 'local-server':
    case 'local-endpoint':
      return audience('local-only');
    default:
      return requires satisfies never;
  }
}

type ScopedRequirement =
  | {
      readonly kind:
        | 'workspace-relation'
        | 'workspace-brain-list'
        | 'workspace-departure'
        | 'action-by-input'
        | 'invitation-kinds'
        | 'brain-transfer';
    }
  | { readonly kind: 'action' | 'member-action'; readonly resource: 'workspace' };

export type DeclaresScope<P> = P extends { readonly requires: infer R }
  ? [R] extends [ScopedRequirement]
    ? true
    : false
  : false;

type MembershipOnlyRequirement =
  | {
      readonly kind: 'workspace-relation';
      readonly requirement: { readonly relation: 'can_discover' };
    }
  | { readonly kind: 'workspace-brain-list' | 'workspace-departure' };

export type DeclaresMemberRefusal<P> =
  DeclaresScope<P> extends true
    ? P extends { readonly requires: infer R }
      ? [R] extends [MembershipOnlyRequirement]
        ? false
        : true
      : false
    : false;

export function scopeResource(scope: DeclaredScope): ScopeResource | undefined {
  switch (scope.kind) {
    case 'invitation':
      return 'invitation';
    case 'workspace':
    case 'transfer-target':
      return 'workspace';
    case 'brain':
    case 'document':
    case 'account':
    case 'invitation-recipient':
    case 'audience':
      return undefined;
  }
}

export function scopeCanRefuseMember(scope: DeclaredScope): boolean {
  return isWorkspaceScope(scope) && scope.check.kind !== 'membership';
}

const MEMBER_REFUSED =
  'If your role lacks permission, the API returns `403`. Check `data.reasons`.';

export function scopeAnswerText(scope: DeclaredScope): string | undefined {
  const refused = scopeCanRefuseMember(scope) ? ` ${MEMBER_REFUSED}` : '';
  switch (scope.kind) {
    case 'workspace':
      return `Returns \`404\` (\`data.resource\` = \`workspace\`) if the workspace does not exist or you’re not a member${scope.admitsGuests ? ' or Guest' : ''}.${refused}`;
    case 'invitation':
      return `Returns \`404\` (\`data.resource\` = \`invitation\`) if the invitation does not exist or you’re not a member of its workspace.${refused}`;
    case 'transfer-target':
      return `Returns \`404\` (\`data.resource\` = \`workspace\`) if the target workspace does not exist or you’re not a member.${refused}`;
    case 'brain':
    case 'document':
    case 'account':
    case 'invitation-recipient':
    case 'audience':
      return undefined;
  }
}

import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import publishedLocalJson from '../../openapi/local-api.v1.json' with { type: 'json' };
import publishedJson from '../../openapi/public-api.v1.json' with { type: 'json' };
import { inlineSharedComponents } from '../openapi-components.ts';
import { publicApiContract } from './contract.ts';
import {
  type DeclaredScope,
  declaredScope,
  isWorkspaceScope,
  relationCheck,
  scopeAnswerText,
  scopeCanRefuseMember,
} from './declared-scope.ts';
import { isPublishedProcedure } from './define.ts';
import { documentOperations } from './openapi-document-builders.ts';
import { type PublicApiPermission, requirementForInput } from './permission.ts';
import { listPublicApiProcedures } from './procedures.ts';

const publishedDocument = inlineSharedComponents(publishedJson);
const publishedLocalDocument = inlineSharedComponents(publishedLocalJson);

const procedures = listPublicApiProcedures(publicApiContract);

function scopeOf(operationId: string) {
  const found = procedures.find(({ route }) => route.operationId === operationId);
  if (found === undefined) throw new Error(`No operation ${operationId}`);
  return declaredScope(found.meta.permission);
}

const SCOPED_OPERATIONS = {
  workspace: [
    'brains_create',
    'brains_list',
    'workspaces_billing_checkout_create',
    'workspaces_billing_portal_create',
    'workspaces_brainAliases_preview',
    'workspaces_companyDomains_approve',
    'workspaces_companyDomains_get',
    'workspaces_companyDomains_list',
    'workspaces_companyDomains_remove',
    'workspaces_delete',
    'workspaces_get',
    'workspaces_invitations_create',
    'workspaces_invitations_list',
    'workspaces_leave',
    'workspaces_members_get',
    'workspaces_members_list',
    'workspaces_members_remove',
    'workspaces_members_update',
    'workspaces_trial_get',
    'workspaces_trial_update',
    'workspaces_update',
  ],
  invitation: [
    'workspaces_invitations_delete',
    'workspaces_invitations_get',
    'workspaces_invitations_resend',
    'workspaces_invitations_update',
  ],
  'transfer-target': ['brains_previewTransfer', 'brains_transfer'],
} as const;

const MEMBERSHIP_ONLY = [
  'brains_list',
  'workspaces_get',
  'workspaces_leave',
  'workspaces_members_get',
  'workspaces_trial_get',
];

type PublishedOperation = {
  readonly operationId: string;
  readonly responses?: Record<string, { readonly content?: Record<string, { schema?: unknown }> }>;
};

const published = new Map(
  documentOperations(publishedDocument)
    .map((operation) => operation as PublishedOperation)
    .map((operation) => [operation.operationId, operation]),
);

function publishedPermissions(document: unknown): [string, PublicApiPermission][] {
  return documentOperations(document as { readonly paths?: Record<string, unknown> }).map(
    (operation) => {
      const { operationId, 'x-openknowledge': ok } = operation as PublishedOperation & {
        readonly 'x-openknowledge'?: { readonly permission?: PublicApiPermission };
      };
      if (ok?.permission === undefined) throw new Error(`${operationId} publishes no permission`);
      return [operationId, ok.permission];
    },
  );
}

function publishedScope(operationId: string): DeclaredScope {
  const found = publishedPermissions(publishedDocument).find(([id]) => id === operationId);
  if (found === undefined) throw new Error(`No published operation ${operationId}`);
  return declaredScope(found[1]);
}

function publishedErrorComponents(operationId: string, status: string): string[] {
  const schema = published.get(operationId)?.responses?.[status]?.content?.['application/json']
    ?.schema as { oneOf?: { $ref?: string }[]; anyOf?: { $ref?: string }[] } | undefined;
  return (schema?.oneOf ?? schema?.anyOf ?? []).flatMap(({ $ref }) =>
    $ref === undefined ? [] : [$ref],
  );
}

const components: Record<string, unknown> = publishedDocument.components.schemas;

const DOCUMENT_ID = 'https://openknowledge.invalid/public-api.v1.json';

function publishedBodyCheck(schema: unknown): (body: unknown) => boolean {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats.default(ajv);
  ajv.addFormat('starts_with', /^urn:openknowledge:error:/);
  ajv.addSchema({ $id: DOCUMENT_ID, components: publishedDocument.components });
  const validate = ajv.compile(
    JSON.parse(JSON.stringify(schema).replaceAll('"#/components/', `"${DOCUMENT_ID}#/components/`)),
  );
  return (body) => validate(body) === true;
}

function component(ref: string): unknown {
  const seen = new Set<string>();
  const expand = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(expand);
    if (typeof node !== 'object' || node === null) return node;
    const target = '$ref' in node && typeof node.$ref === 'string' ? node.$ref : undefined;
    if (target !== undefined && !seen.has(target)) {
      seen.add(target);
      return { $ref: target, resolved: expand(components[target.split('/').pop() ?? '']) };
    }
    return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, expand(value)]));
  };
  return expand({ $ref: ref });
}

describe('a route declares its scope through its required permission', () => {
  it('reads a workspace relation as membership for can_discover and as the matching action otherwise', () => {
    expect(scopeOf('workspaces_members_get')).toEqual({
      kind: 'workspace',
      from: 'workspaceId',
      admitsGuests: false,
      check: { kind: 'membership' },
    });
    expect(scopeOf('workspaces_brainAliases_preview')).toMatchObject({
      check: { kind: 'relation', action: 'createBrains' },
    });
  });

  it('reads the invitation list as membership with sender=me and as the manageMembers relation with sender left out', () => {
    const scope = scopeOf('workspaces_invitations_list');
    expect(scope).toMatchObject({
      kind: 'workspace',
      from: 'workspaceId',
      admitsGuests: false,
      check: { kind: 'action', requirement: { kind: 'action-by-input', input: 'sender' } },
    });
    if (scope.kind !== 'workspace' || scope.check.kind !== 'action') throw new Error('unscoped');
    const { requirement } = scope.check;
    if (requirement.kind !== 'action-by-input') throw new Error('not chosen by input');
    const checkFor = (sender: unknown) => {
      const chosen = requirementForInput(requirement, sender);
      return chosen.kind === 'workspace-relation'
        ? relationCheck(chosen.requirement.relation)
        : chosen;
    };
    expect(checkFor('me')).toEqual({ kind: 'membership' });
    expect(checkFor(undefined)).toEqual({ kind: 'relation', action: 'manageMembers' });
  });

  it('reads the member list as membership for status active and as the viewAdmin relation for removed and all, with no requirement for any other value', () => {
    const scope = scopeOf('workspaces_members_list');
    expect(scope).toMatchObject({
      kind: 'workspace',
      from: 'workspaceId',
      admitsGuests: false,
      check: { kind: 'action', requirement: { kind: 'action-by-input', input: 'status' } },
    });
    if (scope.kind !== 'workspace' || scope.check.kind !== 'action') throw new Error('unscoped');
    const { requirement } = scope.check;
    if (requirement.kind !== 'action-by-input') throw new Error('not chosen by input');
    expect(requirement.whenAbsent).toBeUndefined();
    const checkFor = (status: unknown) => {
      const chosen = requirementForInput(requirement, status);
      return chosen.kind === 'workspace-relation'
        ? relationCheck(chosen.requirement.relation)
        : chosen;
    };
    expect(checkFor('active')).toEqual({ kind: 'membership' });
    for (const status of ['removed', 'all'])
      expect(checkFor(status), status).toEqual({ kind: 'relation', action: 'viewAdmin' });
    for (const status of [undefined, 'unknown', 'toString'])
      expect(() => checkFor(status), String(status)).toThrow(/No workspace requirement/);
  });

  it('chooses the invitation capability by role, which validation defaults to member', () => {
    const scope = scopeOf('workspaces_invitations_create');
    if (scope.kind !== 'workspace' || scope.check.kind !== 'action') throw new Error('unscoped');
    const { requirement } = scope.check;
    if (requirement.kind !== 'invitation-kinds') throw new Error('not an invitation');
    const byRole = requirement.workspace;
    if (byRole.kind !== 'action-by-input') throw new Error('not chosen by input');
    expect(byRole.input).toBe('role');
    const actionFor = (role: unknown) => {
      const chosen = requirementForInput(byRole, role);
      return chosen.kind === 'action' ? chosen.action : chosen.kind;
    };
    expect(actionFor('admin')).toBe('manageMembers');
    expect(actionFor('member')).toBe('inviteMembers');
    expect(() => actionFor(undefined)).toThrow(/No workspace requirement/);
  });

  it('admits guests only where the route says a guest may act, leaving the workspace', () => {
    expect(scopeOf('workspaces_leave')).toMatchObject({ admitsGuests: true });
    expect(scopeOf('workspaces_invitations_list')).toMatchObject({ admitsGuests: false });
  });

  it('takes the workspace of a stored invitation for the invitation writes, and the target workspace for a transfer', () => {
    expect(scopeOf('workspaces_invitations_delete')).toMatchObject({
      kind: 'invitation',
      from: 'invitationId',
    });
    expect(scopeOf('workspaces_invitations_create')).toMatchObject({
      kind: 'workspace',
      check: { kind: 'action' },
    });
    expect(scopeOf('brains_transfer')).toEqual({
      kind: 'transfer-target',
      from: 'targetWorkspaceId',
      check: { kind: 'relation', action: 'createBrains' },
    });
  });

  it('reads a brain requirement as a brain scope, checking an uploader or import creator only once the brain is visible', () => {
    expect(scopeOf('brains_get')).toEqual({
      kind: 'brain',
      from: 'brainId',
      check: { kind: 'membership' },
    });
    expect(scopeOf('brains_usage_documents_get')).toEqual(scopeOf('brains_get'));
    expect(scopeOf('workspaces_brains_get')).toEqual(scopeOf('brains_get'));
    expect(scopeOf('brains_members_list')).toEqual({
      kind: 'brain',
      from: 'brainId',
      check: { kind: 'relation', relation: 'can_view' },
    });
    expect(scopeOf('brains_members_update')).toEqual({
      kind: 'brain',
      from: 'brainId',
      check: { kind: 'member-action', action: 'changeRole' },
    });
    expect(scopeOf('brains_documents_create')).toMatchObject({
      kind: 'brain',
      check: { kind: 'action', anyOf: ['createDocuments'] },
    });
    expect(scopeOf('brains_files_import')).toMatchObject({
      kind: 'brain',
      check: { kind: 'action', anyOf: ['createDocuments', 'upload'] },
    });
    expect(scopeOf('brains_uploads_complete')).toEqual({
      kind: 'brain',
      from: 'brainId',
      check: {
        kind: 'owner',
        identity: 'upload.uploadedBy',
        visibleFirst: { kind: 'relation', relation: 'can_edit' },
      },
    });
    expect(publishedScope('brains_imports_register')).toEqual({
      kind: 'brain',
      from: 'brainId',
      check: {
        kind: 'owner',
        identity: 'bootstrap.initialMembership.active-owner-subject',
        visibleFirst: { kind: 'relation', relation: 'can_edit' },
      },
    });
  });

  it('reads a document requirement as a document scope, named by every document route and by embedded media only when the request gives a documentId', () => {
    expect(scopeOf('brains_documents_get')).toEqual({
      kind: 'document',
      named: 'always',
      check: { kind: 'relation', relation: 'can_view' },
    });
    expect(scopeOf('brains_documents_content_write')).toEqual({
      kind: 'document',
      named: 'always',
      check: { kind: 'action', action: 'edit' },
    });
    expect(scopeOf('brains_documents_access_remove')).toEqual({
      kind: 'document',
      named: 'always',
      check: { kind: 'access-removal' },
    });
    expect(scopeOf('brains_comments_list')).toEqual({
      kind: 'document',
      named: 'always',
      check: { kind: 'relation', relation: 'can_comment' },
    });
    expect(scopeOf('brains_assets_lookup')).toEqual({
      kind: 'document',
      named: 'when-documentId-given',
      check: { kind: 'relation', relation: 'can_view' },
    });
  });

  it("reads the caller's own account, an invitation's recipient, and each deliberate exception as a named audience", () => {
    expect(scopeOf('me_get')).toEqual({ kind: 'account' });
    for (const operationId of [
      'me_invitations_get',
      'me_invitations_accept',
      'me_invitations_decline',
    ])
      expect(scopeOf(operationId), operationId).toEqual({
        kind: 'invitation-recipient',
        from: 'invitationId',
      });
    expect(scopeOf('invitations_get')).toEqual({
      kind: 'audience',
      audience: 'signed-out',
    });
    expect(scopeOf('workspaces_join')).toEqual({
      kind: 'audience',
      audience: 'workspace-join-list',
    });
  });

  it('derives a scope for every published operation, and an audience only for the named exceptions and every local route', () => {
    const audiences = (document: unknown) =>
      Object.fromEntries(
        publishedPermissions(document).flatMap(([operationId, permission]) => {
          const scope: DeclaredScope = declaredScope(permission);
          return scope.kind === 'audience' ? [[operationId, scope.audience]] : [];
        }),
      );
    expect(audiences(publishedDocument)).toEqual({
      invitations_get: 'signed-out',
      workspaces_join: 'workspace-join-list',
    });
    const local = publishedPermissions(publishedLocalDocument);
    expect(local.length).toBeGreaterThan(0);
    expect(Object.keys(audiences(publishedLocalDocument)).sort()).toEqual(
      local.map(([operationId]) => operationId).sort(),
    );
    expect(new Set(Object.values(audiences(publishedLocalDocument)))).toEqual(
      new Set(['local-only']),
    );
  });

  it('covers exactly the workspace, invitation and transfer operations the outsider rule names', () => {
    const scoped = Object.fromEntries(
      Object.keys(SCOPED_OPERATIONS).map((kind) => [
        kind,
        procedures
          .filter(({ meta }) => declaredScope(meta.permission).kind === kind)
          .map(({ route }) => route.operationId)
          .sort(),
      ]),
    );
    expect(scoped).toEqual(SCOPED_OPERATIONS);
  });

  it('lets a member be refused everywhere but where being listed is the whole check', () => {
    const refusing = procedures
      .filter(({ meta }) => {
        const scope = declaredScope(meta.permission);
        return isWorkspaceScope(scope) && !scopeCanRefuseMember(scope);
      })
      .map(({ route }) => route.operationId)
      .sort();
    expect(refusing).toEqual(MEMBERSHIP_ONLY);
  });
});

describe('a scoped route publishes its outsider answer from the declaration', () => {
  const scoped = procedures.filter(({ meta }) => isWorkspaceScope(declaredScope(meta.permission)));
  const publishedScoped = scoped.filter(({ procedure }) => isPublishedProcedure(procedure));

  const MEMBER_LOOKUPS = new Set([
    'workspaces_leave',
    'workspaces_members_get',
    'workspaces_members_remove',
    'workspaces_members_update',
  ]);
  const expectedResources = (operationId: string, scope: DeclaredScope) =>
    scope.kind === 'invitation'
      ? ['invitation']
      : MEMBER_LOOKUPS.has(operationId)
        ? ['workspace', 'member']
        : ['workspace'];
  const knownResources = (schema: unknown): unknown[] => {
    const values: unknown[] = [];
    const seen = new Set<string>();
    const visit = (node: unknown): void => {
      if (typeof node !== 'object' || node === null) return;
      const resource: unknown = Reflect.get(Reflect.get(node, 'properties') ?? {}, 'resource');
      const known: unknown =
        typeof resource === 'object' && resource !== null
          ? Reflect.get(resource, 'x-extensible-enum')
          : undefined;
      if (Array.isArray(known)) values.push(...known);
      const ref: unknown = Reflect.get(node, '$ref');
      if (typeof ref === 'string' && ref.startsWith('#/components/schemas/') && !seen.has(ref)) {
        if (ref.endsWith('/NotFound') || ref.endsWith('/ErrorBody')) return;
        seen.add(ref);
        visit(component(ref));
      }
      for (const child of Object.values(node)) visit(child);
    };
    visit(schema);
    return [...new Set(values)];
  };

  it('keeps the scope not-found data on the contract, naming only the resources the route can miss', () => {
    const wrong = scoped.flatMap(({ route, meta, procedure }) => {
      const data = procedure['~orpc'].errorMap.NOT_FOUND?.data;
      const declared =
        data === undefined
          ? []
          : knownResources(z.toJSONSchema(data, { io: 'output', unrepresentable: 'any' }));
      const expected = expectedResources(route.operationId, declaredScope(meta.permission));
      return JSON.stringify(declared) === JSON.stringify(expected)
        ? []
        : [`${route.operationId}: ${JSON.stringify(declared)}`];
    });
    expect(wrong).toEqual([]);
  });

  it('publishes 404 with the scope not-found data on every scoped operation', () => {
    const wrong = publishedScoped.flatMap(({ route, meta }) => {
      const schema = published.get(route.operationId)?.responses?.['404']?.content?.[
        'application/json'
      ]?.schema;
      const declared = knownResources(schema);
      const expected = expectedResources(route.operationId, declaredScope(meta.permission));
      const admits = schema === undefined ? () => false : publishedBodyCheck(schema);
      const answered = expected.every((resource) =>
        admits({ code: 'NOT_FOUND', message: 'Not found', data: { resource } }),
      );
      return answered && JSON.stringify(declared) === JSON.stringify(expected)
        ? []
        : [`${route.operationId}: ${JSON.stringify(declared)}`];
    });
    expect(wrong).toEqual([]);
  });

  it('publishes 403 with a refusal carrying reasons on every scoped operation that can refuse a member', () => {
    const missing = publishedScoped
      .filter(({ meta }) => scopeCanRefuseMember(declaredScope(meta.permission)))
      .map(({ route }) => route.operationId)
      .filter(
        (operationId) =>
          !publishedErrorComponents(operationId, '403').some((ref) =>
            JSON.stringify(component(ref)).includes('"reasons"'),
          ),
      );
    expect(missing).toEqual([]);
  });

  it('tells a 403 carrying refusal reasons from the generic 403 component', () => {
    expect(JSON.stringify(component('#/components/schemas/Forbidden'))).not.toContain('"reasons"');
  });

  it('keeps both the scope and an already-made subscription cancellation on a deletion 404', () => {
    const data = publicApiContract.workspaces.delete['~orpc'].errorMap.NOT_FOUND.data;
    const both = { resource: 'workspace', subscriptionCanceled: true };
    for (const value of [both, { resource: 'workspace' }, { subscriptionCanceled: true }])
      expect(data.parse(value)).toEqual(value);
  });

  it('publishes in the permission text what an outsider and a member without the permission receive', () => {
    const unsaid = publishedScoped
      .filter(({ route, meta }) => {
        const description = published.get(route.operationId) as
          | { description?: string }
          | undefined;
        const answer = scopeAnswerText(declaredScope(meta.permission)) ?? '';
        return !answer.includes('`404`') || !description?.description?.includes(answer);
      })
      .map(({ route }) => route.operationId);
    expect(unsaid).toEqual([]);
  });
});

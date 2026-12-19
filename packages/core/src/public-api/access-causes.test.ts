import { describe, expect, it } from 'vitest';
import * as z from 'zod';
import { buildLocalApiDocument } from '../local-api/openapi-document.ts';
import { AUTHZ_PERMISSIONS } from './authz-permissions.generated.ts';
import { type BrainActionPermission, BrainPermissionSchema } from './brain-permissions.ts';
import { BRAIN_PUBLIC_API_FAMILY_SEGMENTS } from './brain-route-families.ts';
import { brainActionLimits, brainPermissionReasons } from './capabilities.ts';
import { type DocumentPermission, DocumentPermissionSchema } from './document-permissions.ts';
import { BRAIN_ACCESS_CAUSE_CODES } from './errors/causes/brain.ts';
import { isAssetDownloadOperation } from './guard-refusals.ts';
import { assemblePublicApiDocument, guardedOperationAnswers } from './openapi-document.ts';
import { documentOperations } from './openapi-document-builders.ts';
import type { PublicApiPermission } from './permission.ts';

const RelationSchema = z.discriminatedUnion('object', [
  z.object({
    object: z.literal('workspace'),
    relation: z.union([z.literal('guest'), z.enum(AUTHZ_PERMISSIONS.workspace)]),
  }),
  z.object({
    object: z.literal('brain'),
    relation: z.union([z.literal('member'), BrainPermissionSchema]),
  }),
  z.object({ object: z.literal('document'), relation: DocumentPermissionSchema }),
]);

type Relation = z.output<typeof RelationSchema>;

const BRAIN_ACCESS = new Set<string>(BRAIN_ACCESS_CAUSE_CODES);

function namedRelations(node: unknown): Relation[] {
  if (Array.isArray(node)) return node.flatMap(namedRelations);
  if (typeof node !== 'object' || node === null) return [];
  if ('object' in node) return [RelationSchema.parse(node)];
  return Object.values(node).flatMap(namedRelations);
}

const LEASE = ['BRAIN_ACTION_SUPERSEDED', 'BRAIN_ACTION_STALE'];

const BRAIN_SERVER_PATH = new RegExp(
  `^/v1/brains/\\{brainId\\}/(${Object.values(BRAIN_PUBLIC_API_FAMILY_SEGMENTS).join('|')}|imports)(/|$)`,
);

const CHECKED_BY_HANDLER: Readonly<Record<string, readonly string[]>> = {
  brains_assetLinks_remove: ['STORAGE_LIMIT_REACHED'],
  brains_assetLinks_rewrite: ['STORAGE_LIMIT_REACHED'],
  brains_create: ['WORKSPACE_READ_ONLY'],
  brains_imports_asset_upload: ['STORAGE_LIMIT_REACHED'],
  brains_imports_register: ['STORAGE_LIMIT_REACHED'],
  brains_transfer: ['WORKSPACE_READ_ONLY'],
  brains_uploads_complete: ['STORAGE_LIMIT_REACHED'],
  me_invitations_accept: ['BRAIN_SETTING_UP'],
  workspaces_join: ['BRAIN_SETTING_UP'],
};

const NEVER_REFUSED_WITH: Readonly<Record<string, readonly string[]>> = {
  brains_documents_access_get: ['WORKSPACE_READ_ONLY'],
  brains_documents_access_list: ['WORKSPACE_READ_ONLY'],
  brains_members_remove: ['WORKSPACE_READ_ONLY'],
  brains_members_update: ['WORKSPACE_READ_ONLY'],
  me_invitations_accept: ['DOCUMENT_SHARE_ONLY', 'INSUFFICIENT_ROLE'],
  workspaces_invitations_get: ['WORKSPACE_READ_ONLY'],
};

function documentCauses(relation: DocumentPermission): string[] {
  return relation === 'can_view'
    ? []
    : ['INSUFFICIENT_ROLE', 'DOCUMENT_SHARE_ONLY', 'WORKSPACE_READ_ONLY'];
}

function brainCauses(relation: BrainActionPermission): string[] {
  const readOnly = brainPermissionReasons(
    { kind: 'state_only', workspaceReadOnly: true },
    relation,
  );
  return ['INSUFFICIENT_ROLE', ...(readOnly.length === 0 ? [] : ['WORKSPACE_READ_ONLY'])];
}

function relationCauses(
  relation: Relation,
  { onBrainServer, reads }: Pick<Served, 'onBrainServer' | 'reads'>,
): string[] {
  switch (relation.object) {
    case 'workspace':
      return relation.relation === 'guest' || relation.relation === 'can_discover'
        ? []
        : ['INSUFFICIENT_ROLE'];
    case 'brain': {
      const permission = relation.relation === 'member' ? 'can_view' : relation.relation;
      if (onBrainServer) return [...LEASE, ...brainCauses(permission)];
      if (permission === 'can_view') return [];
      return reads ? ['INSUFFICIENT_ROLE'] : brainCauses(permission);
    }
    case 'document':
      return [...(onBrainServer ? LEASE : []), ...documentCauses(relation.relation)];
  }
}

function storageCauses({ requires }: PublicApiPermission): string[] {
  if (requires?.kind !== 'action' || requires.resource !== 'brain') return [];
  const actions = 'anyOf' in requires ? requires.anyOf : [requires.action];
  return actions.some((action) => brainActionLimits(action).length > 0)
    ? ['STORAGE_LIMIT_REACHED']
    : [];
}

type ServedOperation = {
  readonly operationId: string;
  readonly 'x-openknowledge'?: {
    readonly effect?: string;
    readonly permission?: PublicApiPermission;
  };
};

function servedOperations(document: Parameters<typeof guardedOperationAnswers>[0]) {
  const answers = guardedOperationAnswers(document);
  return Object.entries(document.paths ?? {}).flatMap(([path, item]) =>
    documentOperations({ paths: { [path]: item } }).flatMap((operation) => {
      const { operationId, 'x-openknowledge': ok } = operation as ServedOperation;
      if (ok?.permission === undefined) return [];
      const declared = new Set(Object.values(answers[operationId]).flat());
      return [
        {
          operationId,
          permission: ok.permission,
          onBrainServer: BRAIN_SERVER_PATH.test(path),
          reads: ok.effect === 'read',
          declared: [...declared].filter((code) => BRAIN_ACCESS.has(code)),
        },
      ];
    }),
  );
}

type Served = ReturnType<typeof servedOperations>[number];

const SERVED: readonly Served[] = [
  ...servedOperations(await assemblePublicApiDocument('served')),
  ...servedOperations(await buildLocalApiDocument()),
];

function causesTheRulesAllow(operation: Served): ReadonlySet<string> {
  const { permission } = operation;
  return new Set([
    ...namedRelations(permission.requires).flatMap((named) => relationCauses(named, operation)),
    ...storageCauses(permission),
  ]);
}

function beyondTheRules(operation: Served): string[] {
  const allowed = causesTheRulesAllow(operation);
  return operation.declared.filter((code) => !allowed.has(code)).toSorted();
}

describe('brain access causes an operation declares', () => {
  it('finds operations on both hosts that declare them', () => {
    const declaring = SERVED.filter(({ declared }) => declared.length > 0);
    expect(new Set(declaring.map(({ onBrainServer }) => onBrainServer))).toEqual(
      new Set([true, false]),
    );
  });

  it('are only those the rules for its permission and host can refuse with, or its handler checks', () => {
    const excess = SERVED.flatMap((operation) => {
      const codes = beyondTheRules(operation);
      return codes.length === 0 ? [] : [[operation.operationId, codes] as const];
    });
    expect(
      Object.fromEntries(excess),
      'Each operation lists the brain access causes its permission and host cannot produce. Derive them with brainAccessCauses, controlPlaneBrainCauses or documentAccessCauses instead of listing them by hand.',
    ).toEqual(CHECKED_BY_HANDLER);
  });

  it('are every one its permission and host can refuse with, where it checks a permission beyond membership', () => {
    const missing = SERVED.flatMap((operation) => {
      if (operation.permission.requires?.kind === 'brain-membership') return [];
      if (isAssetDownloadOperation(operation)) return [];
      const codes = [...causesTheRulesAllow(operation)]
        .filter((code) => !operation.declared.includes(code))
        .toSorted();
      return codes.length === 0 ? [] : [[operation.operationId, codes] as const];
    });
    expect(
      Object.fromEntries(missing),
      'Each operation omits brain access causes its permission and host can refuse with. Add them, or name the operation in NEVER_REFUSED_WITH when a trace of its handler shows it never sends them.',
    ).toEqual(NEVER_REFUSED_WITH);
  });
});

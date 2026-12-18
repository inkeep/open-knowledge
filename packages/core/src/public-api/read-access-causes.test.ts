import { describe, expect, it } from 'vitest';
import * as z from 'zod';
import { buildLocalApiDocument } from '../local-api/openapi-document.ts';
import { AUTHZ_PERMISSIONS } from './authz-permissions.generated.ts';
import { BrainPermissionSchema } from './brain-permissions.ts';
import { relationCheck } from './declared-scope.ts';
import { type DocumentPermission, DocumentPermissionSchema } from './document-permissions.ts';
import { BRAIN_ACCESS_CAUSE_CODES } from './errors/causes/brain.ts';
import { brainAccessCauses, documentAccessCauses } from './errors/causes/brain-access.ts';
import { assemblePublicApiDocument, guardedOperationAnswers } from './openapi-document.ts';
import { documentOperations } from './openapi-document-builders.ts';
import {
  brainMembership,
  brainRelationAction,
  declaredBrainPermission,
  documentAction,
  type PublicApiPermission,
} from './permission.ts';

const RelationSchema = z.discriminatedUnion('object', [
  z.object({ object: z.literal('workspace'), relation: z.enum(AUTHZ_PERMISSIONS.workspace) }),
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

function membershipLease() {
  const lease = declaredBrainPermission({ requires: brainMembership, text: '' });
  if (lease === undefined) throw new Error('Brain membership takes no brain lease');
  return lease;
}

const DOCUMENT_LEASE = ['BRAIN_ACTION_SUPERSEDED', 'BRAIN_ACTION_STALE'];

function documentCauses(relation: DocumentPermission): string[] {
  return relation === 'can_view'
    ? DOCUMENT_LEASE
    : [...DOCUMENT_LEASE, 'INSUFFICIENT_ROLE', 'DOCUMENT_SHARE_ONLY', 'WORKSPACE_READ_ONLY'];
}

function relationCauses(relation: Relation): string[] {
  switch (relation.object) {
    case 'workspace':
      return relationCheck(relation.relation).kind === 'membership' ? [] : ['INSUFFICIENT_ROLE'];
    case 'brain':
      return Object.keys(
        brainAccessCauses({
          requires: brainRelationAction(
            relation.relation === 'member' ? membershipLease() : relation.relation,
          ),
          text: '',
        }),
      );
    case 'document':
      return documentCauses(relation.relation);
  }
}

function causesTheRulesAllow(permission: PublicApiPermission): ReadonlySet<string> {
  return new Set(namedRelations(permission.requires).flatMap(relationCauses));
}

type ServedOperation = {
  readonly operationId: string;
  readonly 'x-openknowledge'?: {
    readonly effect?: string;
    readonly permission: PublicApiPermission;
  };
};

function servedReads(document: Parameters<typeof guardedOperationAnswers>[0]) {
  const answers = guardedOperationAnswers(document);
  return documentOperations(document).flatMap((operation) => {
    const { operationId, 'x-openknowledge': ok } = operation as ServedOperation;
    if (ok?.effect !== 'read') return [];
    const declared = new Set(Object.values(answers[operationId]).flat());
    return [
      {
        operationId,
        permission: ok.permission,
        declared: [...declared].filter((code) => BRAIN_ACCESS.has(code)),
      },
    ];
  });
}

const READS = [
  ...servedReads(await assemblePublicApiDocument('served')),
  ...servedReads(await buildLocalApiDocument()),
];

describe('brain access causes derived from a permission', () => {
  it.each(DocumentPermissionSchema.options)('match the document rules for %s', (relation) => {
    const derived = documentAccessCauses({ requires: documentAction(relation), text: '' });
    expect(Object.keys(derived).toSorted()).toEqual(documentCauses(relation).toSorted());
  });

  it.each(BrainPermissionSchema.options)('stay within the brain rules for %s', (relation) => {
    const derived = brainAccessCauses({ requires: brainRelationAction(relation), text: '' });
    const lease = [...DOCUMENT_LEASE, 'INSUFFICIENT_ROLE'];
    expect(Object.keys(derived)).toEqual(expect.arrayContaining(lease));
    expect(relation === 'can_view' ? lease : [...lease, 'WORKSPACE_READ_ONLY']).toEqual(
      expect.arrayContaining(Object.keys(derived)),
    );
  });
});

describe('brain access causes a served read declares', () => {
  it('finds the reads and the brain access causes they declare', () => {
    expect(READS.length).toBeGreaterThan(0);
    expect(READS.some(({ declared }) => declared.length > 0)).toBe(true);
  });

  it('are only causes the access rules for the relations its permission names can refuse with', () => {
    const excess = READS.flatMap(({ operationId, permission, declared }) => {
      const allowed = causesTheRulesAllow(permission);
      const extra = declared.filter((code) => !allowed.has(code));
      return extra.length === 0 ? [] : [`${operationId}: ${extra.toSorted().join(', ')}`];
    });
    expect(
      excess,
      'Each read lists the brain access causes its permission cannot produce. Derive them with brainAccessCauses or documentAccessCauses instead of listing them by hand.',
    ).toEqual([]);
  });
});

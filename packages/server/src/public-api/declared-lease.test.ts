import {
  type BrainActionPermission,
  listPublicApiProcedures,
  type PublicApiPermissionRequirement,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import type { BrainPermissionAccess } from '../brain-action-authority.ts';
import { declaredActionAccess, ENTRY_ACTIONS, PAGE_ROUTES } from '../entry-actions.ts';
import { declaredActor } from './brain-authorization.ts';

function recording() {
  const asked: BrainActionPermission[] = [];
  const access: BrainPermissionAccess = {
    require: async (permission) => {
      asked.push(permission);
      return { assertCurrent() {} };
    },
  };
  return { access, asked };
}

function writtenRelation(requires: PublicApiPermissionRequirement): string | undefined {
  switch (requires.kind) {
    case 'action':
      return requires.resource === 'workspace' ? undefined : requires.permission.relation;
    case 'brain-relation':
      return requires.brain.relation;
    case 'document-relation':
      return requires.document.relation;
    case 'document-comment-list':
      return requires.targetedDocument.relation;
    case 'embedded-media-read':
      return requires.brainMember.brain.relation;
    case 'upload-uploader':
    case 'brain-import-creator':
      return requires.membership.kind === 'brain-relation'
        ? requires.membership.brain.relation
        : 'can_view';
    case 'brain-membership':
    case 'brain-reader':
      return 'can_view';
    default:
      return undefined;
  }
}

const procedures = listPublicApiProcedures(publicApiContract);
const brainProcedures = procedures.filter(({ path }) => path[0] === 'brains');

function leaseOf(procedure: (typeof procedures)[number]['procedure']) {
  const { access, asked } = recording();
  const actor = declaredActor(
    { workspaceId: 'brain', actor: { kind: 'principal', id: 'person' }, actionAccess: access },
    procedure,
  );
  return { lease: actor.actionAccess, asked };
}

const BRAIN_WRITES_WITHOUT_A_LEASE: Record<string, string> = {
  'brains.create': 'served by the control plane, which checks the workspace action',
  'brains.documents.access.remove': 'removing your own direct role needs only can_view',
  'brains.members.remove': 'served by the control plane through the member row guard',
  'brains.members.update': 'served by the control plane through the member row guard',
  'brains.transfer': 'served by the control plane, which checks the brain and the target workspace',
};

describe('the lease a route hands its handler', () => {
  test.each(
    brainProcedures
      .filter(({ meta }) => meta.permission.requires !== undefined)
      .filter(({ meta }) => writtenRelation(meta.permission.requires) !== undefined)
      .map((entry) => [entry.path.join('.'), entry] as const),
  )('%s leases the permission its contract states', async (_name, entry) => {
    const { lease, asked } = leaseOf(entry.procedure);
    const stated =
      entry.meta.permission.requires && writtenRelation(entry.meta.permission.requires);
    expect(lease?.permission).toBe(stated);
    await lease?.require();
    await lease?.requireView();
    expect(asked).toEqual([stated, 'can_view']);
  });

  test('every brain write route leases a permission, except the ones served without one', () => {
    const unleased = brainProcedures
      .filter(({ meta }) => meta.effect !== 'read')
      .filter(({ procedure }) => leaseOf(procedure).lease === undefined)
      .map(({ path }) => path.join('.'))
      .sort();
    expect(
      unleased,
      Object.entries(BRAIN_WRITES_WITHOUT_A_LEASE)
        .map(([route, why]) => `${route}: ${why}`)
        .join('; '),
    ).toEqual(Object.keys(BRAIN_WRITES_WITHOUT_A_LEASE).sort());
  });

  test('a host that checks no actions hands its handlers no lease', () => {
    const [first] = brainProcedures;
    if (first === undefined) throw new Error('The contract has no brain routes');
    expect(
      declaredActor(
        { workspaceId: 'brain', actor: { kind: 'principal', id: 'person' } },
        first.procedure,
      ).actionAccess,
    ).toBeUndefined();
  });
});

describe('the lease an entry point without its own route declares', () => {
  const entries = [
    ...Object.entries(ENTRY_ACTIONS).map(
      ([name, declared]) => [`entry ${name}`, declared] as const,
    ),
    ...Object.entries(PAGE_ROUTES).map(([name, declared]) => [`page ${name}`, declared] as const),
  ];
  const expected: Record<string, BrainActionPermission> = { 'entry comments': 'can_comment' };

  test.each(entries)('%s leases the permission its writes need', async (name, declared) => {
    const { access, asked } = recording();
    const lease = declaredActionAccess(access, declared);
    await lease.require();
    expect(asked).toEqual([expected[name] ?? 'can_edit']);
  });
});

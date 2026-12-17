import {
  type PublicApiOutputs,
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import { TEAMS_PRO_PLAN } from '@/lib/plan-offers.test-helper';
import { shellWorkspaces } from './shell-lists';

type WorkspaceEntry = PublicApiOutputs['workspaces']['list']['items'][number];

function entry(
  workspaceId: string,
  kind: 'personal' | 'team',
): Exclude<WorkspaceEntry, { kind: 'unknown' }> {
  return {
    id: workspaceId,
    name: workspaceId,
    alias: workspaceId,
    description: '',
    role: 'owner',
    kind,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    plan: TEAMS_PRO_PLAN,
    trial: null,
    billing: null,
    basePlanId: null,
    capabilities: {
      ...workspaceCapabilities(
        workspaceCapabilityInputs({
          workspaceKind: 'team',
          permissions: { membership: 'applied', granted: new Set(['can_update']) },
        }),
      ).capabilities,
      leave: { allowed: false, reasons: ['last_owner'] },
    },
  };
}

test('a workspace of a kind this version does not know is listed with its kind unknown', () => {
  expect(
    shellWorkspaces({
      items: [
        entry('mine', 'personal'),
        entry('acme', 'team'),
        { kind: 'unknown', raw: { kind: 'enterprise', name: 'Design lab', id: 'lab' } },
      ],
      nextCursor: null,
    }).map(({ name, kind, canUpdate }) => ({ name, kind, canUpdate })),
  ).toEqual([
    { name: 'mine', kind: 'personal', canUpdate: true },
    { name: 'acme', kind: 'team', canUpdate: true },
    { name: 'Design lab', kind: undefined, canUpdate: false },
  ]);
});

function readOnlyEntry(
  workspaceId: string,
  {
    readOnly,
    trialEndsAt,
    pending,
  }: { readonly readOnly: boolean; readonly trialEndsAt: string | null; readonly pending: boolean },
): WorkspaceEntry {
  return {
    ...entry(workspaceId, 'team'),
    trial:
      trialEndsAt === null
        ? null
        : { status: 'active', planId: TEAMS_PRO_PLAN.id, endsAt: trialEndsAt },
    capabilities: {
      ...workspaceCapabilities(
        workspaceCapabilityInputs({
          workspaceKind: 'team',
          workspaceReadOnly: readOnly,
          membershipChangeUnsettled: pending,
          permissions: { membership: 'applied', granted: new Set(['can_create_brains']) },
        }),
      ).capabilities,
      leave: { allowed: true, reasons: [] },
    },
  };
}

test('a workspace is listed as read-only exactly when its brain creation is refused for it, also while a membership change is applied', () => {
  const at = '2027-01-31T12:00:00.000Z';
  expect(
    shellWorkspaces({
      items: [
        readOnlyEntry('trial', { readOnly: false, trialEndsAt: at, pending: false }),
        readOnlyEntry('lapsed', { readOnly: true, trialEndsAt: null, pending: false }),
        readOnlyEntry('lapsed-pending', { readOnly: true, trialEndsAt: null, pending: true }),
        readOnlyEntry('paid-pending', { readOnly: false, trialEndsAt: null, pending: true }),
      ],
      nextCursor: null,
    }).map(({ workspaceId, access }) => ({ workspaceId, access })),
  ).toEqual([
    { workspaceId: 'trial', access: { state: 'full', readOnlyAt: at } },
    { workspaceId: 'lapsed', access: { state: 'read_only', readOnlyAt: null } },
    { workspaceId: 'lapsed-pending', access: { state: 'read_only', readOnlyAt: null } },
    { workspaceId: 'paid-pending', access: { state: 'full', readOnlyAt: null } },
  ]);
});

test('a workspace is read-only from the end of a trial no subscription covers, and from no other date', () => {
  const at = '2027-01-31T12:00:00.000Z';
  const trialOf = (status: 'active' | 'ended_early') => ({
    status,
    planId: TEAMS_PRO_PLAN.id,
    endsAt: at,
  });
  expect(
    shellWorkspaces({
      items: [
        { ...entry('unpaid', 'team'), trial: trialOf('active') },
        {
          ...entry('subscribed', 'team'),
          trial: trialOf('active'),
          billing: { status: 'trialing', cancelAt: null },
        },
        { ...entry('left', 'team'), trial: trialOf('ended_early') },
        entry('none', 'team'),
      ],
      nextCursor: null,
    }).map(({ workspaceId, access }) => ({ workspaceId, readOnlyAt: access?.readOnlyAt })),
  ).toEqual([
    { workspaceId: 'unpaid', readOnlyAt: at },
    { workspaceId: 'subscribed', readOnlyAt: null },
    { workspaceId: 'left', readOnlyAt: null },
    { workspaceId: 'none', readOnlyAt: null },
  ]);
});

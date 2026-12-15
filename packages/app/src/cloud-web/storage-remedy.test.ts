import { expect, test } from 'vitest';
import { PLAN_IDS, PLAN_OFFERS, withoutBilling } from '@/lib/plan-offers.test-helper';
import { storageRemedy } from './storage-remedy';

const onPlan = (kind: string, id: string) => ({
  kind,
  plan: { id, name: id, trial: null },
});

test('offers no storage remedy for a workspace of a kind this version does not know', () => {
  expect(
    [
      onPlan('personal', PLAN_IDS.creator),
      onPlan('team', PLAN_IDS.teamsPro),
      onPlan('enterprise', PLAN_IDS.creator),
    ].map((workspace) => storageRemedy(workspace, PLAN_OFFERS)),
  ).toEqual(['upgrade', 'talk-to-sales', 'none']);
});

test('offers no upgrade while the plan the workspace would upgrade to is not for sale', () => {
  const unpriced = {
    ...PLAN_OFFERS,
    personal: { ...PLAN_OFFERS.personal, paid: withoutBilling(PLAN_OFFERS.personal.paid) },
  };
  expect(storageRemedy(onPlan('personal', PLAN_IDS.creator), unpriced)).toBe('none');
});

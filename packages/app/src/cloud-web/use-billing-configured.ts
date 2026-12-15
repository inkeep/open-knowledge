import { useQuery } from '@tanstack/react-query';
import type { PlanOffers } from '@/lib/plan-offers';
import { shellQueries, useSignedInAccount } from './shell-data';

export function usePlanOffers(): PlanOffers | undefined {
  const account = useSignedInAccount();
  const accountId = account.data?.userId;
  return useQuery({
    ...shellQueries(accountId ?? '').planOffers(),
    enabled: accountId !== undefined,
  }).data;
}

export function useBillingConfigured(): boolean | undefined {
  return usePlanOffers()?.billingConfigured;
}

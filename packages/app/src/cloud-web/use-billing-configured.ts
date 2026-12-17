import { useQuery } from '@tanstack/react-query';
import type { PlanOffers } from '@/lib/plan-offers';
import { shellQueries, skippedAccountQuery, useSignedInAccount } from './shell-data';

export function usePlanOffers(): PlanOffers | undefined {
  const account = useSignedInAccount();
  const accountId = account.data?.id;
  return useQuery({
    ...(accountId === undefined ? skippedAccountQuery : shellQueries(accountId).planOffers()),
    enabled: accountId !== undefined,
  }).data;
}

export function useBillingConfigured(): boolean | undefined {
  return usePlanOffers()?.billingConfigured;
}

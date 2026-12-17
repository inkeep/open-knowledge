import {
  can,
  type PublicApiOutputs,
  readWorkspaceCapabilities,
} from '@inkeep/openknowledge-core/public-api';
import { knownWorkspaceKind } from '@inkeep/openknowledge-core/public-api-values';
import { t } from '@lingui/core/macro';
import { type PlanOffers, workspaceOffer } from '@/lib/plan-offers';
import {
  activeTrialEnd,
  billingDate,
  billingState,
  isSubscribed,
  onTrial,
  workspaceAccessOf,
} from './billing-view';

type WorkspaceEntry = PublicApiOutputs['workspaces']['list']['items'][number];

export interface PlanState {
  readonly name: string;
  readonly detail: string | null;
}

export function planState(
  entry: WorkspaceEntry,
  plans: PlanOffers | undefined,
  now: number,
  locale: string,
): PlanState {
  const plan = entry.plan.name ?? entry.plan.id;
  const trialEnd = activeTrialEnd(entry.trial);
  const access = workspaceAccessOf(entry);
  if (plans === undefined || !can(readWorkspaceCapabilities(entry.capabilities), 'update')) {
    if (access.state === 'read_only') {
      const kind = knownWorkspaceKind(entry.kind);
      const paid = kind === undefined ? undefined : plans?.[kind].paid.name;
      return { name: paid ?? plan, detail: t`Read-only` };
    }
    if (isSubscribed(entry) || !onTrial(entry.trial, now) || trialEnd === null)
      return { name: plan, detail: null };
    const date = billingDate(trialEnd, locale);
    return { name: plan, detail: t`Free trial until ${date}` };
  }
  const kind = knownWorkspaceKind(entry.kind);
  if (kind === undefined)
    return { name: plan, detail: access.state === 'read_only' ? t`Read-only` : null };
  const offer = workspaceOffer(plans, kind, entry.plan.paid ? null : entry.plan);
  const view = { plan: entry.plan, trial: entry.trial, billing: entry.billing, plans: offer };
  switch (billingState(view, access, now)) {
    case 'trial': {
      if (trialEnd === null) return { name: plan, detail: t`Free trial` };
      const date = billingDate(trialEnd, locale);
      return { name: plan, detail: t`Free trial until ${date}` };
    }
    case 'card-added': {
      const dueAt = entry.billing?.nextCharge?.dueAt;
      if (dueAt !== undefined) {
        const date = billingDate(dueAt, locale);
        return { name: plan, detail: t`Next bill ${date}` };
      }
      if (trialEnd === null) return { name: plan, detail: null };
      const date = billingDate(trialEnd, locale);
      return { name: plan, detail: t`Free trial until ${date}` };
    }
    case 'paid':
      return { name: plan, detail: null };
    case 'payment-failed': {
      const cancelAt = entry.billing?.cancelAt ?? null;
      if (cancelAt === null) return { name: plan, detail: t`Payment failed` };
      const date = billingDate(cancelAt, locale);
      return { name: plan, detail: t`Payment failed, ends ${date}` };
    }
    case 'ending': {
      const cancelAt = entry.billing?.cancelAt ?? null;
      if (cancelAt === null) return { name: plan, detail: null };
      const date = billingDate(cancelAt, locale);
      return { name: plan, detail: t`Ends ${date}` };
    }
    case 'free':
      return { name: offer.free?.name ?? plan, detail: null };
    case 'no-subscription':
      return { name: plan, detail: null };
    case 'read-only':
      return { name: offer.paid.name, detail: t`Read-only` };
  }
}

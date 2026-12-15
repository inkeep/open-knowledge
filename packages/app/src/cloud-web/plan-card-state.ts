import type { PlanOffers } from '@/lib/plan-offers';
import { isSubscribed, onTrial } from '@/settings/sections/billing-view';
import type { ShellWorkspace } from './shell-lists';

type PlanCardState = 'trial' | 'free' | 'read-only';

export function planCardState(
  workspace: ShellWorkspace,
  plans: PlanOffers,
  now: number,
): PlanCardState | null {
  const { kind, plan, billing } = workspace;
  if (kind === undefined || plan === undefined || billing === undefined) return null;
  if (!plans.billingConfigured) return null;
  const subscribed = isSubscribed({ billing });
  if (onTrial(workspace.trial, now)) return subscribed ? null : 'trial';
  if (workspace.access?.state === 'read_only') return 'read-only';
  if (!subscribed && !plan.paid) return 'free';
  return null;
}
